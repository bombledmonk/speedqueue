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
  parseHttpUrl,
} from '../shared/media-utils.js';

const SLEEP_ALARM_NAME = 'speedqueue_sleep_timer';

// Serialize storage read-modify-write operations to prevent concurrent races.
let stateLock = Promise.resolve();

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
  browser.runtime.sendMessage(payload).catch(() => {});

  // Sync live queue state (nextItem, queued checkmarks, settings) across ALL open web tabs
  const activePl = getActivePlaylist(state);
  const queuedCanonicalUrls = activePl.items.map((it) => it.canonicalUrl);
  const remainingCount = getRemainingCount(state);
  const currentItem = getCurrentItem(state);
  const hasPrev = activePl.items.length > 1;

  browser.tabs
    .query({ url: ['http://*/*', 'https://*/*'] })
    .then((tabs) => {
      for (const tab of tabs) {
        if (!Number.isInteger(tab.id)) continue;
        const isPlayer = tab.id === state.playerTabId;
        const tabNextItem = peekNextItem(state, tab.url || '');
        browser.tabs
          .sendMessage(tab.id, {
            type: 'NEXTQUEUE_TAB_SYNC',
            isPlayerTab: isPlayer,
            currentItem,
            nextItem: tabNextItem,
            queuedCanonicalUrls,
            remainingCount,
            hasNext: Boolean(tabNextItem),
            hasPrev,
            settings: state.settings,
            playback: state.playback,
            sleepTimer: state.sleepTimer,
          })
          .catch(() => {});
      }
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

  const existingTab = await getValidPlayerTab(state.playerTabId);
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
  const mins = Number(minutes);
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
  withStateLock(async () => {
    const state = await loadState();
    // Validate playerTabId still exists across browser restarts
    const tab = await getValidPlayerTab(state.playerTabId);
    if (!tab) {
      state.playerTabId = null;
      state.playback.isPlaying = false;
    }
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
  withStateLock(async () => {
    const state = await loadState();
    if (state.playerTabId !== tabId) return;
    const current = getCurrentItem(state);
    if (!current) return;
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
        const queryUrl = message.url || sender?.tab?.url || '';
        const found = queryUrl ? findInActiveQueue(state, queryUrl) : { index: -1, item: null };
        const activePl = getActivePlaylist(state);
        const nextItem = peekNextItem(state, queryUrl);
        const isThisPlayerTab = senderTabId !== null && senderTabId === state.playerTabId;
        return {
          ok: true,
          isPlayerTab: isThisPlayerTab,
          shouldAutoplay: Boolean(isThisPlayerTab && state.playback.isPlaying),
          inQueue: found.index !== -1,
          queueIndex: found.index,
          queuedCanonicalUrls: activePl.items.map((it) => it.canonicalUrl),
          remainingCount: getRemainingCount(state),
          currentItem: getCurrentItem(state),
          nextItem,
          hasNext: Boolean(nextItem),
          hasPrev: activePl.items.length > 1,
          settings: state.settings,
          playback: state.playback,
          sleepTimer: state.sleepTimer,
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
        await saveState(state);
        return { ok: true, ...res, state };
      }

      case 'PLAY_NEXT': {
        const parsed = parseHttpUrl(message.item?.url);
        if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
        const res = playNext(state, { ...message.item, url: parsed });
        await saveState(state);
        return { ok: true, ...res, state };
      }

      case 'PLAY_NOW': {
        const parsed = parseHttpUrl(message.item?.url);
        if (!parsed) return { ok: false, error: 'Invalid HTTP(S) URL' };
        const res = playNow(state, { ...message.item, url: parsed });
        await openOrNavigatePlayerTab(state, res.item, {
          focusTab: Boolean(message.focusTab),
          adoptTabId: message.adoptTabId ?? senderTabId,
        });
        await saveState(state);
        return { ok: true, ...res, state };
      }

      case 'SELECT_ITEM': {
        const item = selectItem(state, { id: message.id, index: message.index });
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
        // Adopt the active viewing tab if the user queued items while watching normally (2A In-Tab Auto-Adopt)
        if (
          senderTabId !== null &&
          (message.adoptSenderTab || state.playerTabId === null || !(await getValidPlayerTab(state.playerTabId)))
        ) {
          state.playerTabId = senderTabId;
        } else if (auto && senderTabId !== null && state.playerTabId !== null && senderTabId !== state.playerTabId) {
          return { ok: true, advanced: false, ignored: true };
        }

        // If queue pointer hasn't started yet and the user is currently watching an item
        // that's already in the queue, align currentIndex to it so advanceNext plays the NEXT one.
        if (state.currentIndex < 0 && message.currentUrl) {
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
        const item = advancePrev(state);
        if (item) {
          await openOrNavigatePlayerTab(state, item, { focusTab: false });
        }
        await saveState(state);
        return { ok: true, item, state };
      }

      case 'PLAYER_CONTROL': {
        const action = message.action;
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
          state.playback.currentTime = message.value;
        }
        await saveState(state);
        return { ok: true, state };
      }

      case 'FOCUS_PLAYER_TAB': {
        const existing = await getValidPlayerTab(state.playerTabId);
        if (existing) {
          await browser.tabs.update(existing.id, { active: true });
          return { ok: true };
        }
        const current = getCurrentItem(state) || selectItem(state, { index: 0 });
        if (current) {
          await openOrNavigatePlayerTab(state, current, { focusTab: true });
          await saveState(state);
          return { ok: true };
        }
        await browser.tabs.create({
          url: browser.runtime.getURL('src/player/player.html'),
          active: true,
        });
        return { ok: true };
      }

      case 'OPEN_FULL_PLAYER': {
        const url = browser.runtime.getURL('src/player/player.html');
        await browser.tabs.create({ url, active: true });
        return { ok: true };
      }

      case 'REPORT_PROGRESS': {
        if (senderTabId !== null && state.playerTabId !== null && senderTabId !== state.playerTabId) {
          return { ok: true, ignored: true };
        }
        updatePlaybackProgress(state, message.progress || {});
        await saveState(state);
        return { ok: true };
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

      case 'DISABLE_PILL_FOR_DOMAIN': {
        const domain = String(message.domain || '').toLowerCase().trim();
        if (domain && !state.settings.disabledDomains.includes(domain)) {
          state.settings.disabledDomains.push(domain);
          await saveState(state);
        }
        return { ok: true, state };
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
