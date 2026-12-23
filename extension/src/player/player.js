import { classifyDirectMediaUrl, formatDuration, laneForUrl, parseHttpUrl } from '../shared/media-utils.js';
import {
  DEFAULT_PLAYLIST_ID,
  getActivePlaylist,
  getCurrentItem,
  laneView,
  peekNextItem,
} from '../shared/queue-store.js';
import {
  describeAdded,
  initLaneSwitch,
  renderLaneSwitch,
  videoPlaylists,
} from '../shared/lane-switch.js';

const RATES = [1.0, 1.5, 2.0, 2.25, 2.5, 3.0, 3.5, 4.0];
const FALLBACK_THUMB = '../../icons/icon-128.png';

let ownTabId = null;

let currentState = null;
let loadedDirectItemId = null;
let activeMediaEl = null; // the file playing in this page. Always from Videos, even while Reels is on show
let isSeeking = false;
let toastTimer = null;
let lastProgressPush = 0;

const el = {
  playlistSelect: document.getElementById('playlist-select'),
  directStage: document.getElementById('direct-stage'),
  nativeVideo: document.getElementById('native-video'),
  audioArtWrap: document.getElementById('audio-art-wrap'),
  audioArt: document.getElementById('audio-art'),
  nativeAudio: document.getElementById('native-audio'),
  autoplayBanner: document.getElementById('autoplay-banner'),
  btnStartDirect: document.getElementById('btn-start-direct'),

  webStage: document.getElementById('web-stage'),
  stageThumb: document.getElementById('stage-thumb'),
  stageTitle: document.getElementById('stage-title'),
  stageAuthor: document.getElementById('stage-author'),
  stageEyebrow: document.getElementById('stage-eyebrow'),
  btnJumpTab: document.getElementById('btn-jump-tab'),
  btnMediaTabTop: document.getElementById('btn-media-tab-top'),

  seekBar: document.getElementById('seek-bar'),
  timeCur: document.getElementById('time-cur'),
  timeDur: document.getElementById('time-dur'),
  btnShuffle: document.getElementById('btn-shuffle'),
  btnSeekBack: document.getElementById('btn-seek-back'),
  btnPrev: document.getElementById('btn-prev'),
  btnPlay: document.getElementById('btn-play'),
  btnNext: document.getElementById('btn-next'),
  btnSeekFwd: document.getElementById('btn-seek-fwd'),
  btnRepeat: document.getElementById('btn-repeat'),
  btnRate: document.getElementById('btn-rate'),
  sleepSelect: document.getElementById('sleep-select'),
  btnPip: document.getElementById('btn-pip'),

  addUrlForm: document.getElementById('add-url-form'),
  addUrlInput: document.getElementById('add-url-input'),
  btnAddNext: document.getElementById('btn-add-next'),
  queueTitle: document.getElementById('queue-title'),
  btnClearPlayed: document.getElementById('btn-clear-played'),
  btnClearAll: document.getElementById('btn-clear-all'),
  queueList: document.getElementById('queue-list'),
  queueEmpty: document.getElementById('queue-empty'),

  createPlaylistForm: document.getElementById('create-playlist-form'),
  newPlaylistName: document.getElementById('new-playlist-name'),
  playlistsList: document.getElementById('playlists-list'),
  historyList: document.getElementById('history-list'),
  historyEmpty: document.getElementById('history-empty'),
  btnClearHistory: document.getElementById('btn-clear-history'),

  setBgFix: document.getElementById('set-bg-fix'),
  setAutoAdvance: document.getElementById('set-auto-advance'),
  setHijackGuard: document.getElementById('set-hijack-guard'),
  setThumbBtns: document.getElementById('set-thumb-btns'),
  setUpNextCountdown: document.getElementById('set-upnext-countdown'),
  setFloatingPill: document.getElementById('set-floating-pill'),
  setPageControls: document.getElementById('set-page-controls'),
  setAutoRemove: document.getElementById('set-auto-remove'),
  setResumePos: document.getElementById('set-resume-pos'),
  setNativeDirect: document.getElementById('set-native-direct'),
  btnExportJson: document.getElementById('btn-export-json'),
  btnImportJson: document.getElementById('btn-import-json'),
  inputImportJson: document.getElementById('input-import-json'),

  toast: document.getElementById('toast'),
};

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 1800);
}

function sendMsg(payload) {
  return browser.runtime.sendMessage(payload);
}

async function openMediaTab() {
  try {
    const res = await sendMsg({ type: 'FOCUS_PLAYER_TAB' });
    if (!res?.ok) showToast('No playing media tab yet');
  } catch {
    showToast('Could not switch to media tab');
  }
}

function isSafeImageSrc(src) {
  if (typeof src !== 'string' || !src) return false;
  if (src.startsWith('../../icons/')) return true;
  return /^https:\/\//i.test(src);
}

/** The file playing here, if that is what the controls on show are about. */
function shownMediaEl() {
  return currentState?.lane === 'reels' ? null : activeMediaEl;
}

function setImgSafe(img, src) {
  img.referrerPolicy = 'no-referrer';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.src = isSafeImageSrc(src) ? src : FALLBACK_THUMB;
  img.onerror = () => {
    img.onerror = null;
    img.src = FALLBACK_THUMB;
  };
}

// ============================================================================
// Direct HTML5 Audio / Video Playback + Android Lock-Screen MediaSession
// ============================================================================
function updateNativeMediaSession(item) {
  if (!('mediaSession' in navigator) || !item) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.title || 'SpeedQueue Media',
      artist: item.author || item.domain || 'SpeedQueue',
      album: 'SpeedQueue',
      artwork: [
        { src: item.thumbnail || browser.runtime.getURL('icons/icon-128.png'), sizes: '128x128', type: 'image/png' },
      ],
    });
    navigator.mediaSession.setActionHandler('play', () => activeMediaEl?.play().catch(() => {}));
    navigator.mediaSession.setActionHandler('pause', () => activeMediaEl?.pause());
    navigator.mediaSession.setActionHandler('previoustrack', () => sendMsg({ type: 'PREV_TRACK', lane: 'videos' }));
    navigator.mediaSession.setActionHandler('nexttrack', () =>
      sendMsg({ type: 'NEXT_TRACK', auto: false, lane: 'videos' }),
    );
    navigator.mediaSession.setActionHandler('seekbackward', () => {
      if (activeMediaEl) activeMediaEl.currentTime = Math.max(0, activeMediaEl.currentTime - 15);
    });
    navigator.mediaSession.setActionHandler('seekforward', () => {
      if (activeMediaEl) activeMediaEl.currentTime = activeMediaEl.currentTime + 15;
    });
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (activeMediaEl && Number.isFinite(details.seekTime)) {
        activeMediaEl.currentTime = details.seekTime;
      }
    });
  } catch {
    // Some MediaSession actions may be unavailable on older engines
  }
}

function attachDirectListeners(mediaEl) {
  mediaEl.addEventListener('ended', () => {
    sendMsg({ type: 'NEXT_TRACK', auto: true, lane: 'videos' }).catch(() => {});
  });
  mediaEl.addEventListener('play', () => {
    el.autoplayBanner.classList.add('hidden');
    pushDirectProgress(true);
    syncControlsUI();
  });
  mediaEl.addEventListener('pause', () => {
    pushDirectProgress(true);
    syncControlsUI();
  });
  mediaEl.addEventListener('timeupdate', () => {
    syncControlsUI();
    pushDirectProgress(false);
  });
}

attachDirectListeners(el.nativeVideo);
attachDirectListeners(el.nativeAudio);

function pushDirectProgress(force = false) {
  if (!activeMediaEl) return;
  const now = Date.now();
  if (!force && now - lastProgressPush < 3000) return;
  lastProgressPush = now;
  sendMsg({
    type: 'REPORT_PROGRESS',
    lane: 'videos',
    progress: {
      currentTime: Number.isFinite(activeMediaEl.currentTime) ? activeMediaEl.currentTime : 0,
      duration: Number.isFinite(activeMediaEl.duration) ? activeMediaEl.duration : 0,
      isPlaying: !activeMediaEl.paused && !activeMediaEl.ended,
    },
  }).catch(() => {});
}

/** What is actually playing: usually the queue's current item, but not always. */
function getNowPlaying(state) {
  const current = getCurrentItem(state);
  const detour = state.playback.detour;
  if (!detour) return { item: current, inQueue: true };
  return {
    item: { ...detour, title: detour.title || 'Video', duration: state.playback.duration || 0 },
    inQueue: false,
  };
}

function getUpNextId(state) {
  const url = state.playback.detour?.url || getCurrentItem(state)?.url || '';
  return peekNextItem(state, url)?.id || null;
}

function loadDirectItemIfNeeded(shown) {
  const state = laneView(shown, 'videos');
  const current = getCurrentItem(state);
  const directType = current ? classifyDirectMediaUrl(current.url) : null;

  // Only the tab the queue plays in makes sound. Any other open copy of this page is a remote.
  if (!current || !directType || ownTabId === null || state.playerTabId !== ownTabId) {
    el.directStage.classList.add('hidden');
    el.btnPip.classList.add('hidden');
    if (activeMediaEl) {
      const old = activeMediaEl;
      activeMediaEl = null; // first, so its pause is not reported as the new item's
      old.pause();
      loadedDirectItemId = null;
    }
    return;
  }

  el.directStage.classList.toggle('hidden', shown.lane === 'reels');
  if (loadedDirectItemId === current.id && activeMediaEl) {
    activeMediaEl.playbackRate = state.settings.playbackRate || 1.0;
    return;
  }

  loadedDirectItemId = current.id;
  el.nativeVideo.pause();
  el.nativeAudio.pause();

  if (directType === 'audio') {
    el.nativeVideo.classList.add('hidden');
    el.audioArtWrap.classList.remove('hidden');
    setImgSafe(el.audioArt, current.thumbnail);
    el.btnPip.classList.add('hidden');
    activeMediaEl = el.nativeAudio;
  } else {
    el.audioArtWrap.classList.add('hidden');
    el.nativeVideo.classList.remove('hidden');
    el.btnPip.classList.toggle('hidden', !document.pictureInPictureEnabled);
    activeMediaEl = el.nativeVideo;
  }

  activeMediaEl.src = current.url;
  activeMediaEl.playbackRate = state.settings.playbackRate || 1.0;
  if (state.settings.resumePosition && current.resumeTime > 5) {
    activeMediaEl.addEventListener(
      'loadedmetadata',
      () => {
        if (activeMediaEl.duration > current.resumeTime + 10) {
          activeMediaEl.currentTime = current.resumeTime;
        }
      },
      { once: true },
    );
  }
  updateNativeMediaSession(current);
  document.title = `${current.title} — SpeedQueue`;

  const p = activeMediaEl.play();
  if (p && typeof p.catch === 'function') {
    p.catch(() => el.autoplayBanner.classList.remove('hidden'));
  }
}

// ============================================================================
// UI Rendering
// ============================================================================
function syncControlsUI() {
  if (!currentState) return;
  const current = getCurrentItem(currentState);
  const mediaEl = shownMediaEl();
  const curTime = mediaEl
    ? mediaEl.currentTime || 0
    : currentState.playback.currentTime || 0;
  const dur = mediaEl
    ? Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0
    : currentState.playback.duration || (currentState.playback.detour ? 0 : current?.duration) || 0;
  const isPlaying = mediaEl
    ? !mediaEl.paused && !mediaEl.ended
    : Boolean(currentState.playback.isPlaying);

  if (!isSeeking) {
    el.seekBar.max = String(dur > 0 ? Math.floor(dur) : 100);
    el.seekBar.value = String(dur > 0 ? Math.floor(curTime) : 0);
    el.seekBar.disabled = dur <= 0;
  }
  el.timeCur.textContent = formatDuration(curTime) || '0:00';
  el.timeDur.textContent = dur > 0 ? formatDuration(dur) : '--:--';
  el.btnPlay.textContent = isPlaying ? '⏸' : '▶';
  el.btnPlay.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');
}

function switchNavTab(name) {
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    const active = btn.dataset.tab === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${name}`);
  });
}

function renderPlaylistsTab(state) {
  if (!el.playlistsList) return;
  el.playlistsList.textContent = '';
  const { activePlaylistId } = laneView(state, 'videos');
  for (const pl of videoPlaylists(state)) {
    const li = document.createElement('li');
    li.className = 'playlist-row';
    if (pl.id === activePlaylistId) li.classList.add('active');

    const info = document.createElement('div');
    info.className = 'meta';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = pl.name;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = `${pl.items.length} item${pl.items.length === 1 ? '' : 's'}${
      pl.id === activePlaylistId ? ' • Active' : ''
    }`;
    info.append(title, sub);

    li.addEventListener('click', async () => {
      const res = await sendMsg({ type: 'SWITCH_PLAYLIST', playlistId: pl.id }).catch(() => null);
      if (res?.state) {
        render(res.state);
        switchNavTab('queue');
        showToast(`Switched to ${pl.name}`);
      } else {
        showToast('Could not switch playlist');
      }
    });

    li.appendChild(info);

    if (pl.id !== DEFAULT_PLAYLIST_ID) {
      const del = document.createElement('button');
      del.className = 'mini-btn danger';
      del.title = 'Delete Playlist';
      del.textContent = '✕';
      del.setAttribute('aria-label', `Delete playlist ${pl.name}`);
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!window.confirm(`Delete playlist "${pl.name}" and all its items?`)) return;
        const res = await sendMsg({ type: 'DELETE_PLAYLIST', playlistId: pl.id }).catch(() => null);
        if (res?.state) {
          render(res.state);
          showToast('Playlist deleted');
        } else {
          showToast('Could not delete playlist');
        }
      });
      li.appendChild(del);
    }

    el.playlistsList.appendChild(li);
  }
}

function renderHistoryTab(state) {
  if (!el.historyList) return;
  el.historyList.textContent = '';
  const history = Array.isArray(state.history) ? state.history : [];
  el.historyEmpty.classList.toggle('hidden', history.length > 0);

  for (const item of history) {
    const li = document.createElement('li');
    li.className = 'queue-item';

    const main = document.createElement('div');
    main.className = 'queue-main';
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.alt = '';
    setImgSafe(thumb, item.thumbnail);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = item.title;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = item.author || item.domain;
    meta.append(title, sub);
    main.append(thumb, meta);

    main.addEventListener('click', async () => {
      const res = await sendMsg({ type: 'PLAY_NOW', item }).catch(() => null);
      if (res?.state) {
        render(res.state);
        switchNavTab('queue');
      } else {
        showToast('Could not play item');
      }
    });

    const actions = document.createElement('div');
    actions.className = 'actions';
    const nextBtn = document.createElement('button');
    nextBtn.className = 'mini-btn';
    nextBtn.title = 'Play Next';
    nextBtn.textContent = '⏭';
    nextBtn.setAttribute('aria-label', `Play ${item.title} next`);
    nextBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await sendMsg({ type: 'PLAY_NEXT', item }).catch(() => null);
      if (res?.state) {
        render(res.state);
        showToast(describeAdded(res, true));
      } else {
        showToast('Could not queue item');
      }
    });
    const addBtn = document.createElement('button');
    addBtn.className = 'mini-btn';
    addBtn.title = 'Add to Queue';
    addBtn.textContent = '+';
    addBtn.setAttribute('aria-label', `Add ${item.title} to queue`);
    addBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await sendMsg({ type: 'ADD_TO_QUEUE', item }).catch(() => null);
      if (res?.state) {
        render(res.state);
        showToast(describeAdded(res));
      } else {
        showToast('Could not add item');
      }
    });
    actions.append(nextBtn, addBtn);
    li.append(main, actions);
    el.historyList.appendChild(li);
  }
}

function renderSettings(state) {
  if (!el.setBgFix) return;
  const s = state.settings || {};
  el.setBgFix.checked = Boolean(s.backgroundPlayFix);
  el.setAutoAdvance.checked = Boolean(s.autoAdvance);
  el.setHijackGuard.checked = Boolean(s.hijackGuard);
  el.setThumbBtns.checked = Boolean(s.showThumbnailButtons);
  el.setUpNextCountdown.checked = Boolean(s.upNextCountdown);
  el.setFloatingPill.checked = Boolean(s.showFloatingPill);
  el.setPageControls.checked = s.controlsPlacement !== 'floating';
  el.setPageControls.disabled = !s.showFloatingPill;
  el.setAutoRemove.checked = Boolean(s.autoRemovePlayed);
  el.setResumePos.checked = Boolean(s.resumePosition);
  el.setNativeDirect.checked = Boolean(s.preferNativePlayerForDirectMedia);
}

function renderSecondaryPanels(state) {
  renderPlaylistsTab(state);
  renderHistoryTab(state);
  renderSettings(state);
}

function render(state) {
  currentState = state;
  loadDirectItemIfNeeded(state);

  // Playlists dropdown
  renderLaneSwitch(state);
  el.playlistSelect.textContent = '';
  for (const pl of videoPlaylists(state)) {
    const opt = document.createElement('option');
    opt.value = pl.id;
    opt.textContent = `${pl.name} (${pl.items.length})`;
    opt.selected = pl.id === state.activePlaylistId;
    el.playlistSelect.appendChild(opt);
  }

  // Stage info + Media Tab jump targets (only when a real media tab is bound)
  const { item: current, inQueue } = getNowPlaying(state);
  const upNextId = getUpNextId(state);
  const pl = getActivePlaylist(state);
  const showMediaTabButton = Boolean(state.playerTabId) && !shownMediaEl();

  if (el.btnMediaTabTop) {
    el.btnMediaTabTop.classList.toggle('hidden', !showMediaTabButton);
    el.btnMediaTabTop.textContent = state.playback.isPlaying ? '▶ Media Tab' : 'Media Tab ↗';
    el.btnMediaTabTop.setAttribute('aria-label', 'Switch to the tab playing your media');
  }

  el.stageEyebrow.textContent = inQueue ? 'NOW PLAYING' : 'NOW PLAYING (NOT IN QUEUE)';
  if (current) {
    setImgSafe(el.stageThumb, current.thumbnail);
    el.stageTitle.textContent = current.title;
    el.stageAuthor.textContent = current.author || current.domain || '';
    el.btnJumpTab.classList.toggle('hidden', !showMediaTabButton);
  } else {
    setImgSafe(el.stageThumb, '');
    el.stageTitle.textContent = 'Nothing Playing';
    el.stageAuthor.textContent =
      state.lane === 'reels'
        ? 'Saved reels play one after the other'
        : 'Add any video, audio, or podcast URL below';
    el.btnJumpTab.classList.add('hidden');
  }

  // Transport buttons
  el.btnShuffle.classList.toggle('active', Boolean(state.shuffle));
  el.btnRepeat.classList.toggle('active', state.repeatMode !== 'off');
  el.btnRepeat.textContent = state.repeatMode === 'one' ? '🔂' : '🔁';
  el.btnRate.textContent = `Speed: ${Number(state.settings.playbackRate || 1).toFixed(2).replace(/\.00$/, '.0')}×`;

  if (state.sleepTimer.mode === 'end_of_track') el.sleepSelect.value = 'end_of_track';
  else if (state.sleepTimer.mode === 'off') el.sleepSelect.value = 'off';

  syncControlsUI();

  // Queue list
  el.queueTitle.textContent = `${pl.name} (${pl.items.length})`;
  el.queueList.textContent = '';
  el.queueEmpty.classList.toggle('hidden', pl.items.length > 0);

  pl.items.forEach((item, index) => {
    const li = document.createElement('li');
    li.className = 'queue-item';
    if (index === state.currentIndex) li.classList.add('current');
    else if (state.currentIndex > 0 && index < state.currentIndex) li.classList.add('played');

    const main = document.createElement('div');
    main.className = 'queue-main';
    main.addEventListener('click', async () => {
      // A reel is for watching: go there. A video or podcast may just as well play behind this page.
      const isReel = laneForUrl(item.url) === 'reels';
      const res = await sendMsg({ type: 'SELECT_ITEM', id: item.id, focusTab: isReel }).catch(() => null);
      if (res?.state) {
        render(res.state);
        if (!isReel && !classifyDirectMediaUrl(item.url)) showToast('Playing in Media Tab');
      } else {
        showToast('Could not play item');
      }
    });

    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.alt = '';
    setImgSafe(thumb, item.thumbnail);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = (index === state.currentIndex ? '▶ ' : '') + item.title;
    const sub = document.createElement('div');
    sub.className = 'sub';
    const dur = item.duration ? ` • ${formatDuration(item.duration)}` : '';
    const upNext = item.id === upNextId ? 'Up next • ' : '';
    sub.textContent = `${upNext}${item.author || item.domain}${dur}`;
    meta.append(title, sub);
    main.append(thumb, meta);

    const actions = document.createElement('div');
    actions.className = 'actions';

    if (index > 0) {
      const up = document.createElement('button');
      up.className = 'mini-btn';
      up.textContent = '▲';
      up.title = 'Move Up';
      up.setAttribute('aria-label', `Move ${item.title} up`);
      up.addEventListener('click', async (e) => {
        e.stopPropagation();
        const res = await sendMsg({ type: 'MOVE_ITEM', fromIndex: index, toIndex: index - 1 });
        if (res?.state) render(res.state);
      });
      actions.appendChild(up);
    }

    if (index < pl.items.length - 1) {
      const down = document.createElement('button');
      down.className = 'mini-btn';
      down.textContent = '▼';
      down.title = 'Move Down';
      down.setAttribute('aria-label', `Move ${item.title} down`);
      down.addEventListener('click', async (e) => {
        e.stopPropagation();
        const res = await sendMsg({ type: 'MOVE_ITEM', fromIndex: index, toIndex: index + 1 });
        if (res?.state) render(res.state);
      });
      actions.appendChild(down);
    }

    const del = document.createElement('button');
    del.className = 'mini-btn danger';
    del.textContent = '✕';
    del.title = 'Remove';
    del.setAttribute('aria-label', `Remove ${item.title} from queue`);
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await sendMsg({ type: 'REMOVE_ITEM', id: item.id });
      if (res?.state) render(res.state);
    });
    actions.appendChild(del);

    li.append(main, actions);
    el.queueList.appendChild(li);
  });

  renderSecondaryPanels(state);
}

// ============================================================================
// Event Bindings
// ============================================================================
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchNavTab(btn.dataset.tab));
});

initLaneSwitch(sendMsg, render, () => showToast('Could not do that'));

el.playlistSelect.addEventListener('change', async () => {
  const res = await sendMsg({ type: 'SWITCH_PLAYLIST', playlistId: el.playlistSelect.value });
  if (res?.state) render(res.state);
});

if (el.createPlaylistForm) {
  el.createPlaylistForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = el.newPlaylistName.value.trim();
    if (!name) return;
    const res = await sendMsg({ type: 'CREATE_PLAYLIST', name }).catch(() => null);
    if (res?.ok && res.state) {
      el.newPlaylistName.value = '';
      render(res.state);
      showToast(`Created "${name}"`);
    } else {
      showToast('Could not create playlist');
    }
  });
}

const settingBindings = [
  [el.setBgFix, 'backgroundPlayFix'],
  [el.setAutoAdvance, 'autoAdvance'],
  [el.setHijackGuard, 'hijackGuard'],
  [el.setThumbBtns, 'showThumbnailButtons'],
  [el.setUpNextCountdown, 'upNextCountdown'],
  [el.setFloatingPill, 'showFloatingPill'],
  [el.setPageControls, 'controlsPlacement', 'page', 'floating'],
  [el.setAutoRemove, 'autoRemovePlayed'],
  [el.setResumePos, 'resumePosition'],
  [el.setNativeDirect, 'preferNativePlayerForDirectMedia'],
];
for (const [checkbox, key, onValue = true, offValue = false] of settingBindings) {
  if (!checkbox) continue;
  checkbox.addEventListener('change', async () => {
    const res = await sendMsg({
      type: 'UPDATE_SETTINGS',
      patch: { [key]: checkbox.checked ? onValue : offValue },
    }).catch(() => null);
    if (res?.state) {
      render(res.state);
    } else {
      showToast('Could not update setting');
    }
  });
}

if (el.btnClearHistory) {
  el.btnClearHistory.addEventListener('click', async () => {
    if (!window.confirm('Clear playback history?')) return;
    const res = await sendMsg({ type: 'CLEAR_HISTORY' }).catch(() => null);
    if (res?.state) {
      render(res.state);
      showToast('History cleared');
    } else {
      showToast('Could not clear history');
    }
  });
}

if (el.btnExportJson) {
  el.btnExportJson.addEventListener('click', () => {
    if (!currentState) return;
    const blob = new Blob([JSON.stringify(currentState, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `speedqueue-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Backup exported');
  });
}

if (el.btnImportJson) {
  el.btnImportJson.addEventListener('click', () => {
    el.inputImportJson.click();
  });
}

if (el.inputImportJson) {
  el.inputImportJson.addEventListener('change', async () => {
    const file = el.inputImportJson.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      showToast('Backup file too large (max 2 MB)');
      el.inputImportJson.value = '';
      return;
    }
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const res = await sendMsg({ type: 'IMPORT_STATE', data }).catch(() => null);
      if (res?.ok && res.state) {
        render(res.state);
        showToast('Backup restored!');
      } else {
        showToast('Invalid backup file');
      }
    } catch {
      showToast('Failed to read JSON file');
    }
    el.inputImportJson.value = '';
  });
}

el.btnStartDirect.addEventListener('click', () => {
  activeMediaEl?.play().catch(() => {});
  el.autoplayBanner.classList.add('hidden');
});

el.btnJumpTab.addEventListener('click', () => openMediaTab());
if (el.btnMediaTabTop) el.btnMediaTabTop.addEventListener('click', () => openMediaTab());

el.btnPlay.addEventListener('click', async () => {
  const mediaEl = shownMediaEl();
  if (mediaEl && !mediaEl.paused) {
    mediaEl.pause();
    return;
  }
  // Start it right here, where the tap counts as permission. The message also pauses the reels.
  if (mediaEl) mediaEl.play().catch(() => {});
  const res = await sendMsg({ type: 'PLAYER_CONTROL', action: mediaEl ? 'play' : 'toggle' });
  if (res?.state) render(res.state);
});

el.btnPrev.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'PREV_TRACK' });
  if (res?.state) render(res.state);
});

el.btnNext.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'NEXT_TRACK', auto: false });
  if (res?.state) render(res.state);
});

el.btnSeekBack.addEventListener('click', async () => {
  const mediaEl = shownMediaEl();
  if (mediaEl) {
    mediaEl.currentTime = Math.max(0, mediaEl.currentTime - 15);
    return;
  }
  await sendMsg({ type: 'PLAYER_CONTROL', action: 'seekBy', value: -15 });
});

el.btnSeekFwd.addEventListener('click', async () => {
  const mediaEl = shownMediaEl();
  if (mediaEl) {
    mediaEl.currentTime += 15;
    return;
  }
  await sendMsg({ type: 'PLAYER_CONTROL', action: 'seekBy', value: 15 });
});

el.seekBar.addEventListener('input', () => {
  isSeeking = true;
  el.timeCur.textContent = formatDuration(Number(el.seekBar.value)) || '0:00';
});

el.seekBar.addEventListener('change', async () => {
  const val = Number(el.seekBar.value);
  isSeeking = false;
  const mediaEl = shownMediaEl();
  if (mediaEl) {
    mediaEl.currentTime = val;
    return;
  }
  await sendMsg({ type: 'PLAYER_CONTROL', action: 'seekTo', value: val });
});

el.btnShuffle.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'TOGGLE_SHUFFLE' });
  if (res?.state) {
    render(res.state);
    showToast(res.shuffle ? 'Shuffle On' : 'Shuffle Off');
  }
});

el.btnRepeat.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'CYCLE_REPEAT' });
  if (res?.state) {
    render(res.state);
    showToast(`Repeat: ${res.repeatMode}`);
  }
});

el.btnRate.addEventListener('click', async () => {
  const cur = Number(currentState?.settings?.playbackRate || 1.0);
  const idx = RATES.findIndex((r) => Math.abs(r - cur) < 0.05);
  const next = RATES[(idx + 1) % RATES.length];
  const mediaEl = shownMediaEl();
  if (mediaEl) mediaEl.playbackRate = next;
  const res = await sendMsg({ type: 'UPDATE_SETTINGS', patch: { playbackRate: next } });
  if (res?.state) {
    render(res.state);
    showToast(`Speed: ${next}×`);
  }
});

el.sleepSelect.addEventListener('change', async () => {
  const val = el.sleepSelect.value;
  let payload;
  if (val === 'off') payload = { type: 'SET_SLEEP_TIMER', mode: 'off' };
  else if (val === 'end_of_track') payload = { type: 'SET_SLEEP_TIMER', mode: 'end_of_track' };
  else payload = { type: 'SET_SLEEP_TIMER', mode: 'duration', minutes: Number(val) };
  const res = await sendMsg(payload);
  if (res?.state) {
    render(res.state);
    showToast(val === 'off' ? 'Sleep timer off' : 'Sleep timer active');
  }
});

el.btnPip.addEventListener('click', async () => {
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    } else if (el.nativeVideo && !el.nativeVideo.classList.contains('hidden')) {
      await el.nativeVideo.requestPictureInPicture();
    }
  } catch {
    showToast('Picture-in-Picture not available');
  }
});

async function handleAddUrl(mode) {
  const parsed = parseHttpUrl(el.addUrlInput.value);
  if (!parsed) {
    showToast('Enter a valid http(s) URL');
    return;
  }
  const res = await sendMsg({
    type: mode === 'next' ? 'PLAY_NEXT' : 'ADD_TO_QUEUE',
    item: { url: parsed },
  }).catch(() => null);
  if (res?.ok && res.state) {
    el.addUrlInput.value = '';
    render(res.state);
    showToast(describeAdded(res, mode === 'next'));
  } else {
    showToast('Could not add URL to queue');
  }
}

el.addUrlForm.addEventListener('submit', (e) => {
  e.preventDefault();
  handleAddUrl('queue');
});

el.btnAddNext.addEventListener('click', () => handleAddUrl('next'));

el.btnClearPlayed.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'CLEAR_PLAYED' }).catch(() => null);
  if (res?.state) {
    render(res.state);
    showToast(res.count > 0 ? `Cleared ${res.count} played` : 'No played items');
  } else {
    showToast('Could not clear played items');
  }
});

el.btnClearAll.addEventListener('click', async () => {
  const isReels = currentState?.lane === 'reels';
  if (!window.confirm(isReels ? 'Clear all saved reels?' : 'Clear the entire queue? Playlists will be kept.')) return;
  const res = await sendMsg({ type: 'CLEAR_QUEUE' }).catch(() => null);
  if (res?.state) {
    render(res.state);
    showToast(isReels ? 'Reels cleared' : 'Queue cleared');
  } else {
    showToast('Could not clear queue');
  }
});

// Handle remote commands from background when this tab IS the player tab for direct media
browser.runtime.onMessage.addListener((message) => {
  if (message?.type === 'NEXTQUEUE_PING') {
    return Promise.resolve({
      ok: true,
      playing: Boolean(activeMediaEl && !activeMediaEl.paused && !activeMediaEl.ended),
    });
  }
  if (message?.type === 'NEXTQUEUE_PLAYER_ACTIVATE') {
    // A different item arrives with the state update that follows and starts by itself.
    if (activeMediaEl && message.autoplay && message.item?.id === loadedDirectItemId) {
      if (message.restart || activeMediaEl.ended) activeMediaEl.currentTime = 0;
      activeMediaEl.play().catch(() => el.autoplayBanner.classList.remove('hidden'));
    }
    return Promise.resolve({ ok: true });
  }
  if (message?.type === 'NEXTQUEUE_STATE_UPDATED' && message.state) {
    render(message.state);
  }
  // (Progress of the queue that is not on show is of no interest here.)
  if (
    message?.type === 'NEXTQUEUE_PROGRESS_UPDATED' &&
    message.lane === currentState?.lane &&
    message.playback
  ) {
    currentState.playback = { ...currentState.playback, ...message.playback };
    const cur = getCurrentItem(currentState);
    if (cur && message.currentItemId === currentState.currentItemId) {
      if (Number.isFinite(message.duration)) cur.duration = message.duration;
      if (Number.isFinite(message.resumeTime)) cur.resumeTime = message.resumeTime;
    }
    syncControlsUI();
  }
  if (message?.type === 'NEXTQUEUE_CONTROL' && activeMediaEl) {
    switch (message.action) {
      case 'play':
        activeMediaEl.play().catch(() => {});
        break;
      case 'pause':
        activeMediaEl.pause();
        break;
      case 'toggle':
        if (activeMediaEl.paused) activeMediaEl.play().catch(() => {});
        else activeMediaEl.pause();
        break;
      case 'restart':
        activeMediaEl.currentTime = 0;
        activeMediaEl.play().catch(() => {});
        break;
      case 'seekTo':
        if (Number.isFinite(message.value)) activeMediaEl.currentTime = message.value;
        break;
      case 'seekBy':
        if (Number.isFinite(message.value)) {
          activeMediaEl.currentTime = Math.max(0, activeMediaEl.currentTime + message.value);
        }
        break;
      case 'setRate':
        if (Number.isFinite(message.value)) activeMediaEl.playbackRate = message.value;
        break;
      default:
        break;
    }
  }
  return undefined;
});

// Boot
async function boot() {
  ownTabId = (await browser.tabs.getCurrent().catch(() => null))?.id ?? null;
  const res = await sendMsg({ type: 'GET_STATE' }).catch(() => null);
  if (res?.ok && res.state) render(res.state);
}

boot();
