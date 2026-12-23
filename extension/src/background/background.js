/**
 * SpeedQueue MV3 Background Event Page Controller (Mobile & Desktop).
 * All state is persisted to browser.storage.local and serialized through a lock
 * so non-persistent event page unloads never lose queue or player state.
 */

import {
  LANES,
  LEGACY_STORAGE_KEY,
  STORAGE_KEY,
  addToQueue,
  advanceNext,
  advancePrev,
  alignToWatching,
  clearPlayed,
  clearQueue,
  createPlaylist,
  cycleRepeatMode,
  deletePlaylist,
  findInActiveQueue,
  findPlayable,
  getActivePlaylist,
  getCurrentItem,
  getRemainingCount,
  hydrateState,
  laneView,
  moveItem,
  peekNextItem,
  playNext,
  playNow,
  removeItem,
  selectItem,
  switchLane,
  switchPlaylist,
  toggleShuffle,
  updatePlaybackProgress,
  updateSettings,
  urlMatchesItem,
} from '../shared/queue-store.js';
import {
  canonicalizeUrl,
  classifyDirectMediaUrl,
  cleanMediaTitle,
  extractYouTubeId,
  isKnownMediaUrl,
  laneForUrl,
  parseHttpUrl,
} from '../shared/media-utils.js';

const SLEEP_ALARM_NAME = 'speedqueue_sleep_timer';
// How long after opening an item we still insist on starting it
const AUTOPLAY_INTENT_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 700;
const EXTENSION_PAGE_PREFIX = browser.runtime.getURL('');

// Content scripts only get a narrow, non-privileged message allowlist.
// Every mutation/UI/admin message is restricted to extension pages.
const CONTENT_SCRIPT_ALLOWED_TYPES = new Set([
  'GET_TAB_CONTEXT',
  'ADD_TO_QUEUE',
  'PLAY_NEXT',
  'NEXT_TRACK',
  'PREV_TRACK',
  'REPORT_PROGRESS',
  'MEDIA_PLAYING',
  'CAN_ADVANCE',
  'SET_PLAYBACK_RATE',
  'OPEN_FULL_PLAYER',
]);

function isExtensionPageSender(sender) {
  return Boolean(
    sender &&
      typeof sender.url === 'string' &&
      sender.url.startsWith(EXTENSION_PAGE_PREFIX),
  );
}

function isOwnExtensionSender(sender) {
  if (!sender) return false;
  if (sender.id && browser.runtime.id && sender.id !== browser.runtime.id) return false;
  return true;
}

/**
 * Stable site bucket used to scope queued-URL checkmarks to the current site only.
 * YouTube hosts collapse to the same bucket regardless of mobile/desktop/music subdomain.
 */
function getSiteKey(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      return 'youtube.com';
    }
    return host.replace(/^(www|m)\./, '');
  } catch {
    return '';
  }
}

function filterQueuedUrlsForSite(items, tabUrl) {
  const siteKey = getSiteKey(tabUrl || '');
  if (!siteKey) return [];
  return items
    .filter((it) => getSiteKey(it.canonicalUrl) === siteKey)
    .map((it) => it.canonicalUrl);
}

// Serialize storage read-modify-write operations to prevent concurrent races.
let stateLock = Promise.resolve();
// Throttle progress-only storage writes (content scripts report every 3s).
let lastProgressPersistAt = 0;
let lastProgressPersistKey = '';

function withStateLock(fn) {
  const run = stateLock.then(fn, fn);
  stateLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function loadState() {
  const stored = await browser.storage.local.get([STORAGE_KEY, LEGACY_STORAGE_KEY]);
  return hydrateState(stored[STORAGE_KEY] || stored[LEGACY_STORAGE_KEY]);
}

/** What is stored and what the queue page sees: always from the side of the lane on show. */
const shownState = (state) => laneView(state, state.shownLane);

const persistState = (state) => browser.storage.local.set({ [STORAGE_KEY]: shownState(state) });

async function saveState(state) {
  await persistState(state);
  await updateBadge(shownState(state));
  broadcastState(shownState(state));
}

async function updateBadge(state) {
  try {
    const remaining = getRemainingCount(state);
    const text = remaining > 0 ? (remaining > 99 ? '99+' : String(remaining)) : '';
    if (browser.action?.setBadgeText) {
      await browser.action.setBadgeText({ text });
    }
    if (browser.action?.setBadgeBackgroundColor) {
      await browser.action.setBadgeBackgroundColor({ color: '#7c3aed' });
    }
  } catch {
    // Badge APIs are partially optional on some Firefox Android builds; ignore safely.
  }
}

function broadcastState(state) {
  const payload = { type: 'NEXTQUEUE_STATE_UPDATED', state };
  // Extension pages (popup / full player) receive the complete state.
  browser.runtime.sendMessage(payload).catch(() => {});

  // Content scripts receive a minimal, per-tab scoped sync:
  // - queuedCanonicalUrls filtered strictly to the tab's own site (no cross-site probing)
  // - next/current item metadata only for the active player tab or known media hosts
  // Each tab hears about the queue for its own kind of site: Videos or Reels.
  const sleepAtEnd = state.sleepTimer.mode === 'end_of_track';
  const lanes = Object.fromEntries(
    LANES.map((lane) => {
      const view = laneView(state, lane);
      const { items } = getActivePlaylist(view);
      return [
        lane,
        { view, items, remainingCount: getRemainingCount(view), hasPrev: items.length > 1 },
      ];
    }),
  );

  browser.tabs
    .query({ url: ['http://*/*', 'https://*/*'] })
    .then((tabs) => {
      for (const tab of tabs) {
        if (!Number.isInteger(tab.id)) continue;
        const { view, items, remainingCount, hasPrev } = lanes[laneForUrl(tab.url)];
        const isPlayer = isTabPlayerForCurrentItem(tab, view);
        const allowQueueContext = isPlayer || isKnownMediaUrl(tab.url || '');
        const tabNextItem = allowQueueContext ? peekNextItem(view, tab.url || '') : null;
        const tabPayload = {
          type: 'NEXTQUEUE_TAB_SYNC',
          isPlayerTab: isPlayer,
          isBoundTab: tab.id === view.playerTabId,
          sleepAtEnd,
          queuedCanonicalUrls: filterQueuedUrlsForSite(items, tab.url),
          remainingCount,
          hasPrev,
          settings: view.settings,
        };
        if (allowQueueContext) {
          tabPayload.currentItem = isPlayer ? getCurrentItem(view) : null;
          tabPayload.nextItem = tabNextItem;
          tabPayload.hasNext = Boolean(tabNextItem);
        }
        browser.tabs.sendMessage(tab.id, tabPayload).catch(() => {});
      }
    })
    .catch(() => {});
}

function broadcastProgress(state) {
  const current = getCurrentItem(state);
  browser.runtime
    .sendMessage({
      type: 'NEXTQUEUE_PROGRESS_UPDATED',
      lane: state.lane,
      playback: state.playback,
      currentItemId: state.currentItemId,
      duration: state.playback.detour ? state.playback.duration : current?.duration ?? 0,
      resumeTime: current?.resumeTime ?? 0,
    })
    .catch(() => {});
}

function hasNextTrack(state) {
  return Boolean(peekNextItem(state, getCurrentItem(state)?.url || ''));
}

/** Everything a content script needs to act as the player for an item. */
function playerContext(state, item) {
  return {
    item,
    settings: state.settings,
    nextItem: peekNextItem(state, item?.url || ''),
    hasNext: hasNextTrack(state),
    hasPrev: getActivePlaylist(state).items.length > 1,
    sleepAtEnd: state.sleepTimer.mode === 'end_of_track',
  };
}

function setAutoplayIntent(state, item) {
  state.autoplayIntent = item ? { itemId: item.id, at: Date.now() } : null;
}

function shouldAutoplay(state) {
  const intent = state.autoplayIntent;
  const fresh =
    intent && intent.itemId === state.currentItemId && Date.now() - intent.at < AUTOPLAY_INTENT_MS;
  return Boolean(fresh || (state.playback.isPlaying && !state.playback.detour));
}

function buildTargetUrlForItem(state, item) {
  if (!item) return null;
  const isDirect = Boolean(classifyDirectMediaUrl(item.url));
  if (state.settings.preferNativePlayerForDirectMedia && isDirect) {
    return `${browser.runtime.getURL('src/player/player.html')}?itemId=${encodeURIComponent(item.id)}`;
  }
  return item.url;
}

async function getValidPlayerTab(tabId) {
  if (!Number.isInteger(tabId)) return null;
  try {
    return await browser.tabs.get(tabId);
  } catch {
    return null;
  }
}

function isPlayerPageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    return rawUrl.startsWith(browser.runtime.getURL('src/player/player.html'));
  } catch {
    return false;
  }
}

/**
 * A tab is only the active player tab if its ID is bound AND it is actually showing
 * the current queued item (or is our built-in player page). This prevents stale tab
 * IDs restored/reused after a browser restart from triggering overlays or autoplay
 * on unrelated pages.
 */
function isTabPlayerForCurrentItem(tab, state, currentUrlOverride = null) {
  if (!tab) return false;
  if (tab.id !== state.playerTabId) return false;
  const url = currentUrlOverride || tab.url || '';
  if (!url) return true; // URL temporarily unavailable; fall back to ID match
  if (isPlayerPageUrl(url)) return true;
  return urlMatchesItem(getCurrentItem(state), url);
}

/**
 * May we navigate this tab to a queue item? Yes if it shows our player, anything from the queue
 * or history, or any page on a media site. Never if it has moved on to an unrelated site, or to
 * one that belongs to the other queue.
 */
function isReusablePlayerTab(tab, state) {
  if (!tab) return false;
  if (!tab.url) return true; // URL temporarily unavailable; fall back to ID match
  if (isPlayerPageUrl(tab.url)) return state.lane === 'videos';
  if (laneForUrl(tab.url) !== state.lane) return false;
  if (state.lane === 'reels' || isKnownMediaUrl(tab.url)) return true;
  const candidates = [...state.history, ...state.playlists.flatMap((pl) => pl.items)];
  return candidates.some((item) => urlMatchesItem(item, tab.url));
}

/**
 * Ask a tab what it is doing right now. The answer comes from the live <video>, not from saved
 * state: saved state goes stale whenever Android freezes or discards a tab.
 */
async function probeTab(tabId) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
  });
  const answer = browser.tabs.sendMessage(tabId, { type: 'NEXTQUEUE_PING' }).catch(() => null);
  const res = await Promise.race([answer, timeout]);
  clearTimeout(timer);
  return res && typeof res === 'object' ? res : null;
}

/** The player tab, but only if it is a different tab that is audibly playing right now. */
async function findTabPlayingElsewhere(state, thisTabId) {
  if (!Number.isInteger(state.playerTabId) || state.playerTabId === thisTabId) return null;
  const tab = await getValidPlayerTab(state.playerTabId);
  if (!tab) return null;
  return (await probeTab(tab.id))?.playing ? tab : null;
}

/** This lane plays in that tab from now on. A tab serves one queue at a time. */
function bindPlayerTab(state, tabId) {
  state.playerTabId = tabId;
  if (tabId !== null && state.parked.playerTabId === tabId) {
    state.parked.playerTabId = null;
    state.parked.playback = { ...state.parked.playback, isPlaying: false, detour: null };
  }
}

/** Starting one queue pauses the other. It keeps its tab and its place. */
function pauseOtherLane(state) {
  const { parked } = state;
  parked.playback = { ...parked.playback, isPlaying: false };
  parked.autoplayIntent = null;
  if (parked.playerTabId === state.playerTabId) return;
  // Not awaited: a tab that Android has frozen may never answer.
  sendCommandToPlayerTab(parked.playerTabId, { type: 'NEXTQUEUE_CONTROL', action: 'pause' });
}

async function openOrNavigatePlayerTab(state, item, options = {}) {
  const tab = await showItemInTab(state, item, options);
  // (Moving on by itself is not "starting": something in the other lane may be playing on purpose.)
  if (tab && !options.auto) pauseOtherLane(state);
  return tab;
}

async function showItemInTab(
  state,
  item,
  { focusTab = false, adoptTabId = null, sameTabId = null, playerPageTabId = null, restart = false } = {},
) {
  if (!item) return null;
  const targetUrl = buildTargetUrlForItem(state, item);
  if (!targetUrl) return null;
  setAutoplayIntent(state, item);

  const candidates = [];
  const playsInOurPage = isPlayerPageUrl(targetUrl);
  if (playsInOurPage && Number.isInteger(playerPageTabId)) {
    // Tapped on the queue page itself: play right there, not in a second copy of the page.
    const pageTab = await getValidPlayerTab(playerPageTabId);
    if (pageTab) candidates.push(pageTab);
  }
  if (Number.isInteger(adoptTabId)) {
    // "Play Now" on the tab that already shows this very item: use that tab.
    const adoptTab = await getValidPlayerTab(adoptTabId);
    if (adoptTab && urlMatchesItem(item, adoptTab.url || '')) candidates.push(adoptTab);
  }
  const boundTab = await getValidPlayerTab(state.playerTabId);
  // sameTabId: the queue is taking over from media that just played in that very tab.
  if (boundTab && (boundTab.id === sameTabId || isReusablePlayerTab(boundTab, state))) {
    candidates.push(boundTab);
  }
  const tab = candidates[0] || null;

  if (!tab) {
    // Always bring a new tab to the front: browsers refuse to start media in a tab that has
    // never been looked at, so a background tab would just sit there silent.
    const created = await browser.tabs.create({ url: targetUrl, active: true });
    bindPlayerTab(state, created.id);
    return created;
  }

  // Starting something here must silence whatever the old player tab was doing.
  if (boundTab && boundTab.id !== tab.id) {
    await sendCommandToPlayerTab(boundTab.id, { type: 'NEXTQUEUE_CONTROL', action: 'pause' });
  }
  bindPlayerTab(state, tab.id);
  const alive = Boolean(await probeTab(tab.id));
  // A tab Android has unloaded cannot start media until it is in front again.
  const focus = focusTab || !alive;
  const focusIfAsked = async () => {
    if (focus) await browser.tabs.update(tab.id, { active: true });
  };

  const showsItem = playsInOurPage ? isPlayerPageUrl(tab.url) : urlMatchesItem(item, tab.url || '');
  if (alive && showsItem) {
    // Already showing it: just play (or restart) instead of reloading the page.
    const sent = await sendCommandToPlayerTab(tab.id, {
      type: 'NEXTQUEUE_PLAYER_ACTIVATE',
      ...playerContext(state, item),
      autoplay: true,
      restart,
    });
    if (sent) {
      await focusIfAsked();
      return tab;
    }
  }

  // Same-origin YouTube SPA navigation: keeps the live <video> element & Firefox Android autoplay gesture alive!
  const nextYtId = extractYouTubeId(item.url);
  if (alive && nextYtId && /^https?:\/\/([a-z0-9-]+\.)?youtube\.com\//i.test(tab.url || '')) {
    try {
      const spaRes = await browser.tabs.sendMessage(tab.id, {
        type: 'NEXTQUEUE_SPA_NAVIGATE_YT',
        videoId: nextYtId,
        ...playerContext(state, item),
      });
      if (spaRes && spaRes.handled) {
        await focusIfAsked();
        return tab;
      }
    } catch {
      // Content script not ready or SPA failed — fall through to standard navigation
    }
  }

  return browser.tabs.update(tab.id, { url: targetUrl, ...(focus ? { active: true } : {}) });
}

async function sendCommandToPlayerTab(tabId, message) {
  if (!Number.isInteger(tabId)) return false;
  try {
    await browser.tabs.sendMessage(tabId, message);
    return true;
  } catch {
    return false;
  }
}

async function configureSleepTimer(state, { mode, minutes }) {
  await browser.alarms.clear(SLEEP_ALARM_NAME);
  if (mode === 'off') {
    state.sleepTimer = { mode: 'off', endsAt: 0 };
    return;
  }
  if (mode === 'end_of_track') {
    state.sleepTimer = { mode: 'end_of_track', endsAt: 0 };
    return;
  }
  const mins = Math.min(Number(minutes), 24 * 60);
  if (mode === 'duration' && Number.isFinite(mins) && mins > 0) {
    const endsAt = Date.now() + Math.round(mins * 60 * 1000);
    state.sleepTimer = { mode: 'duration', endsAt };
    browser.alarms.create(SLEEP_ALARM_NAME, { when: endsAt });
  }
}

async function scrapeTabInfo(tabId) {
  const tab = await browser.tabs.get(tabId);
  if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    return null;
  }
  try {
    const response = await browser.tabs.sendMessage(tabId, { type: 'NEXTQUEUE_EXTRACT_MEDIA' });
    if (response && response.ok && response.media) {
      return {
        ...response.media,
        url: response.media.url || tab.url,
        title: response.media.title || cleanMediaTitle(tab.title, tab.url),
      };
    }
  } catch {
    // Content script may not be injected yet (e.g., tab opened before install or restricted page).
  }
  return {
    url: tab.url,
    title: cleanMediaTitle(tab.title, tab.url),
    author: '',
    thumbnail: '',
    duration: 0,
    mediaType: classifyDirectMediaUrl(tab.url) || 'page',
    directMediaUrl: classifyDirectMediaUrl(tab.url) ? tab.url : '',
    hasMediaElement: Boolean(classifyDirectMediaUrl(tab.url)),
  };
}

// ============================================================================
// Top-level synchronous MV3 event listeners
// ============================================================================

browser.runtime.onInstalled.addListener(() => {
  withStateLock(async () => {
    const state = await loadState();
    await saveState(state);
  });
});

browser.runtime.onStartup.addListener(() => {
  return withStateLock(async () => {
    const state = await loadState();
    // Nothing is actively playing after a full browser restart; never trust a persisted
    // tab ID (tab IDs may be reused by restored/unrelated tabs and cause stray overlays).
    for (const lane of LANES) {
      switchLane(state, lane);
      releasePlayerTab(state);
      state.autoplayIntent = null;
    }
    // Clear expired sleep timer
    if (state.sleepTimer.mode === 'duration' && state.sleepTimer.endsAt <= Date.now()) {
      state.sleepTimer = { mode: 'off', endsAt: 0 };
    }
    await saveState(state);
  });
});

function releasePlayerTab(state) {
  state.playerTabId = null;
  state.playback = { ...state.playback, isPlaying: false, detour: null };
}

/** Switch to the lane that plays in this tab. False if neither does. */
function enterLaneOfTab(state, tabId) {
  const lane = LANES.find((l) => laneView(state, l).playerTabId === tabId);
  if (!lane) return false;
  switchLane(state, lane);
  return true;
}

browser.tabs.onRemoved.addListener((tabId) => {
  withStateLock(async () => {
    const state = await loadState();
    if (!enterLaneOfTab(state, tabId)) return;
    releasePlayerTab(state);
    await saveState(state);
  });
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete') return;
  return withStateLock(async () => {
    const state = await loadState();
    if (!enterLaneOfTab(state, tabId)) return;
    const tab = await getValidPlayerTab(tabId);
    const current = getCurrentItem(state);
    if (!isReusablePlayerTab(tab, state)) {
      // The user took this tab to an unrelated site; let go of it so we never touch it again.
      releasePlayerTab(state);
      await saveState(state);
      return;
    }
    // Browsing around on a media site keeps the tab as player, but nothing is auto-started.
    if (!current || !isTabPlayerForCurrentItem(tab, state)) return;
    await sendCommandToPlayerTab(tabId, {
      type: 'NEXTQUEUE_PLAYER_ACTIVATE',
      ...playerContext(state, current),
      autoplay: shouldAutoplay(state),
    });
  });
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== SLEEP_ALARM_NAME) return;
  withStateLock(async () => {
    const state = await loadState();
    state.sleepTimer = { mode: 'off', endsAt: 0 };
    for (const lane of LANES) {
      switchLane(state, lane);
      state.playback = { ...state.playback, isPlaying: false };
      if (Number.isInteger(state.playerTabId)) {
        await sendCommandToPlayerTab(state.playerTabId, { type: 'NEXTQUEUE_CONTROL', action: 'pause' });
      }
    }
    await saveState(state);
  });
});

/**
 * Which queue a message is about: the one an item belongs in, the one for the page that sent it,
 * or (from our own pages) the one named or on show.
 */
function laneOfMessage(message, sender, fromContentScript, state) {
  if (['ADD_TO_QUEUE', 'PLAY_NEXT', 'PLAY_NOW'].includes(message.type)) {
    return laneForUrl(parseHttpUrl(message.item?.url));
  }
  if (fromContentScript) {
    const about = [message.url, message.currentUrl, message.media?.url, message.progress?.url];
    return laneForUrl(about.find((u) => typeof u === 'string' && u) || sender.url);
  }
  return LANES.includes(message.lane) ? message.lane : state.lane;
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message.type !== 'string') return undefined;
  if (!isOwnExtensionSender(sender)) return undefined;

  const fromExtensionPage = isExtensionPageSender(sender);
  const fromContentScript =
    !fromExtensionPage &&
    typeof sender?.url === 'string' &&
    /^https?:\/\//i.test(sender.url) &&
    Boolean(sender?.tab) &&
    Number.isInteger(sender.tab.id);

  if (!fromExtensionPage && !fromContentScript) return undefined;
  if (fromContentScript && !CONTENT_SCRIPT_ALLOWED_TYPES.has(message.type)) {
    return Promise.resolve({ ok: false, error: 'Message type not allowed from content script' });
  }

  return withStateLock(async () => {
    const res = await handleMessage(message, sender, fromExtensionPage);
    if (res?.state) res.state = shownState(res.state);
    return res;
  });
});

async function handleMessage(message, sender, fromExtensionPage) {
  const fromContentScript = !fromExtensionPage;
  const state = await loadState();
  // From here on "the queue" means the queue this message is about.
  const lane = laneOfMessage(message, sender, fromContentScript, state);
  switchLane(state, lane);
  const senderTabId = sender?.tab?.id ?? null;
  const playerPageTabId = fromExtensionPage && isPlayerPageUrl(sender.url) ? senderTabId : null;

  switch (message.type) {
    case 'GET_STATE': {
      const current = getCurrentItem(state);
      return {
        ok: true,
        state,
        isPlayerTab: senderTabId !== null && senderTabId === state.playerTabId,
        currentItem: current,
        remainingCount: getRemainingCount(state),
        hasNext: hasNextTrack(state),
        hasPrev: getActivePlaylist(state).items.length > 1,
      };
    }

    case 'GET_TAB_CONTEXT': {
      const queryUrl =
        typeof message.url === 'string' && message.url
          ? message.url.slice(0, 2048)
          : sender?.tab?.url || '';
      const activePl = getActivePlaylist(state);
      const currentForPlayer = getCurrentItem(state);
      const isThisPlayerTab =
        senderTabId !== null &&
        senderTabId === state.playerTabId &&
        (isPlayerPageUrl(sender?.url || '') ||
          isPlayerPageUrl(sender?.tab?.url || '') ||
          urlMatchesItem(currentForPlayer, queryUrl));
      const allowedQueueContext =
        fromExtensionPage ||
        isThisPlayerTab ||
        message.hasMedia === true ||
        isKnownMediaUrl(queryUrl);
      const found = queryUrl ? findInActiveQueue(state, queryUrl) : { index: -1, item: null };
      const nextItem = allowedQueueContext && queryUrl ? peekNextItem(state, queryUrl) : null;
      return {
        ok: true,
        isPlayerTab: isThisPlayerTab,
        isBoundTab: senderTabId !== null && senderTabId === state.playerTabId,
        sleepAtEnd: state.sleepTimer.mode === 'end_of_track',
        shouldAutoplay: Boolean(isThisPlayerTab && shouldAutoplay(state)),
        inQueue: found.index !== -1,
        queueIndex: found.index,
        queuedCanonicalUrls: filterQueuedUrlsForSite(activePl.items, queryUrl),
        remainingCount: getRemainingCount(state),
        currentItem: isThisPlayerTab ? currentForPlayer : null,
        nextItem,
        hasNext: Boolean(nextItem),
        hasPrev: activePl.items.length > 1,
        settings: state.settings,
        playback: isThisPlayerTab ? state.playback : null,
        sleepTimer: isThisPlayerTab ? state.sleepTimer : null,
      };
    }

    case 'GET_ACTIVE_TAB_MEDIA': {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!activeTab) return { ok: true, media: null, tabId: null };
      const media = await scrapeTabInfo(activeTab.id);
      return { ok: true, media, tabId: activeTab.id };
    }

    // The user started something in a tab. The queue follows them there, unless another tab is
    // still playing (then this is a side video and the queue stays where it is).
    case 'MEDIA_PLAYING': {
      if (senderTabId === null) return { ok: false, ignored: true };
      const pageUrl = parseHttpUrl(message.media?.url) || sender?.tab?.url || '';
      if (!isKnownMediaUrl(sender.url) && getActivePlaylist(state).items.length === 0) {
        return { ok: true, ignored: true };
      }
      if (await findTabPlayingElsewhere(state, senderTabId)) {
        return { ok: true, ignored: true, reason: 'other-tab-playing' };
      }
      bindPlayerTab(state, senderTabId);
      // The queue page opens on what you are watching.
      if (sender.tab.active) state.shownLane = lane;
      alignToWatching(state, pageUrl);
      const onCurrent = urlMatchesItem(getCurrentItem(state), pageUrl);
      state.playback.isPlaying = true;
      state.playback.detour = onCurrent
        ? null
        : {
            url: pageUrl,
            title: String(message.media?.title || '').slice(0, 300),
            author: String(message.media?.author || '').slice(0, 120),
            thumbnail: String(message.media?.thumbnail || '').slice(0, 2048),
          };
      if (onCurrent) state.autoplayIntent = null;
      await saveState(state);
      return { ok: true, isPlayerTab: onCurrent };
    }

    // Asked a few seconds before the end of a video: will the queue take over in this tab?
    case 'CAN_ADVANCE': {
      const pageUrl = typeof message.url === 'string' ? message.url : '';
      const elsewhere = await findTabPlayingElsewhere(state, senderTabId);
      const nextItem = elsewhere ? null : peekNextItem(state, pageUrl);
      return {
        ok: true,
        allowed: !elsewhere && state.settings.autoAdvance,
        nextItem,
        sleepAtEnd: !elsewhere && state.sleepTimer.mode === 'end_of_track',
      };
    }

    case 'ADD_TO_QUEUE': {
      const parsed = parseHttpUrl(message.item?.url);
      if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
      const res = addToQueue(state, { ...message.item, url: parsed });
      if (!res.item) return { ok: false, error: res.full ? 'Queue is full' : 'Invalid media item' };
      await saveState(state);
      return { ok: true, ...res, lane, state };
    }

    case 'PLAY_NEXT': {
      const parsed = parseHttpUrl(message.item?.url);
      if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
      const res = playNext(state, { ...message.item, url: parsed });
      if (!res.item) return { ok: false, error: res.full ? 'Queue is full' : 'Invalid media item' };
      await saveState(state);
      return { ok: true, ...res, lane, state };
    }

    case 'PLAY_NOW': {
      const parsed = parseHttpUrl(message.item?.url);
      if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
      const res = playNow(state, { ...message.item, url: parsed });
      if (!res.item) return { ok: false, error: res.full ? 'Queue is full' : 'Invalid media item' };
      await openOrNavigatePlayerTab(state, res.item, {
        focusTab: Boolean(message.focusTab),
        adoptTabId: Number.isInteger(message.adoptTabId) ? message.adoptTabId : senderTabId,
        playerPageTabId,
      });
      state.shownLane = state.lane;
      await saveState(state);
      return { ok: true, ...res, state };
    }

    case 'SELECT_ITEM': {
      const { items } = getActivePlaylist(state);
      const wanted =
        typeof message.id === 'string' ? items.find((it) => it.id === message.id) : items[message.index];
      let item;
      if (wanted && laneForUrl(wanted.url) !== state.lane) {
        // A reel in a playlist the user made: it plays in the Reels queue, never between videos.
        switchLane(state, laneForUrl(wanted.url));
        item = playNow(state, { ...wanted, id: undefined }).item;
      } else {
        item = wanted ? selectItem(state, { id: wanted.id }) : null;
      }
      if (!item) return { ok: false, error: 'Item not found' };
      await openOrNavigatePlayerTab(state, item, {
        focusTab: Boolean(message.focusTab),
        playerPageTabId,
      });
      state.shownLane = state.lane;
      await saveState(state);
      return { ok: true, item, state };
    }

    case 'REMOVE_ITEM': {
      const res = removeItem(state, message.id, { playlistId: message.playlistId || null });
      // Removing what is playing right now moves on to the item after it.
      if (res.removedWasCurrent && state.playback.isPlaying && !state.playback.detour) {
        const following =
          res.followingIndex === null
            ? null
            : selectItem(state, { index: findPlayable(state, res.followingIndex) });
        if (following) {
          await openOrNavigatePlayerTab(state, following, { focusTab: false, auto: true });
        } else {
          state.playback.isPlaying = false;
          await sendCommandToPlayerTab(state.playerTabId, {
            type: 'NEXTQUEUE_CONTROL',
            action: 'pause',
          });
        }
      }
      await saveState(state);
      return { ok: true, ...res, state };
    }

    case 'MOVE_ITEM': {
      const moved = moveItem(state, message.fromIndex, message.toIndex);
      if (moved) await saveState(state);
      return { ok: moved, state };
    }

    case 'NEXT_TRACK': {
      const auto = Boolean(message.auto);
      if (auto && !state.settings.autoAdvance) {
        state.playback.isPlaying = false;
        await saveState(state);
        return { ok: true, advanced: false, item: null, state };
      }

      let pageUrl = '';
      if (fromContentScript) {
        pageUrl = typeof message.currentUrl === 'string' ? message.currentUrl.slice(0, 2048) : sender.url;
        const elsewhere = await findTabPlayingElsewhere(state, senderTabId);
        if (elsewhere && (auto || !isKnownMediaUrl(sender.url))) {
          // Something else is still playing: a side video ending must not move the queue.
          return { ok: true, advanced: false, ignored: true, reason: 'other-tab-playing' };
        }
        if (elsewhere) {
          await sendCommandToPlayerTab(elsewhere.id, { type: 'NEXTQUEUE_CONTROL', action: 'pause' });
        }
        // The queue continues in the tab the user was just watching.
        bindPlayerTab(state, senderTabId);
        alignToWatching(state, pageUrl);
      } else {
        const playerTab = await getValidPlayerTab(state.playerTabId);
        if (playerTab && !isPlayerPageUrl(playerTab.url)) pageUrl = playerTab.url || '';
      }

      const res = advanceNext(state, { auto, pageUrl });
      if (res.item) {
        await openOrNavigatePlayerTab(state, res.item, {
          auto,
          focusTab: fromExtensionPage && Boolean(message.focusTab),
          sameTabId: fromContentScript ? senderTabId : null,
          restart: Boolean(res.repeatedOne),
        });
        if (res.repeatedOne) {
          await sendCommandToPlayerTab(state.playerTabId, {
            type: 'NEXTQUEUE_CONTROL',
            action: 'restart',
          });
        }
      } else if (res.stoppedBySleepTimer) {
        await sendCommandToPlayerTab(state.playerTabId, {
          type: 'NEXTQUEUE_CONTROL',
          action: 'pause',
        });
      }
      await saveState(state);
      return { ok: true, advanced: Boolean(res.item), ...res, state };
    }

    case 'PREV_TRACK': {
      // Content scripts may only control previous track from the active player tab.
      if (fromContentScript && (senderTabId === null || senderTabId !== state.playerTabId)) {
        return { ok: false, ignored: true };
      }
      // "Previous" while off on another video goes back to the queue item it interrupted.
      const wandered = fromContentScript && !urlMatchesItem(getCurrentItem(state), sender.url);
      const item = (wandered && getCurrentItem(state)) || advancePrev(state);
      if (item) {
        await openOrNavigatePlayerTab(state, item, { focusTab: false, restart: true });
      }
      await saveState(state);
      return { ok: true, item, state };
    }

    case 'PLAYER_CONTROL': {
      const action = message.action;
      if (!['play', 'pause', 'toggle', 'restart', 'seekTo', 'seekBy', 'setRate'].includes(action)) {
        return { ok: false, error: 'Invalid control action' };
      }
      const current = getCurrentItem(state);
      const firstItem = () => selectItem(state, { index: findPlayable(state) });

      // If user hits play/toggle when no player tab exists yet, launch current or first item!
      if ((action === 'play' || action === 'toggle') && !Number.isInteger(state.playerTabId)) {
        const itemToPlay = current || firstItem();
        if (!itemToPlay) return { ok: false, error: 'Queue is empty' };
        state.playback.isPlaying = true;
        await openOrNavigatePlayerTab(state, itemToPlay, {
          focusTab: Boolean(message.focusTab),
          playerPageTabId,
        });
        await saveState(state);
        return { ok: true, state };
      }

      const existing = await getValidPlayerTab(state.playerTabId);
      if (!existing) {
        const itemToPlay = action === 'play' || action === 'toggle' ? current || firstItem() : null;
        if (itemToPlay) {
          state.playback.isPlaying = true;
          await openOrNavigatePlayerTab(state, itemToPlay, {
            focusTab: Boolean(message.focusTab),
            playerPageTabId,
          });
          await saveState(state);
          return { ok: true, state };
        }
        state.playerTabId = null;
        state.playback.isPlaying = false;
        await saveState(state);
        return { ok: false, error: 'Player tab closed' };
      }

      await sendCommandToPlayerTab(existing.id, {
        type: 'NEXTQUEUE_CONTROL',
        action,
        value: message.value,
      });
      if (action === 'play') state.playback.isPlaying = true;
      if (action === 'pause') state.playback.isPlaying = false;
      if (action === 'toggle') state.playback.isPlaying = !state.playback.isPlaying;
      if (state.playback.isPlaying && ['play', 'toggle', 'restart'].includes(action)) pauseOtherLane(state);
      if (action === 'seekTo' && Number.isFinite(message.value)) {
        state.playback.currentTime = Math.max(0, message.value);
      }
      await saveState(state);
      return { ok: true, state };
    }

    case 'FOCUS_PLAYER_TAB': {
      const candidate = await getValidPlayerTab(state.playerTabId);
      const existing = isReusablePlayerTab(candidate, state) ? candidate : null;
      if (existing) {
        await browser.tabs.update(existing.id, { active: true });
        return { ok: true };
      }
      if (candidate && !existing) {
        state.playerTabId = null;
        await saveState(state);
      }
      // Never start playback implicitly just from tapping "Media Tab".
      return { ok: false, error: 'No playing media tab' };
    }

    case 'OPEN_FULL_PLAYER': {
      if (fromContentScript) {
        state.shownLane = lane; // from a reel you get the reels, from a video the videos
        // Coming from a media page with no player tab yet: play the next pick there instead of
        // piling up tabs.
        if (
          isKnownMediaUrl(sender.url) &&
          !isReusablePlayerTab(await getValidPlayerTab(state.playerTabId), state)
        ) {
          bindPlayerTab(state, senderTabId);
        }
        await saveState(state);
      }
      const url = browser.runtime.getURL('src/player/player.html');
      // Reuse an already-open full queue tab if present (avoids duplicate queue tabs)
      try {
        const openTabs = await browser.tabs.query({});
        const existingPlayer = (openTabs || []).find((t) => isPlayerPageUrl(t.url || ''));
        if (existingPlayer && Number.isInteger(existingPlayer.id)) {
          await browser.tabs.update(existingPlayer.id, { active: true });
          return { ok: true, focused: true };
        }
      } catch {
        // Fall through to creating a new tab
      }
      await browser.tabs.create({ url, active: true });
      return { ok: true };
    }

    case 'REPORT_PROGRESS': {
      // Content scripts may only report progress from the active player tab.
      if (fromContentScript && (senderTabId === null || senderTabId !== state.playerTabId)) {
        return { ok: true, ignored: true };
      }
      const progress = message.progress && typeof message.progress === 'object' ? message.progress : {};
      const current = getCurrentItem(state);
      const reportUrl = typeof progress.url === 'string' ? progress.url : fromContentScript ? sender.url : '';
      if (fromContentScript && !urlMatchesItem(current, reportUrl)) {
        // The tab is showing something else (or the previous video is still unloading). Its
        // position and title belong to that video, not to the queue's current item.
        const detour = state.playback.detour;
        if (detour && urlMatchesItem(detour, reportUrl)) {
          const flipped = state.playback.isPlaying !== Boolean(progress.isPlaying);
          state.playback = {
            ...state.playback,
            isPlaying: Boolean(progress.isPlaying),
            currentTime: Number.isFinite(progress.currentTime) ? Math.max(0, progress.currentTime) : 0,
            duration: Number.isFinite(progress.duration) ? Math.max(0, progress.duration) : 0,
            updatedAt: Date.now(),
          };
          if (flipped) await persistState(state);
          broadcastProgress(state);
        }
        return { ok: true, ignored: true };
      }
      state.playback.detour = null;
      if (progress.isPlaying === true) state.autoplayIntent = null;
      const beforeMeta = current
        ? `${current.title}\u0000${current.author}\u0000${current.thumbnail}`
        : '';
      const wasPlaying = state.playback.isPlaying;
      updatePlaybackProgress(state, progress);
      const afterMeta = current
        ? `${current.title}\u0000${current.author}\u0000${current.thumbnail}`
        : '';

      // Persist progress periodically / on state transitions instead of every 3s tick.
      const now = Date.now();
      const persistKey = `${state.currentItemId}:${state.playback.isPlaying}`;
      const shouldPersist =
        beforeMeta !== afterMeta ||
        progress.isPlaying !== wasPlaying ||
        persistKey !== lastProgressPersistKey ||
        now - lastProgressPersistAt >= 15000;
      if (shouldPersist) {
        await persistState(state);
        lastProgressPersistAt = now;
        lastProgressPersistKey = persistKey;
      }
      if (beforeMeta !== afterMeta) {
        broadcastState(shownState(state));
      } else {
        broadcastProgress(state);
      }
      return { ok: true };
    }

    case 'SET_PLAYBACK_RATE': {
      const rate = Number(message.rate);
      if (!Number.isFinite(rate)) return { ok: false, error: 'Invalid playback rate' };
      const clamped = Math.round(Math.min(4, Math.max(0.5, rate)) * 100) / 100;
      state.settings.playbackRate = clamped;
      if (Number.isInteger(state.playerTabId)) {
        await sendCommandToPlayerTab(state.playerTabId, {
          type: 'NEXTQUEUE_CONTROL',
          action: 'setRate',
          value: clamped,
        });
      }
      await saveState(state);
      return { ok: true, playbackRate: clamped, state };
    }

    case 'CYCLE_REPEAT': {
      const mode = cycleRepeatMode(state);
      await saveState(state);
      return { ok: true, repeatMode: mode, state };
    }

    case 'TOGGLE_SHUFFLE': {
      toggleShuffle(state);
      await saveState(state);
      return { ok: true, shuffle: state.shuffle, state };
    }

    case 'CLEAR_PLAYED': {
      const count = clearPlayed(state);
      await saveState(state);
      return { ok: true, count, state };
    }

    case 'CLEAR_QUEUE': {
      clearQueue(state);
      if (Number.isInteger(state.playerTabId)) {
        await sendCommandToPlayerTab(state.playerTabId, {
          type: 'NEXTQUEUE_CONTROL',
          action: 'pause',
        });
      }
      await saveState(state);
      return { ok: true, state };
    }

    case 'CREATE_PLAYLIST': {
      const pl = createPlaylist(state, message.name);
      if (!pl) return { ok: false, error: 'Playlist name required' };
      await saveState(state);
      return { ok: true, playlist: pl, state };
    }

    case 'DELETE_PLAYLIST': {
      switchLane(state, 'videos'); // playlists live on that side
      const ok = deletePlaylist(state, message.playlistId);
      if (ok) await saveState(state);
      return { ok, state };
    }

    case 'SWITCH_PLAYLIST': {
      const ok = switchPlaylist(state, message.playlistId);
      if (ok) {
        state.shownLane = state.lane;
        await saveState(state);
      }
      return { ok, state };
    }

    // The Videos / Reels switch. Only changes what is on show; whatever plays keeps playing.
    case 'SHOW_LANE': {
      state.shownLane = lane;
      await saveState(state);
      return { ok: true, state };
    }

    case 'SET_SLEEP_TIMER': {
      await configureSleepTimer(state, { mode: message.mode, minutes: message.minutes });
      await saveState(state);
      return { ok: true, sleepTimer: state.sleepTimer, state };
    }

    case 'UPDATE_SETTINGS': {
      updateSettings(state, message.patch || {});
      if (
        message.patch?.playbackRate !== undefined &&
        Number.isInteger(state.playerTabId)
      ) {
        await sendCommandToPlayerTab(state.playerTabId, {
          type: 'NEXTQUEUE_CONTROL',
          action: 'setRate',
          value: state.settings.playbackRate,
        });
      }
      await saveState(state);
      return { ok: true, settings: state.settings, state };
    }

    case 'IMPORT_STATE': {
      if (!message.data || typeof message.data !== 'object') {
        return { ok: false, error: 'Invalid backup data' };
      }
      const imported = hydrateState(message.data);
      // Tab numbers in a backup mean nothing here; the ones we play in stay ours.
      for (const l of LANES) {
        switchLane(state, l);
        switchLane(imported, l);
        imported.playerTabId = state.playerTabId;
      }
      await saveState(imported);
      return { ok: true, state: imported };
    }

    case 'CLEAR_HISTORY': {
      state.history = [];
      await saveState(state);
      return { ok: true, state };
    }

    default:
      return { ok: false, error: `Unknown message type: ${message.type}` };
  }
}
