/**
 * SpeedQueue MV3 Background Event Page Controller (Mobile & Desktop).
 * All state is persisted to browser.storage.local and serialized through a lock
 * so non-persistent event page unloads never lose queue or player state.
 */

import {
  LEGACY_STORAGE_KEY,
  STORAGE_KEY,
  addToQueue,
  advanceNext,
  advancePrev,
  clearPlayed,
  clearQueue,
  createPlaylist,
  cycleRepeatMode,
  deletePlaylist,
  findInActiveQueue,
  getActivePlaylist,
  getCurrentItem,
  getRemainingCount,
  hydrateState,
  moveItem,
  peekNextItem,
  playNext,
  playNow,
  removeItem,
  selectItem,
  switchPlaylist,
  updatePlaybackProgress,
  updateSettings,
} from '../shared/queue-store.js';
import {
  canonicalizeUrl,
  classifyDirectMediaUrl,
  cleanMediaTitle,
  extractYouTubeId,
  isKnownMediaUrl,
  parseHttpUrl,
} from '../shared/media-utils.js';

const SLEEP_ALARM_NAME = 'speedqueue_sleep_timer';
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

async function saveState(state) {
  await browser.storage.local.set({ [STORAGE_KEY]: state });
  await updateBadge(state);
  broadcastState(state);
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
  const activePl = getActivePlaylist(state);
  const remainingCount = getRemainingCount(state);
  const currentItem = getCurrentItem(state);
  const hasPrev = activePl.items.length > 1;

  browser.tabs
    .query({ url: ['http://*/*', 'https://*/*'] })
    .then((tabs) => {
      for (const tab of tabs) {
        if (!Number.isInteger(tab.id)) continue;
        const isPlayer = isTabPlayerForCurrentItem(tab, state);
        const allowQueueContext = isPlayer || isKnownMediaUrl(tab.url || '');
        const tabNextItem = allowQueueContext ? peekNextItem(state, tab.url || '') : null;
        const tabPayload = {
          type: 'NEXTQUEUE_TAB_SYNC',
          isPlayerTab: isPlayer,
          queuedCanonicalUrls: filterQueuedUrlsForSite(activePl.items, tab.url),
          remainingCount,
          hasPrev,
          settings: state.settings,
        };
        if (allowQueueContext) {
          tabPayload.currentItem = isPlayer ? currentItem : null;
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
      playback: state.playback,
      currentItemId: state.currentItemId,
      duration: current?.duration ?? 0,
      resumeTime: current?.resumeTime ?? 0,
    })
    .catch(() => {});
}

function hasNextTrack(state) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) return false;
  if (state.repeatMode === 'all' || state.repeatMode === 'one') return true;
  if (state.shuffle && pl.items.length > 1) return true;
  return state.currentIndex + 1 < pl.items.length;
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
 * Does rawUrl represent the same media as queue item? YouTube videos compare by video ID;
 * other URLs compare by origin+pathname (query tokens/redirects may differ).
 */
function urlMatchesItem(item, rawUrl) {
  if (!item || typeof rawUrl !== 'string' || !rawUrl) return false;
  const itemYt = extractYouTubeId(item.url);
  const urlYt = extractYouTubeId(rawUrl);
  if (itemYt || urlYt) return Boolean(itemYt && urlYt && itemYt === urlYt);
  try {
    const a = new URL(item.url);
    const b = new URL(rawUrl);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return canonicalizeUrl(rawUrl) === item.canonicalUrl;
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
 * During a transition the bound tab still shows the previous queued item, so a
 * player tab may legitimately match any queued or recently played item.
 */
function tabMatchesQueuedOrPlayedMedia(tab, state) {
  if (!tab) return false;
  if (isPlayerPageUrl(tab.url)) return true;
  if (!tab.url) return true; // URL temporarily unavailable; fall back to ID match
  const history = Array.isArray(state.history) ? state.history : [];
  const playlists = Array.isArray(state.playlists) ? state.playlists : [];
  const candidates = [...history, ...playlists.flatMap((pl) => (Array.isArray(pl.items) ? pl.items : []))];
  return candidates.some((item) => urlMatchesItem(item, tab.url));
}

async function openOrNavigatePlayerTab(state, item, { focusTab = false, adoptTabId = null } = {}) {
  if (!item) return null;
  const targetUrl = buildTargetUrlForItem(state, item);
  if (!targetUrl) return null;

  // If the user triggered "Play Now" on the tab already displaying this item, adopt it without reload.
  if (Number.isInteger(adoptTabId)) {
    const adoptTab = await getValidPlayerTab(adoptTabId);
    if (adoptTab && adoptTab.url && canonicalizeUrl(adoptTab.url) === item.canonicalUrl) {
      state.playerTabId = adoptTab.id;
      await sendCommandToPlayerTab(state.playerTabId, {
        type: 'NEXTQUEUE_PLAYER_ACTIVATE',
        item,
        settings: state.settings,
        hasNext: hasNextTrack(state),
        hasPrev: getActivePlaylist(state).items.length > 1,
        autoplay: true,
      });
      return adoptTab;
    }
  }

  const boundTab = (await getValidPlayerTab(state.playerTabId)) || null;
  const existingTab = boundTab && tabMatchesQueuedOrPlayedMedia(boundTab, state) ? boundTab : null;
  if (!existingTab) {
    // The previously bound tab was closed, reused, or navigated away; don't navigate an unrelated tab.
    state.playerTabId = null;
  }
  if (existingTab) {
    // Same-origin YouTube SPA navigation: keeps the live <video> element & Firefox Android autoplay gesture alive!
    const nextYtId = extractYouTubeId(item.url);
    const onYouTubeTab =
      existingTab.url && /^https?:\/\/([a-z0-9-]+\.)?youtube\.com\//i.test(existingTab.url);
    if (nextYtId && onYouTubeTab) {
      try {
        const spaRes = await browser.tabs.sendMessage(existingTab.id, {
          type: 'NEXTQUEUE_SPA_NAVIGATE_YT',
          videoId: nextYtId,
          item,
          settings: state.settings,
          hasNext: hasNextTrack(state),
          hasPrev: getActivePlaylist(state).items.length > 1,
        });
        if (spaRes && spaRes.handled) {
          if (focusTab) {
            await browser.tabs.update(existingTab.id, { active: true });
          }
          state.playerTabId = existingTab.id;
          return existingTab;
        }
      } catch {
        // Content script not ready or SPA failed — fall through to standard navigation
      }
    }

    // If navigating to the same player.html page with a different itemId, reload or message directly.
    const playerBase = browser.runtime.getURL('src/player/player.html');
    if (
      existingTab.url &&
      existingTab.url.startsWith(playerBase) &&
      targetUrl.startsWith(playerBase)
    ) {
      await browser.tabs.update(existingTab.id, {
        url: targetUrl,
        active: focusTab ? true : undefined,
      });
      return existingTab;
    }

    const updated = await browser.tabs.update(existingTab.id, {
      url: targetUrl,
      active: focusTab ? true : undefined,
    });
    state.playerTabId = updated.id;
    return updated;
  }

  const created = await browser.tabs.create({
    url: targetUrl,
    active: focusTab,
  });
  state.playerTabId = created.id;
  return created;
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
    state.playerTabId = null;
    state.playback.isPlaying = false;
    // Clear expired sleep timer
    if (state.sleepTimer.mode === 'duration' && state.sleepTimer.endsAt <= Date.now()) {
      state.sleepTimer = { mode: 'off', endsAt: 0 };
    }
    await saveState(state);
  });
});

browser.tabs.onRemoved.addListener((tabId) => {
  withStateLock(async () => {
    const state = await loadState();
    if (state.playerTabId === tabId) {
      state.playerTabId = null;
      state.playback.isPlaying = false;
      await saveState(state);
    }
  });
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete') return;
  return withStateLock(async () => {
    const state = await loadState();
    if (state.playerTabId !== tabId) return;
    const tab = await getValidPlayerTab(tabId);
    const current = getCurrentItem(state);
    if (!tab || !current || !isTabPlayerForCurrentItem(tab, state)) {
      // The tab we bound as the player has navigated away / been reused; clear the binding
      // instead of autoplaying or showing a tap-to-play overlay on an unrelated page.
      state.playerTabId = null;
      state.playback.isPlaying = false;
      await saveState(state);
      return;
    }
    await sendCommandToPlayerTab(tabId, {
      type: 'NEXTQUEUE_PLAYER_ACTIVATE',
      item: current,
      settings: state.settings,
      hasNext: hasNextTrack(state),
      hasPrev: getActivePlaylist(state).items.length > 1,
      autoplay: state.playback.isPlaying,
    });
  });
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== SLEEP_ALARM_NAME) return;
  withStateLock(async () => {
    const state = await loadState();
    state.sleepTimer = { mode: 'off', endsAt: 0 };
    state.playback.isPlaying = false;
    if (Number.isInteger(state.playerTabId)) {
      await sendCommandToPlayerTab(state.playerTabId, { type: 'NEXTQUEUE_CONTROL', action: 'pause' });
    }
    await saveState(state);
  });
});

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
    const state = await loadState();
    const senderTabId = sender?.tab?.id ?? null;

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
          shouldAutoplay: Boolean(isThisPlayerTab && state.playback.isPlaying),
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

      case 'ADD_TO_QUEUE': {
        const parsed = parseHttpUrl(message.item?.url);
        if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
        const res = addToQueue(
          state,
          { ...message.item, url: parsed },
          { playlistId: message.playlistId || null },
        );
        if (!res.item) return { ok: false, error: res.full ? 'Queue is full' : 'Invalid media item' };
        await saveState(state);
        return { ok: true, ...res, state };
      }

      case 'PLAY_NEXT': {
        const parsed = parseHttpUrl(message.item?.url);
        if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
        const res = playNext(state, { ...message.item, url: parsed });
        if (!res.item) return { ok: false, error: res.full ? 'Queue is full' : 'Invalid media item' };
        await saveState(state);
        return { ok: true, ...res, state };
      }

      case 'PLAY_NOW': {
        const parsed = parseHttpUrl(message.item?.url);
        if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
        const res = playNow(state, { ...message.item, url: parsed });
        if (!res.item) return { ok: false, error: res.full ? 'Queue is full' : 'Invalid media item' };
        await openOrNavigatePlayerTab(state, res.item, {
          focusTab: Boolean(message.focusTab),
          adoptTabId: Number.isInteger(message.adoptTabId) ? message.adoptTabId : senderTabId,
        });
        await saveState(state);
        return { ok: true, ...res, state };
      }

      case 'SELECT_ITEM': {
        const item = selectItem(state, {
          id: typeof message.id === 'string' ? message.id : null,
          index: Number.isInteger(message.index) ? message.index : null,
        });
        if (!item) return { ok: false, error: 'Item not found' };
        await openOrNavigatePlayerTab(state, item, { focusTab: Boolean(message.focusTab) });
        await saveState(state);
        return { ok: true, item, state };
      }

      case 'REMOVE_ITEM': {
        const res = removeItem(state, message.id, { playlistId: message.playlistId || null });
        if (res.removedWasCurrent) {
          const nextCurrent = getCurrentItem(state);
          if (nextCurrent && state.playback.isPlaying) {
            await openOrNavigatePlayerTab(state, nextCurrent, { focusTab: false });
          } else if (Number.isInteger(state.playerTabId)) {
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

        const existingPlayerTab = await getValidPlayerTab(state.playerTabId);
        const existingPlayerValid = Boolean(
          existingPlayerTab && tabMatchesQueuedOrPlayedMedia(existingPlayerTab, state),
        );
        const isFromPlayerTab =
          senderTabId !== null && senderTabId === state.playerTabId && existingPlayerValid;
        if (existingPlayerTab && !existingPlayerValid) {
          // Stale binding (tab reused or navigated away) — clear so we never hijack it.
          state.playerTabId = null;
        }

        // 2A In-Tab Auto-Adopt: only adopt the sending tab when no valid player tab exists,
        // so a content script can never hijack an already-active playerTabId.
        if (senderTabId !== null && !isFromPlayerTab) {
          if (message.adoptSenderTab && !existingPlayerValid) {
            state.playerTabId = senderTabId;
          } else if (auto) {
            return { ok: true, advanced: false, ignored: true };
          }
        }

        // If queue pointer hasn't started yet and the user is currently watching an item
        // that's already in the queue, align currentIndex to it so advanceNext plays the NEXT one.
        if (state.currentIndex < 0 && typeof message.currentUrl === 'string') {
          const found = findInActiveQueue(state, message.currentUrl);
          if (found.index !== -1) {
            state.currentIndex = found.index;
            state.currentItemId = found.item.id;
          }
        }

        const res = advanceNext(state, { auto });
        if (res.item) {
          if (res.repeatedOne && Number.isInteger(state.playerTabId)) {
            await sendCommandToPlayerTab(state.playerTabId, {
              type: 'NEXTQUEUE_CONTROL',
              action: 'restart',
            });
          } else {
            await openOrNavigatePlayerTab(state, res.item, { focusTab: false });
          }
        } else if (Number.isInteger(state.playerTabId)) {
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
        const item = advancePrev(state);
        if (item) {
          await openOrNavigatePlayerTab(state, item, { focusTab: false });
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

        // If user hits play/toggle when no player tab exists yet, launch current or first item!
        if ((action === 'play' || action === 'toggle') && !Number.isInteger(state.playerTabId)) {
          const itemToPlay = current || selectItem(state, { index: 0 });
          if (!itemToPlay) return { ok: false, error: 'Queue is empty' };
          state.playback.isPlaying = true;
          await openOrNavigatePlayerTab(state, itemToPlay, { focusTab: Boolean(message.focusTab) });
          await saveState(state);
          return { ok: true, state };
        }

        const existing = await getValidPlayerTab(state.playerTabId);
        if (!existing) {
          const itemToPlay = current || selectItem(state, { index: 0 });
          if (itemToPlay && (action === 'play' || action === 'toggle')) {
            state.playback.isPlaying = true;
            await openOrNavigatePlayerTab(state, itemToPlay, { focusTab: Boolean(message.focusTab) });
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
        if (action === 'seekTo' && Number.isFinite(message.value)) {
          state.playback.currentTime = Math.max(0, message.value);
        }
        await saveState(state);
        return { ok: true, state };
      }

      case 'FOCUS_PLAYER_TAB': {
        const candidate = await getValidPlayerTab(state.playerTabId);
        const existing = candidate && tabMatchesQueuedOrPlayedMedia(candidate, state) ? candidate : null;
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
          await browser.storage.local.set({ [STORAGE_KEY]: state });
          lastProgressPersistAt = now;
          lastProgressPersistKey = persistKey;
        }
        if (beforeMeta !== afterMeta) {
          broadcastState(state);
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
        state.shuffle = !state.shuffle;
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
        const ok = deletePlaylist(state, message.playlistId);
        if (ok) await saveState(state);
        return { ok, state };
      }

      case 'SWITCH_PLAYLIST': {
        const ok = switchPlaylist(state, message.playlistId);
        if (ok) await saveState(state);
        return { ok, state };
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
        const imported = hydrateState({
          ...message.data,
          playerTabId: state.playerTabId,
        });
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
  });
});
