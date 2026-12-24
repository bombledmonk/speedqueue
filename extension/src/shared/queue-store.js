/**
 * Pure queue, playlist, history, and settings state engine.
 * Designed so every state transition is deterministic and unit-testable,
 * and seamlessly persisted to browser.storage.local in MV3.
 */

import {
  canonicalizeUrl,
  createQueueItem,
  extractReel,
  extractYouTubeId,
  laneForUrl,
} from './media-utils.js';

export const STATE_VERSION = 1;
export const DEFAULT_PLAYLIST_ID = 'up_next';
export const REELS_PLAYLIST_ID = 'reels';
/**
 * Two queues that never mix: 'videos' (everything, YouTube Shorts included) and 'reels' (Instagram
 * and Facebook). Each has its own place, player tab, speed, repeat and shuffle.
 */
export const LANES = Object.freeze(['videos', 'reels']);
export const STORAGE_KEY = 'speedqueue_state_v1';
export const LEGACY_STORAGE_KEY = 'nextqueue_state_v1';
export const MAX_HISTORY_ITEMS = 60;
export const MAX_PLAYLISTS = 26; // the two built-in queues included
export const MAX_ITEMS_PER_PLAYLIST = 500;

const MAX_NAME_LENGTH = 60;
const MAX_PLAYLIST_ID_LENGTH = 64;
const MAX_DISABLED_DOMAINS = 200;
export const CONTROLS_PLACEMENTS = Object.freeze(['page', 'floating']);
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
  // 'page': built into the site's own layout where we know how; 'floating': always a floating bar
  controlsPlacement: 'page',
  disabledDomains: [],
});

function emptyPlayback() {
  return {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    updatedAt: 0,
    // Set while the player tab is showing something that is not in the queue
    detour: null, // { url, title, author, thumbnail }
  };
}

/** Everything one lane keeps to itself. (Its speed too: that one lives in settings.playbackRate.) */
function createLane(playlistId) {
  return {
    activePlaylistId: playlistId,
    currentIndex: -1,
    currentItemId: null,
    repeatMode: 'off', // 'off' | 'all' | 'one'
    shuffle: false,
    shuffleSeed: 1,
    shufflePlayed: [], // item ids already played in this shuffle round
    forcedNext: [], // item ids the user explicitly asked to play next (beats shuffle)
    // The tab that most recently played the user's media. The queue plays here.
    playerTabId: null,
    // Set when we navigate a tab to an item, cleared once it is really playing.
    autoplayIntent: null, // { itemId, at }
    playback: emptyPlayback(),
  };
}
const LANE_KEYS = Object.freeze(Object.keys(createLane('')));

export function createInitialState() {
  const builtIn = (id, name) => ({ id, name, createdAt: Date.now(), items: [] });
  return {
    version: STATE_VERSION,
    // The lane whose values sit directly on this object, so all code below just works on "the
    // queue". The other lane's values wait in `parked`. See switchLane().
    lane: 'videos',
    // The lane the queue page and popup show. Saved state always has lane === shownLane.
    shownLane: 'videos',
    ...createLane(DEFAULT_PLAYLIST_ID),
    parked: { ...createLane(REELS_PLAYLIST_ID), playbackRate: 1.0 },
    playlists: [builtIn(DEFAULT_PLAYLIST_ID, 'Videos'), builtIn(REELS_PLAYLIST_ID, 'Reels')],
    sleepTimer: {
      mode: 'off', // 'off' | 'end_of_track' | 'duration'
      endsAt: 0,
    },
    history: [],
    settings: { ...DEFAULT_SETTINGS, disabledDomains: [] },
  };
}

/** Work on the other lane from here on. Items are shared; everything a lane owns is swapped. */
export function switchLane(state, lane) {
  if (!LANES.includes(lane) || state.lane === lane) return state;
  const incoming = state.parked;
  state.parked = { playbackRate: state.settings.playbackRate };
  for (const key of LANE_KEYS) {
    state.parked[key] = state[key];
    state[key] = incoming[key];
  }
  state.settings = { ...state.settings, playbackRate: incoming.playbackRate };
  state.lane = lane;
  return state;
}

/** The state as seen from a lane, for reading only. */
export function laneView(state, lane) {
  return state.lane === lane ? state : switchLane({ ...state }, lane);
}

/** The queues themselves, as opposed to playlists the user made. */
function isMainQueue(pl) {
  return pl.id === DEFAULT_PLAYLIST_ID || pl.id === REELS_PLAYLIST_ID;
}

/** May this item play in the current lane? Only a playlist the user made can hold both kinds. */
function fitsLane(state, pl, item) {
  return isMainQueue(pl) || laneForUrl(item.url) === state.lane;
}

/** First item from a position on that may play in this lane, or -1. */
export function findPlayable(state, from = 0, step = 1) {
  const pl = getActivePlaylist(state);
  for (let i = from; i >= 0 && i < pl.items.length; i += step) {
    if (fitsLane(state, pl, pl.items[i])) return i;
  }
  return -1;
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

function sanitizeRate(value) {
  const rate = Number(value);
  return Number.isFinite(rate) ? Math.round(Math.min(4, Math.max(0.5, rate)) * 100) / 100 : null;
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
  next.playbackRate = sanitizeRate(base.playbackRate) ?? next.playbackRate;

  if (CONTROLS_PLACEMENTS.includes(base.controlsPlacement)) {
    next.controlsPlacement = base.controlsPlacement;
  }

  if (!patch || typeof patch !== 'object') return next;
  for (const key of BOOLEAN_SETTINGS) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key];
  }
  if (patch.playbackRate !== undefined) {
    next.playbackRate = sanitizeRate(patch.playbackRate) ?? next.playbackRate;
  }
  if (CONTROLS_PLACEMENTS.includes(patch.controlsPlacement)) {
    next.controlsPlacement = patch.controlsPlacement;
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

function sanitizeIdList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id))
    .slice(0, MAX_ITEMS_PER_PLAYLIST);
}

function sanitizeDetour(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const item = createQueueItem({ ...raw, id: undefined });
  if (!item) return null;
  return { url: item.url, title: item.title, author: item.author, thumbnail: item.thumbnail };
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

function hydrateLane(raw, playlists, lane) {
  const activePlaylistId =
    lane === 'reels'
      ? REELS_PLAYLIST_ID
      : playlists.some((pl) => pl.id === raw.activePlaylistId && pl.id !== REELS_PLAYLIST_ID)
        ? raw.activePlaylistId
        : DEFAULT_PLAYLIST_ID;
  const { items } = playlists.find((pl) => pl.id === activePlaylistId);
  let currentIndex = Number.isInteger(raw.currentIndex) ? raw.currentIndex : -1;
  if (raw.currentItemId) {
    const foundIdx = items.findIndex((it) => it.id === raw.currentItemId);
    if (foundIdx !== -1) currentIndex = foundIdx;
  }
  currentIndex = Math.max(-1, Math.min(currentIndex, items.length - 1));

  return {
    activePlaylistId,
    currentIndex,
    currentItemId: items[currentIndex]?.id ?? null,
    repeatMode: ['off', 'all', 'one'].includes(raw.repeatMode) ? raw.repeatMode : 'off',
    shuffle: Boolean(raw.shuffle),
    shuffleSeed: Math.floor(toNonNegativeNumber(raw.shuffleSeed, 1, 0xffffffff)) || 1,
    shufflePlayed: sanitizeIdList(raw.shufflePlayed),
    forcedNext: sanitizeIdList(raw.forcedNext),
    playerTabId: Number.isInteger(raw.playerTabId) && raw.playerTabId >= 0 ? raw.playerTabId : null,
    autoplayIntent:
      raw.autoplayIntent && typeof raw.autoplayIntent.itemId === 'string'
        ? {
            itemId: raw.autoplayIntent.itemId.slice(0, 80),
            at: toNonNegativeNumber(raw.autoplayIntent.at, 0, 8.64e15),
          }
        : null,
    playback: {
      isPlaying: Boolean(raw.playback?.isPlaying),
      currentTime: toNonNegativeNumber(raw.playback?.currentTime, 0, 24 * 60 * 60),
      duration: toNonNegativeNumber(raw.playback?.duration, 0, 24 * 60 * 60),
      updatedAt: toNonNegativeNumber(raw.playback?.updatedAt, 0, 8.64e15),
      detour: sanitizeDetour(raw.playback?.detour),
    },
  };
}

/**
 * Queues saved before 1.3 hold reels between the videos. Move them to the Reels queue, and keep
 * the place in both: what was already played stays played.
 */
function moveReelsOut(playlists, videos, reels) {
  const main = playlists.find((pl) => pl.id === DEFAULT_PLAYLIST_ID);
  const target = playlists.find((pl) => pl.id === REELS_PLAYLIST_ID);
  const isReel = (it) => laneForUrl(it.url) === 'reels';
  if (!main.items.some(isReel)) return;

  const isActive = videos.activePlaylistId === main.id;
  const at = isActive ? videos.currentIndex : main.items.findIndex((it) => it.id === main.cursorId);
  const played = main.items.slice(0, at + 1);
  const lastVideo = played.filter((it) => !isReel(it)).at(-1)?.id ?? null;
  const lastReel = played.filter(isReel).at(-1);

  const known = new Set(target.items.map((it) => it.canonicalUrl));
  target.items.push(...main.items.filter((it) => isReel(it) && !known.has(it.canonicalUrl)));
  if (isActive && at >= 0 && isReel(main.items[at])) {
    // A reel was up: its tab and position are not the Videos queue's any more.
    Object.assign(videos, { playerTabId: null, autoplayIntent: null, playback: emptyPlayback() });
  }
  main.items = main.items.filter((it) => !isReel(it));
  main.cursorId = lastVideo;
  if (isActive) {
    videos.currentItemId = lastVideo;
    videos.currentIndex = main.items.findIndex((it) => it.id === lastVideo);
  }
  if (!reels.currentItemId && lastReel) {
    reels.currentIndex = target.items.findIndex((it) => it.canonicalUrl === lastReel.canonicalUrl);
    reels.currentItemId = target.items[reels.currentIndex].id;
  }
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
      // Where we left off in this playlist while another one is active
      cursorId: items.some((it) => it.id === rawPl.cursorId) ? rawPl.cursorId : null,
      items,
    });
  }

  // The two built-in queues always exist, in front.
  const builtIn = base.playlists.map((pl) => playlists.find((p) => p.id === pl.id) || pl);
  if (['Queue', 'Up Next'].includes(builtIn[0].name)) builtIn[0].name = 'Videos'; // its names before 1.3
  const own = playlists.filter((pl) => !builtIn.includes(pl)).slice(0, MAX_PLAYLISTS - builtIn.length);
  playlists.splice(0, playlists.length, ...builtIn, ...own);
  // Nothing but reels in the Reels queue, whatever a backup file says.
  const strays = builtIn[1].items.filter((it) => laneForUrl(it.url) !== 'reels');
  if (strays.length > 0) {
    builtIn[0].items.push(...strays);
    builtIn[1].items = builtIn[1].items.filter((it) => !strays.includes(it));
  }

  const lane = LANES.includes(raw.lane) ? raw.lane : 'videos';
  const rawParked = raw.parked && typeof raw.parked === 'object' ? raw.parked : {};
  const inHand = hydrateLane(raw, playlists, lane);
  const parked = hydrateLane(rawParked, playlists, LANES.find((l) => l !== lane));
  if (lane === 'videos') moveReelsOut(playlists, inHand, parked);
  else moveReelsOut(playlists, parked, inHand);

  const history = [];
  const rawHistory = Array.isArray(raw.history) ? raw.history.slice(0, MAX_HISTORY_ITEMS) : [];
  for (const entry of rawHistory) {
    const item = createQueueItem(entry);
    if (!item) continue;
    item.playedAt = toNonNegativeNumber(entry?.playedAt, item.playedAt || Date.now(), 8.64e15) || Date.now();
    history.push(item);
    if (history.length >= MAX_HISTORY_ITEMS) break;
  }

  return {
    version: STATE_VERSION,
    lane,
    shownLane: lane,
    ...inHand,
    parked: { ...parked, playbackRate: sanitizeRate(rawParked.playbackRate) ?? 1.0 },
    playlists,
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

/**
 * Is rawUrl showing the same media as this item? YouTube and reels compare by ID; everything
 * else by origin + path (query tokens and redirects may differ).
 */
export function urlMatchesItem(item, rawUrl) {
  if (!item || typeof rawUrl !== 'string' || !rawUrl) return false;
  const itemYt = extractYouTubeId(item.url);
  const urlYt = extractYouTubeId(rawUrl);
  if (itemYt || urlYt) return Boolean(itemYt && urlYt && itemYt === urlYt);
  if (extractReel(item.url) || extractReel(rawUrl)) {
    return canonicalizeUrl(item.url) === canonicalizeUrl(rawUrl);
  }
  try {
    const a = new URL(item.url);
    const b = new URL(rawUrl);
    return a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return canonicalizeUrl(rawUrl) === item.canonicalUrl;
  }
}

export function getRemainingCount(state) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) return 0;
  // Number of items still upcoming (excludes the currently playing item).
  if (state.shuffle) return getShuffleCandidates(state, pl).length;
  return pl.items.slice(state.currentIndex + 1).filter((it) => fitsLane(state, pl, it)).length;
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
  state.forcedNext = [entry.id, ...state.forcedNext.filter((id) => id !== entry.id)].slice(0, 50);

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

  startItem(state, targetIdx);
  return { item: pl.items[targetIdx], index: targetIdx };
}

/**
 * Point the queue at an item and mark it as playing. Every way of starting an item ends here.
 */
function startItem(state, index, { fromStart = false } = {}) {
  const pl = getActivePlaylist(state);
  const item = pl.items[index];
  if (fromStart) item.resumeTime = 0;
  state.currentIndex = index;
  state.currentItemId = item.id;
  state.playback = {
    isPlaying: true,
    currentTime: state.settings.resumePosition ? item.resumeTime || 0 : 0,
    duration: item.duration || 0,
    updatedAt: Date.now(),
    detour: null,
  };
  state.forcedNext = state.forcedNext.filter((id) => id !== item.id);
  if (state.shuffle && !state.shufflePlayed.includes(item.id)) {
    state.shufflePlayed = [...state.shufflePlayed, item.id].slice(-MAX_ITEMS_PER_PLAYLIST);
  }
  recordHistory(state, item);
  return item;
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

  return startItem(state, targetIdx);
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
      // Step back to the previous item, NOT onto the following one: that one has not played
      // yet, and treating it as "current" would make the queue skip it.
      state.currentIndex = idx - 1;
      state.currentItemId = idx > 0 ? pl.items[idx - 1].id : null;
      if (pl.items.length === 0) state.playback.isPlaying = false;
    } else if (idx < state.currentIndex) {
      state.currentIndex -= 1;
      syncCurrentPointers(state, state.currentItemId);
    }
  }

  return {
    removed,
    removedWasCurrent,
    // Where the item after the removed one now sits (null if it was last)
    followingIndex: idx < pl.items.length ? idx : null,
  };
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

// Small stable hash: gives shuffle a fixed random order per round, so what "Up Next" shows is
// always what actually plays, and nothing repeats until the round is over.
function shuffleRank(seed, id) {
  let h = (2166136261 ^ seed) >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507) >>> 0;
  return (h ^ (h >>> 13)) >>> 0;
}

function getShuffleCandidates(state, pl) {
  const played = new Set(state.shufflePlayed);
  if (state.currentItemId) played.add(state.currentItemId);
  return pl.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !played.has(item.id) && fitsLane(state, pl, item))
    .sort((a, b) => shuffleRank(state.shuffleSeed, a.item.id) - shuffleRank(state.shuffleSeed, b.item.id));
}

/**
 * The one place that decides what plays next. Never mutates state.
 *
 * pageUrl is what the asking tab is actually showing. If that is not the queue's current item
 * (the user wandered off to another video), the queue simply continues from where it was.
 *
 * Returns { index, wrapped?, repeatedOne?, newRound? } or { stop: true } or null.
 */
function pickNext(state, { auto = false, pageUrl = '' } = {}) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) return null;
  if (auto && state.sleepTimer?.mode === 'end_of_track') return { stop: true };

  const items = pl.items;
  const current = getCurrentItem(state);
  const onPage = (item) => Boolean(pageUrl) && urlMatchesItem(item, pageUrl);
  const skip = (item) => onPage(item) || !fitsLane(state, pl, item);
  const isDetour = Boolean(pageUrl) && Boolean(current) && !onPage(current);

  if (auto && state.repeatMode === 'one' && current && !isDetour) {
    return { index: state.currentIndex, repeatedOne: true };
  }

  if (state.shuffle && items.length > 1) {
    for (const id of state.forcedNext) {
      const index = items.findIndex((it) => it.id === id);
      if (index !== -1 && id !== state.currentItemId && !skip(items[index])) return { index };
    }
    const next = getShuffleCandidates(state, pl).find(({ item }) => !onPage(item));
    if (next) return { index: next.index };
    if (state.repeatMode !== 'all') return null;
    const again = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.id !== state.currentItemId && !skip(item))
      .sort(
        (a, b) =>
          shuffleRank(state.shuffleSeed + 1, a.item.id) - shuffleRank(state.shuffleSeed + 1, b.item.id),
      )[0];
    return again ? { index: again.index, wrapped: true, newRound: true } : null;
  }

  let base = state.currentIndex;
  if (!isMainQueue(pl) && isDetour) {
    // Named playlists keep their order, so watching one of their videos continues from there.
    const at = items.findIndex(onPage);
    if (at !== -1) base = at;
  }
  let index = base + 1;
  while (index < items.length && skip(items[index])) index += 1;
  if (index < items.length) return { index };
  if (state.repeatMode === 'all') {
    const first = items.findIndex((it) => !skip(it));
    const again = first === -1 ? findPlayable(state) : first; // the only one there is: play it again
    return again === -1 ? null : { index: again, wrapped: true };
  }
  return null;
}

/**
 * The user is watching rawUrl in the player tab without having started it from the queue
 * (tapped it in a feed, opened a link...). If it is queued, make it the current item.
 *
 * In Videos and Reels an item that is still waiting jumps to the front, so nothing before it gets
 * skipped and it does not play a second time later. Named playlists keep their order.
 */
export function alignToWatching(state, rawUrl) {
  const pl = getActivePlaylist(state);
  if (!pl || !rawUrl) return false;
  const index = pl.items.findIndex((it) => urlMatchesItem(it, rawUrl));
  if (index === -1) return false;
  if (index === state.currentIndex) {
    state.playback.detour = null;
    return false;
  }

  let target = index;
  if (isMainQueue(pl) && !state.shuffle) {
    if (index < state.currentIndex) return false; // re-watching something already played
    const [item] = pl.items.splice(index, 1);
    target = state.currentIndex + 1;
    pl.items.splice(target, 0, item);
  }
  const { isPlaying } = state.playback;
  startItem(state, target);
  state.playback.isPlaying = isPlaying;
  return true;
}

/**
 * Advance to the next item in the queue.
 * Respects repeatMode ('off' | 'all' | 'one'), shuffle, autoRemovePlayed, and end_of_track sleep timer.
 */
export function advanceNext(state, { auto = false, pageUrl = '' } = {}) {
  const none = { item: null, stoppedBySleepTimer: false, wrapped: false };
  const pl = getActivePlaylist(state);
  const picked = pickNext(state, { auto, pageUrl });

  if (picked?.stop) {
    state.sleepTimer = { mode: 'off', endsAt: 0 };
    state.playback.isPlaying = false;
    return { ...none, stoppedBySleepTimer: true };
  }
  if (picked?.repeatedOne) {
    const item = startItem(state, picked.index, { fromStart: true });
    return { ...none, item, repeatedOne: true };
  }

  const finished = getCurrentItem(state);
  const nextItem = picked ? pl.items[picked.index] : null;

  // Only drop the finished item if it is really what just finished (not some other video).
  if (
    auto &&
    state.settings.autoRemovePlayed &&
    finished &&
    finished !== nextItem &&
    (!pageUrl || urlMatchesItem(finished, pageUrl))
  ) {
    pl.items.splice(state.currentIndex, 1);
    state.currentIndex -= 1;
    state.currentItemId = state.currentIndex >= 0 ? pl.items[state.currentIndex].id : null;
  }

  if (!nextItem) {
    state.playback.isPlaying = false;
    return none;
  }
  if (picked.newRound) {
    state.shuffleSeed += 1;
    state.shufflePlayed = [];
  }
  const item = startItem(state, pl.items.indexOf(nextItem), { fromStart: Boolean(picked.wrapped) });
  return { ...none, item, wrapped: Boolean(picked.wrapped) };
}

/**
 * Go to previous item in the queue.
 */
export function advancePrev(state) {
  const pl = getActivePlaylist(state);
  if (!pl || pl.items.length === 0) return null;
  if (state.shuffle && state.shufflePlayed.length > 1) {
    const played = state.shufflePlayed.filter((id) => id !== state.currentItemId);
    const index = pl.items.findIndex((it) => it.id === played[played.length - 1]);
    if (index !== -1) {
      state.shufflePlayed = played;
      return startItem(state, index, { fromStart: true });
    }
  }
  let prevIdx = findPlayable(state, state.currentIndex - 1, -1);
  if (prevIdx < 0 && state.repeatMode === 'all') prevIdx = findPlayable(state, pl.items.length - 1, -1);
  if (prevIdx < 0) prevIdx = findPlayable(state);
  return prevIdx < 0 ? null : startItem(state, prevIdx, { fromStart: true });
}

export function toggleShuffle(state) {
  state.shuffle = !state.shuffle;
  state.shuffleSeed = Math.floor(Math.random() * 0xffffff) + 1;
  state.shufflePlayed = state.shuffle && state.currentItemId ? [state.currentItemId] : [];
  return state.shuffle;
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
  state.forcedNext = [];
  state.shufflePlayed = [];
  state.playback = {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    updatedAt: Date.now(),
    detour: null,
  };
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
    cursorId: null,
    items: [],
  };
  state.playlists.push(pl);
  return pl;
}

/** Make a playlist active and return to where the user left off in it. */
function activatePlaylist(state, pl) {
  state.activePlaylistId = pl.id;
  const index = pl.items.findIndex((it) => it.id === pl.cursorId);
  state.currentIndex = index;
  state.currentItemId = index === -1 ? null : pl.cursorId;
  state.forcedNext = [];
  state.shufflePlayed = state.currentItemId ? [state.currentItemId] : [];
}

export function deletePlaylist(state, playlistId) {
  if (playlistId === DEFAULT_PLAYLIST_ID || playlistId === REELS_PLAYLIST_ID) return false;
  const idx = state.playlists.findIndex((p) => p.id === playlistId);
  if (idx === -1) return false;
  state.playlists.splice(idx, 1);
  if (state.activePlaylistId === playlistId) {
    activatePlaylist(state, state.playlists.find((p) => p.id === DEFAULT_PLAYLIST_ID));
  }
  return true;
}

export function switchPlaylist(state, playlistId) {
  const pl = state.playlists.find((p) => p.id === playlistId);
  if (!pl) return false;
  switchLane(state, playlistId === REELS_PLAYLIST_ID ? 'reels' : 'videos');
  if (state.activePlaylistId === playlistId) return true;
  getActivePlaylist(state).cursorId = state.currentItemId;
  activatePlaylist(state, pl);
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
 * What will play next after what this page is showing, without changing anything.
 */
export function peekNextItem(state, currentPageUrl = '') {
  const picked = pickNext(state, { auto: true, pageUrl: currentPageUrl });
  if (!picked || picked.stop) return null;
  return getActivePlaylist(state).items[picked.index];
}
