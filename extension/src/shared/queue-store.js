/**
 * Pure queue, playlist, history, and settings state engine.
 * Designed so every state transition is deterministic and unit-testable,
 * and seamlessly persisted to browser.storage.local in MV3.
 */

import { canonicalizeUrl, createQueueItem } from './media-utils.js';

export const STATE_VERSION = 1;
export const DEFAULT_PLAYLIST_ID = 'up_next';
export const STORAGE_KEY = 'speedqueue_state_v1';
export const LEGACY_STORAGE_KEY = 'nextqueue_state_v1';
export const MAX_HISTORY_ITEMS = 60;
export const MAX_PLAYLISTS = 25;
export const MAX_ITEMS_PER_PLAYLIST = 500;

const MAX_NAME_LENGTH = 60;
const MAX_PLAYLIST_ID_LENGTH = 64;
const MAX_DISABLED_DOMAINS = 200;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const BOOLEAN_SETTINGS = Object.freeze([
  'backgroundPlayFix',
  'autoAdvance',
  'showFloatingPill',
  'showThumbnailButtons',
  'upNextCountdown',
  'autoRemovePlayed',
  'preferNativePlayerForDirectMedia',
  'resumePosition',
  'hijackGuard',
]);

export const DEFAULT_SETTINGS = Object.freeze({
  backgroundPlayFix: true,
  autoAdvance: true,
  showFloatingPill: true,
  showThumbnailButtons: true,
  upNextCountdown: true,
  autoRemovePlayed: false,
  playbackRate: 1.0,
  preferNativePlayerForDirectMedia: true,
  resumePosition: true,
  hijackGuard: true,
  disabledDomains: [],
});

export function createInitialState() {
  return {
    version: STATE_VERSION,
    activePlaylistId: DEFAULT_PLAYLIST_ID,
    playlists: [
      {
        id: DEFAULT_PLAYLIST_ID,
        name: 'Queue',
        createdAt: Date.now(),
        items: [],
      },
    ],
    currentIndex: -1,
    currentItemId: null,
    repeatMode: 'off', // 'off' | 'all' | 'one'
    shuffle: false,
    playerTabId: null,
    playback: {
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      updatedAt: 0,
    },
    sleepTimer: {
      mode: 'off', // 'off' | 'end_of_track' | 'duration'
      endsAt: 0,
    },
    history: [],
    settings: { ...DEFAULT_SETTINGS, disabledDomains: [] },
  };
}

function sanitizeDomainList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const value of list) {
    if (typeof value !== 'string') continue;
    const domain = value.toLowerCase().trim().slice(0, 253);
    if (!domain || !DOMAIN_RE.test(domain)) continue;
    if (!out.includes(domain)) out.push(domain);
    if (out.length >= MAX_DISABLED_DOMAINS) break;
  }
  return out;
}

function sanitizeSettings(baseSettings, patch) {
  const base = baseSettings && typeof baseSettings === 'object' ? baseSettings : DEFAULT_SETTINGS;
  const next = {
    ...DEFAULT_SETTINGS,
    disabledDomains: sanitizeDomainList(base.disabledDomains),
  };
  for (const key of BOOLEAN_SETTINGS) {
    if (typeof base[key] === 'boolean') next[key] = base[key];
  }
  if (Number.isFinite(Number(base.playbackRate))) {
    next.playbackRate = Math.round(Math.min(4, Math.max(0.5, Number(base.playbackRate))) * 100) / 100;
  }

  if (!patch || typeof patch !== 'object') return next;
  for (const key of BOOLEAN_SETTINGS) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key];
  }
  if (patch.playbackRate !== undefined) {
    const rate = Number(patch.playbackRate);
    if (Number.isFinite(rate)) {
      next.playbackRate = Math.round(Math.min(4, Math.max(0.5, rate)) * 100) / 100;
    }
  }
  if (Array.isArray(patch.disabledDomains)) {
    next.disabledDomains = sanitizeDomainList(patch.disabledDomains);
  }
  return next;
}

function toNonNegativeNumber(value, fallback = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, n);
}

function sanitizePlaylistId(rawId, seenIds) {
  let id = typeof rawId === 'string' ? rawId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, MAX_PLAYLIST_ID_LENGTH) : '';
  if (!id || seenIds.has(id)) {
    id = `pl_${Math.random().toString(36).slice(2, 10)}`;
  }
  while (seenIds.has(id)) {
    id = `pl_${Math.random().toString(36).slice(2, 10)}`;
  }
  seenIds.add(id);
  return id;
}

export function hydrateState(raw) {
  const base = createInitialState();
  if (!raw || typeof raw !== 'object') return base;

  const seenIds = new Set();
  const rawPlaylists = Array.isArray(raw.playlists) ? raw.playlists.slice(0, MAX_PLAYLISTS) : [];
  const playlists = [];
  for (const rawPl of rawPlaylists) {
    if (!rawPl || typeof rawPl !== 'object') continue;
    const id = sanitizePlaylistId(rawPl.id, seenIds);
    const name =
      (typeof rawPl.name === 'string' ? rawPl.name.trim().slice(0, MAX_NAME_LENGTH) : '') ||
      'Untitled Playlist';
    const items = [];
    const rawItems = Array.isArray(rawPl.items) ? rawPl.items.slice(0, MAX_ITEMS_PER_PLAYLIST) : [];
    for (const rawItem of rawItems) {
      const item = createQueueItem(rawItem);
      if (item) items.push(item);
    }
    playlists.push({
      id,
      name,
      createdAt: toNonNegativeNumber(rawPl.createdAt, Date.now(), 8.64e15) || Date.now(),
      items,
    });
  }

  if (playlists.length === 0) {
    playlists.push(...base.playlists);
  }
  if (!playlists.some((pl) => pl.id === DEFAULT_PLAYLIST_ID)) {
    playlists.unshift(base.playlists[0]);
  }

  const activePlaylistId = playlists.some((pl) => pl.id === raw.activePlaylistId)
    ? raw.activePlaylistId
    : DEFAULT_PLAYLIST_ID;

  const activePl = playlists.find((pl) => pl.id === activePlaylistId);
  let currentIndex = Number.isInteger(raw.currentIndex) ? raw.currentIndex : -1;
  if (raw.currentItemId) {
    const foundIdx = activePl.items.findIndex((it) => it.id === raw.currentItemId);
    if (foundIdx !== -1) currentIndex = foundIdx;
  }
  if (currentIndex >= activePl.items.length) {
    currentIndex = activePl.items.length - 1;
  }
  if (currentIndex < -1) currentIndex = -1;

  const currentItemId = currentIndex >= 0 && activePl.items[currentIndex] ? activePl.items[currentIndex].id : null;

  const history = [];
  const rawHistory = Array.isArray(raw.history) ? raw.history.slice(0, MAX_HISTORY_ITEMS) : [];
  for (const entry of rawHistory) {
    const item = createQueueItem(entry);
    if (!item) continue;
    item.playedAt = toNonNegativeNumber(entry?.playedAt, item.playedAt || Date.now(), 8.64e15) || Date.now();
    history.push(item);
    if (history.length >= MAX_HISTORY_ITEMS) break;
  }

  const playerTabId = Number.isInteger(raw.playerTabId) && raw.playerTabId >= 0 ? raw.playerTabId : null;

  return {
    version: STATE_VERSION,
    activePlaylistId,
    playlists,
    currentIndex,
    currentItemId,
    repeatMode: ['off', 'all', 'one'].includes(raw.repeatMode) ? raw.repeatMode : 'off',
    shuffle: Boolean(raw.shuffle),
    playerTabId,
    playback: {
      isPlaying: Boolean(raw.playback?.isPlaying),
      currentTime: toNonNegativeNumber(raw.playback?.currentTime, 0, 24 * 60 * 60),
      duration: toNonNegativeNumber(raw.playback?.duration, 0, 24 * 60 * 60),
      updatedAt: toNonNegativeNumber(raw.playback?.updatedAt, 0, 8.64e15),
    },
    sleepTimer: {
      mode: ['off', 'end_of_track', 'duration'].includes(raw.sleepTimer?.mode)
        ? raw.sleepTimer.mode
        : 'off',
      endsAt: toNonNegativeNumber(raw.sleepTimer?.endsAt, 0, 8.64e15),
    },
    history,
    settings: sanitizeSettings(DEFAULT_SETTINGS, raw.settings),
  };
}

export function getActivePlaylist(state) {
  return state.playlists.find((pl) => pl.id === state.activePlaylistId) || state.playlists[0];
}

export function getCurrentItem(state) {
  const pl = getActivePlaylist(state);
  if (!pl || state.currentIndex < 0 || state.currentIndex >= pl.items.length) return null;
  return pl.items[state.currentIndex];
}

export function getRemainingCount(state) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) return 0;
  // Number of items still upcoming (excludes the currently playing item).
  if (state.currentIndex < 0) return pl.items.length;
  return Math.max(0, pl.items.length - state.currentIndex - 1);
}

function syncCurrentPointers(state, preferredId = null) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) {
    state.currentIndex = -1;
    state.currentItemId = null;
    return;
  }
  if (preferredId) {
    const idx = pl.items.findIndex((it) => it.id === preferredId);
    if (idx !== -1) {
      state.currentIndex = idx;
      state.currentItemId = preferredId;
      return;
    }
  }
  if (state.currentIndex >= pl.items.length) {
    state.currentIndex = pl.items.length - 1;
  }
  if (state.currentIndex >= 0) {
    state.currentItemId = pl.items[state.currentIndex].id;
  } else {
    state.currentItemId = null;
  }
}

export function recordHistory(state, item) {
  if (!item || !item.url) return;
  const entry = {
    ...item,
    playedAt: Date.now(),
  };
  state.history = [
    entry,
    ...state.history.filter((h) => h.canonicalUrl !== entry.canonicalUrl),
  ].slice(0, MAX_HISTORY_ITEMS);
}

/**
 * Add an item to the end of a playlist (default: active playlist).
 * If an item with the same canonical URL already exists, updates its metadata without duplicating.
 */
export function addToQueue(state, rawItem, { playlistId = null } = {}) {
  const targetId = playlistId || state.activePlaylistId;
  const pl = state.playlists.find((p) => p.id === targetId) || getActivePlaylist(state);
  const item = createQueueItem(rawItem);
  if (!item) return { item: null, index: -1, deduplicated: false, invalid: true };
  if (pl.items.length >= MAX_ITEMS_PER_PLAYLIST) {
    const existingOverflow = pl.items.findIndex((it) => it.canonicalUrl === item.canonicalUrl);
    if (existingOverflow === -1) return { item: null, index: -1, deduplicated: false, full: true };
  }
  const existingIdx = pl.items.findIndex((it) => it.canonicalUrl === item.canonicalUrl);

  if (existingIdx !== -1) {
    const existing = pl.items[existingIdx];
    pl.items[existingIdx] = {
      ...existing,
      title: item.title || existing.title,
      author: item.author || existing.author,
      thumbnail: item.thumbnail || existing.thumbnail,
      duration: item.duration || existing.duration,
      directMediaUrl: item.directMediaUrl || existing.directMediaUrl,
    };
    return { item: pl.items[existingIdx], index: existingIdx, deduplicated: true };
  }

  pl.items.push(item);
  return { item, index: pl.items.length - 1, deduplicated: false };
}

/**
 * Insert an item immediately after the currently playing item ("Play Next").
 * If the item is already later/earlier in the queue, moves it into the Play Next slot!
 */
export function playNext(state, rawItem) {
  const pl = getActivePlaylist(state);
  const item = createQueueItem(rawItem);
  if (!item) return { item: null, index: -1, alreadyCurrent: false, invalid: true };
  const currentId = state.currentItemId;
  const existingIdx = pl.items.findIndex((it) => it.canonicalUrl === item.canonicalUrl);
  if (existingIdx === -1 && pl.items.length >= MAX_ITEMS_PER_PLAYLIST) {
    return { item: null, index: -1, alreadyCurrent: false, full: true };
  }

  // If it's already the currently playing item, just refresh metadata.
  if (existingIdx !== -1 && existingIdx === state.currentIndex) {
    pl.items[existingIdx] = {
      ...pl.items[existingIdx],
      title: item.title || pl.items[existingIdx].title,
      thumbnail: item.thumbnail || pl.items[existingIdx].thumbnail,
      duration: item.duration || pl.items[existingIdx].duration,
    };
    return { item: pl.items[existingIdx], index: existingIdx, alreadyCurrent: true };
  }

  let entry = item;
  if (existingIdx !== -1) {
    entry = {
      ...pl.items[existingIdx],
      title: item.title || pl.items[existingIdx].title,
      thumbnail: item.thumbnail || pl.items[existingIdx].thumbnail,
      duration: item.duration || pl.items[existingIdx].duration,
    };
    pl.items.splice(existingIdx, 1);
    syncCurrentPointers(state, currentId);
  }

  const insertIndex = state.currentIndex >= 0 ? state.currentIndex + 1 : 0;
  pl.items.splice(insertIndex, 0, entry);
  syncCurrentPointers(state, currentId);

  return { item: entry, index: insertIndex, alreadyCurrent: false };
}

/**
 * Insert (or locate) an item and set it as the currently playing item.
 */
export function playNow(state, rawItem) {
  const pl = getActivePlaylist(state);
  const item = createQueueItem(rawItem);
  if (!item) return { item: null, index: -1, invalid: true };
  const existingIdx = pl.items.findIndex((it) => it.canonicalUrl === item.canonicalUrl);
  if (existingIdx === -1 && pl.items.length >= MAX_ITEMS_PER_PLAYLIST) {
    return { item: null, index: -1, full: true };
  }

  let targetIdx;
  if (existingIdx !== -1) {
    pl.items[existingIdx] = {
      ...pl.items[existingIdx],
      title: item.title || pl.items[existingIdx].title,
      thumbnail: item.thumbnail || pl.items[existingIdx].thumbnail,
      duration: item.duration || pl.items[existingIdx].duration,
    };
    targetIdx = existingIdx;
  } else {
    targetIdx = state.currentIndex >= 0 ? state.currentIndex + 1 : 0;
    pl.items.splice(targetIdx, 0, item);
  }

  state.currentIndex = targetIdx;
  state.currentItemId = pl.items[targetIdx].id;
  state.playback = {
    isPlaying: true,
    currentTime: pl.items[targetIdx].resumeTime || 0,
    duration: pl.items[targetIdx].duration || 0,
    updatedAt: Date.now(),
  };
  recordHistory(state, pl.items[targetIdx]);
  return { item: pl.items[targetIdx], index: targetIdx };
}

/**
 * Select an existing queue item by ID or index to play.
 */
export function selectItem(state, { id = null, index = null } = {}) {
  const pl = getActivePlaylist(state);
  let targetIdx = -1;
  if (id) {
    targetIdx = pl.items.findIndex((it) => it.id === id);
  } else if (Number.isInteger(index) && index >= 0 && index < pl.items.length) {
    targetIdx = index;
  }
  if (targetIdx === -1) return null;

  state.currentIndex = targetIdx;
  state.currentItemId = pl.items[targetIdx].id;
  state.playback = {
    isPlaying: true,
    currentTime: pl.items[targetIdx].resumeTime || 0,
    duration: pl.items[targetIdx].duration || 0,
    updatedAt: Date.now(),
  };
  recordHistory(state, pl.items[targetIdx]);
  return pl.items[targetIdx];
}

/**
 * Remove an item by ID from the active (or specified) playlist.
 */
export function removeItem(state, itemId, { playlistId = null } = {}) {
  const targetPlId = playlistId || state.activePlaylistId;
  const pl = state.playlists.find((p) => p.id === targetPlId);
  if (!pl) return { removed: null, removedWasCurrent: false };

  const idx = pl.items.findIndex((it) => it.id === itemId);
  if (idx === -1) return { removed: null, removedWasCurrent: false };

  const [removed] = pl.items.splice(idx, 1);
  let removedWasCurrent = false;

  if (pl.id === state.activePlaylistId) {
    if (idx === state.currentIndex) {
      removedWasCurrent = true;
      if (pl.items.length === 0) {
        state.currentIndex = -1;
        state.currentItemId = null;
        state.playback.isPlaying = false;
      } else {
        state.currentIndex = Math.min(idx, pl.items.length - 1);
        state.currentItemId = pl.items[state.currentIndex].id;
      }
    } else if (idx < state.currentIndex) {
      state.currentIndex -= 1;
      syncCurrentPointers(state, state.currentItemId);
    }
  }

  return { removed, removedWasCurrent };
}

/**
 * Move an item within the active playlist (supports drag-drop & up/down buttons).
 */
export function moveItem(state, fromIndex, toIndex) {
  const pl = getActivePlaylist(state);
  if (
    fromIndex < 0 ||
    fromIndex >= pl.items.length ||
    toIndex < 0 ||
    toIndex >= pl.items.length ||
    fromIndex === toIndex
  ) {
    return false;
  }
  const currentId = state.currentItemId;
  const [moved] = pl.items.splice(fromIndex, 1);
  pl.items.splice(toIndex, 0, moved);
  syncCurrentPointers(state, currentId);
  return true;
}

/**
 * Advance to the next item in the queue.
 * Respects repeatMode ('off' | 'all' | 'one'), shuffle, autoRemovePlayed, and end_of_track sleep timer.
 */
export function advanceNext(state, { auto = false, randomFn = Math.random } = {}) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) {
    state.currentIndex = -1;
    state.currentItemId = null;
    state.playback.isPlaying = false;
    return { item: null, stoppedBySleepTimer: false, wrapped: false };
  }

  // Sleep timer: stop at end of current track
  if (auto && state.sleepTimer.mode === 'end_of_track') {
    state.sleepTimer = { mode: 'off', endsAt: 0 };
    state.playback.isPlaying = false;
    return { item: null, stoppedBySleepTimer: true, wrapped: false };
  }

  // Repeat One on natural track end
  if (auto && state.repeatMode === 'one' && state.currentIndex >= 0 && pl.items[state.currentIndex]) {
    const same = pl.items[state.currentIndex];
    same.resumeTime = 0;
    state.playback = {
      isPlaying: true,
      currentTime: 0,
      duration: same.duration || 0,
      updatedAt: Date.now(),
    };
    return { item: same, stoppedBySleepTimer: false, wrapped: false, repeatedOne: true };
  }

  const prevIndex = state.currentIndex;

  // Auto-remove played item when finishing naturally
  if (auto && state.settings.autoRemovePlayed && prevIndex >= 0 && prevIndex < pl.items.length) {
    pl.items.splice(prevIndex, 1);
    if (pl.items.length === 0) {
      state.currentIndex = -1;
      state.currentItemId = null;
      state.playback.isPlaying = false;
      return { item: null, stoppedBySleepTimer: false, wrapped: false };
    }
    const nextIdx = prevIndex < pl.items.length ? prevIndex : state.repeatMode === 'all' ? 0 : -1;
    if (nextIdx === -1) {
      state.currentIndex = -1;
      state.currentItemId = null;
      state.playback.isPlaying = false;
      return { item: null, stoppedBySleepTimer: false, wrapped: false };
    }
    state.currentIndex = nextIdx;
    state.currentItemId = pl.items[nextIdx].id;
    pl.items[nextIdx].resumeTime = 0;
    state.playback = {
      isPlaying: true,
      currentTime: 0,
      duration: pl.items[nextIdx].duration || 0,
      updatedAt: Date.now(),
    };
    recordHistory(state, pl.items[nextIdx]);
    return { item: pl.items[nextIdx], stoppedBySleepTimer: false, wrapped: prevIndex >= pl.items.length };
  }

  // Shuffle mode
  if (state.shuffle && pl.items.length > 1) {
    const candidates = pl.items
      .map((_, i) => i)
      .filter((i) => i !== prevIndex);
    const chosen = candidates[Math.floor(randomFn() * candidates.length)];
    state.currentIndex = chosen;
    state.currentItemId = pl.items[chosen].id;
    state.playback = {
      isPlaying: true,
      currentTime: 0,
      duration: pl.items[chosen].duration || 0,
      updatedAt: Date.now(),
    };
    recordHistory(state, pl.items[chosen]);
    return { item: pl.items[chosen], stoppedBySleepTimer: false, wrapped: false };
  }

  const nextIdx = prevIndex + 1;
  if (nextIdx < pl.items.length) {
    state.currentIndex = nextIdx;
    state.currentItemId = pl.items[nextIdx].id;
    state.playback = {
      isPlaying: true,
      currentTime: state.settings.resumePosition ? pl.items[nextIdx].resumeTime || 0 : 0,
      duration: pl.items[nextIdx].duration || 0,
      updatedAt: Date.now(),
    };
    recordHistory(state, pl.items[nextIdx]);
    return { item: pl.items[nextIdx], stoppedBySleepTimer: false, wrapped: false };
  }

  // Reached the end of queue
  if (state.repeatMode === 'all') {
    state.currentIndex = 0;
    state.currentItemId = pl.items[0].id;
    pl.items[0].resumeTime = 0;
    state.playback = {
      isPlaying: true,
      currentTime: 0,
      duration: pl.items[0].duration || 0,
      updatedAt: Date.now(),
    };
    recordHistory(state, pl.items[0]);
    return { item: pl.items[0], stoppedBySleepTimer: false, wrapped: true };
  }

  state.playback.isPlaying = false;
  return { item: null, stoppedBySleepTimer: false, wrapped: false };
}

/**
 * Go to previous item in the queue.
 */
export function advancePrev(state) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) return null;

  let prevIdx = state.currentIndex - 1;
  if (prevIdx < 0) {
    prevIdx = state.repeatMode === 'all' ? pl.items.length - 1 : 0;
  }
  state.currentIndex = prevIdx;
  state.currentItemId = pl.items[prevIdx].id;
  state.playback = {
    isPlaying: true,
    currentTime: 0,
    duration: pl.items[prevIdx].duration || 0,
    updatedAt: Date.now(),
  };
  recordHistory(state, pl.items[prevIdx]);
  return pl.items[prevIdx];
}

/**
 * Clear all played items (before currentIndex).
 */
export function clearPlayed(state) {
  const pl = getActivePlaylist(state);
  if (!pl || state.currentIndex <= 0) return 0;
  const count = state.currentIndex;
  pl.items.splice(0, count);
  state.currentIndex = 0;
  syncCurrentPointers(state, state.currentItemId);
  return count;
}

/**
 * Clear the entire active playlist.
 */
export function clearQueue(state) {
  const pl = getActivePlaylist(state);
  if (!pl) return;
  pl.items = [];
  state.currentIndex = -1;
  state.currentItemId = null;
  state.playback = { isPlaying: false, currentTime: 0, duration: 0, updatedAt: Date.now() };
}

/**
 * Update progress & metadata for the currently playing item.
 */
export function updatePlaybackProgress(state, { currentTime, duration, isPlaying, title, author, thumbnail } = {}) {
  const current = getCurrentItem(state);
  if (Number.isFinite(currentTime) && currentTime >= 0) {
    state.playback.currentTime = toNonNegativeNumber(currentTime, 0, 24 * 60 * 60);
  }
  if (Number.isFinite(duration) && duration > 0) {
    const safeDuration = toNonNegativeNumber(duration, 0, 24 * 60 * 60);
    state.playback.duration = safeDuration;
    if (current) current.duration = Math.floor(safeDuration);
  }
  if (typeof isPlaying === 'boolean') {
    state.playback.isPlaying = isPlaying;
  }
  state.playback.updatedAt = Date.now();

  if (current) {
    if (typeof title === 'string' && title.trim()) {
      current.title = title.trim().slice(0, 300);
    }
    if (typeof author === 'string' && author.trim()) {
      current.author = author.trim().slice(0, 120);
    }
    if (typeof thumbnail === 'string') {
      const trimmed = thumbnail.trim();
      if (trimmed.length <= 2048 && /^https:\/\//i.test(trimmed)) {
        current.thumbnail = trimmed;
      }
    }
    // Save resume position for long media (> 2 min), clear near the end
    if (
      state.settings.resumePosition &&
      Number.isFinite(duration) &&
      duration >= 120 &&
      Number.isFinite(currentTime)
    ) {
      if (duration - currentTime <= 15 || currentTime < 5) {
        current.resumeTime = 0;
      } else {
        current.resumeTime = Math.floor(Math.min(currentTime, 24 * 60 * 60));
      }
    }
  }
}

/**
 * Playlist CRUD helpers.
 */
export function createPlaylist(state, name) {
  if (state.playlists.length >= MAX_PLAYLISTS) return null;
  const cleanName = String(name || '').trim().slice(0, 48);
  if (!cleanName) return null;
  const pl = {
    id: `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: cleanName,
    createdAt: Date.now(),
    items: [],
  };
  state.playlists.push(pl);
  return pl;
}

export function deletePlaylist(state, playlistId) {
  if (playlistId === DEFAULT_PLAYLIST_ID) return false;
  const idx = state.playlists.findIndex((p) => p.id === playlistId);
  if (idx === -1) return false;
  state.playlists.splice(idx, 1);
  if (state.activePlaylistId === playlistId) {
    state.activePlaylistId = DEFAULT_PLAYLIST_ID;
    state.currentIndex = -1;
    state.currentItemId = null;
    state.playback.isPlaying = false;
  }
  return true;
}

export function switchPlaylist(state, playlistId) {
  const pl = state.playlists.find((p) => p.id === playlistId);
  if (!pl) return false;
  if (state.activePlaylistId === playlistId) return true;
  state.activePlaylistId = playlistId;
  state.currentIndex = pl.items.length > 0 ? 0 : -1;
  state.currentItemId = pl.items[0]?.id || null;
  state.playback.isPlaying = false;
  return true;
}

export function cycleRepeatMode(state) {
  const order = ['off', 'all', 'one'];
  const next = order[(order.indexOf(state.repeatMode) + 1) % order.length];
  state.repeatMode = next;
  return next;
}

export function updateSettings(state, patch) {
  if (!patch || typeof patch !== 'object') return state.settings;
  state.settings = sanitizeSettings(state.settings, patch);
  return state.settings;
}

/**
 * Find whether a URL is already in the active playlist.
 */
export function findInActiveQueue(state, rawUrl) {
  const canonical = canonicalizeUrl(rawUrl);
  const pl = getActivePlaylist(state);
  const index = pl.items.findIndex((it) => it.canonicalUrl === canonical);
  return { index, item: index >= 0 ? pl.items[index] : null };
}

/**
 * Peek at the next item that will play after the current item (or current page URL),
 * without mutating state. Used for the YouTube-style "Up Next in 5s" countdown banner.
 */
export function peekNextItem(state, currentPageUrl = '') {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) return null;

  if (state.sleepTimer?.mode === 'end_of_track') return null;

  if (state.repeatMode === 'one' && state.currentIndex >= 0 && pl.items[state.currentIndex]) {
    return pl.items[state.currentIndex];
  }

  let baseIndex = state.currentIndex;
  // If queue hasn't started yet (currentIndex === -1), check if the user is already
  // watching an item in the queue so we don't offer the same video as "Up Next".
  if (baseIndex < 0 && currentPageUrl) {
    const found = findInActiveQueue(state, currentPageUrl);
    if (found.index !== -1) {
      baseIndex = found.index;
    }
  }

  const nextIdx = baseIndex + 1;
  if (nextIdx >= 0 && nextIdx < pl.items.length) {
    return pl.items[nextIdx];
  }

  if (state.repeatMode === 'all' && pl.items.length > 0) {
    return pl.items[0];
  }

  return null;
}
