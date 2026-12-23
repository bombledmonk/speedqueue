import {
  extractReel,
  formatDuration,
  isKnownMediaUrl,
  laneForUrl,
  parseHttpUrl,
} from '../shared/media-utils.js';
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
const FALLBACK_THUMB = '../../icons/icon-96.png';

let currentState = null;
let activeTabMedia = null;
let activeTabId = null;
let isSeeking = false;
let toastTimer = null;

// DOM refs
const el = {
  playlistSelect: document.getElementById('playlist-select'),
  btnAddUrlToggle: document.getElementById('btn-add-url-toggle'),
  btnOpenFull: document.getElementById('btn-open-full'),
  permBanner: document.getElementById('perm-banner'),
  btnGrantPerms: document.getElementById('btn-grant-perms'),
  urlForm: document.getElementById('url-form'),
  urlInput: document.getElementById('url-input'),
  btnUrlNext: document.getElementById('btn-url-next'),

  currentPageCard: document.getElementById('current-page-card'),
  pageThumb: document.getElementById('page-thumb'),
  pageTitle: document.getElementById('page-title'),
  pageDomain: document.getElementById('page-domain'),
  btnPagePlayNext: document.getElementById('btn-page-play-next'),
  btnPageAddQueue: document.getElementById('btn-page-add-queue'),
  btnPagePlayNow: document.getElementById('btn-page-play-now'),

  npEmpty: document.getElementById('np-empty'),
  npActive: document.getElementById('np-active'),
  npThumb: document.getElementById('np-thumb'),
  npTitle: document.getElementById('np-title'),
  npAuthor: document.getElementById('np-author'),
  npEyebrow: document.getElementById('np-eyebrow'),
  btnFocusTab: document.getElementById('btn-focus-tab'),
  npSeek: document.getElementById('np-seek'),
  npTimeCur: document.getElementById('np-time-cur'),
  npTimeDur: document.getElementById('np-time-dur'),
  btnShuffle: document.getElementById('btn-shuffle'),
  btnPrev: document.getElementById('btn-prev'),
  btnPlayPause: document.getElementById('btn-play-pause'),
  btnNext: document.getElementById('btn-next'),
  btnRepeat: document.getElementById('btn-repeat'),
  btnRate: document.getElementById('btn-rate'),
  sleepSelect: document.getElementById('sleep-select'),
  sleepCountdown: document.getElementById('sleep-countdown'),

  queueHeading: document.getElementById('queue-heading'),
  queueList: document.getElementById('queue-list'),
  queueEmpty: document.getElementById('queue-empty'),
  btnClearPlayed: document.getElementById('btn-clear-played'),
  btnClearQueue: document.getElementById('btn-clear-queue'),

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

function isSafeImageSrc(src) {
  if (typeof src !== 'string' || !src) return false;
  if (src.startsWith('../../icons/')) return true;
  return /^https:\/\//i.test(src);
}

function setImgSafe(imgEl, src) {
  imgEl.referrerPolicy = 'no-referrer';
  imgEl.loading = 'lazy';
  imgEl.decoding = 'async';
  imgEl.src = isSafeImageSrc(src) ? src : FALLBACK_THUMB;
  imgEl.onerror = () => {
    imgEl.onerror = null;
    imgEl.src = FALLBACK_THUMB;
  };
}

// ============================================================================
// Renderers (DOM API only — zero innerHTML interpolation)
// ============================================================================
function renderPlaylistPicker(state) {
  renderLaneSwitch(state);
  el.playlistSelect.textContent = '';
  for (const pl of videoPlaylists(state)) {
    const opt = document.createElement('option');
    opt.value = pl.id;
    opt.textContent = `${pl.name} (${pl.items.length})`;
    opt.selected = pl.id === state.activePlaylistId;
    el.playlistSelect.appendChild(opt);
  }
}

function renderActiveTabCard() {
  if (!activeTabMedia || !activeTabMedia.url) {
    el.currentPageCard.classList.add('hidden');
    return;
  }
  el.currentPageCard.classList.remove('hidden');
  setImgSafe(el.pageThumb, activeTabMedia.thumbnail);
  el.pageTitle.textContent = activeTabMedia.title || activeTabMedia.url;
  const dur = activeTabMedia.duration ? ` • ${formatDuration(activeTabMedia.duration)}` : '';
  let hostname = '';
  try {
    hostname = new URL(activeTabMedia.url).hostname;
  } catch {
    hostname = activeTabMedia.url;
  }
  el.pageDomain.textContent = `${activeTabMedia.author || hostname}${dur}`;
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

function renderNowPlaying(state) {
  const { item: current, inQueue } = getNowPlaying(state);
  if (!current) {
    el.npEmpty.classList.remove('hidden');
    el.npActive.classList.add('hidden');
    return;
  }
  el.npEmpty.classList.add('hidden');
  el.npActive.classList.remove('hidden');

  setImgSafe(el.npThumb, current.thumbnail);
  el.npTitle.textContent = current.title;
  el.npAuthor.textContent = current.author || current.domain || '';
  el.npEyebrow.textContent = inQueue ? 'NOW PLAYING' : 'NOW PLAYING (NOT IN QUEUE)';

  const duration = Math.max(state.playback.duration || current.duration || 0, 0);
  const currentTime = Math.min(state.playback.currentTime || 0, duration || state.playback.currentTime || 0);

  if (!isSeeking) {
    el.npSeek.max = String(duration > 0 ? Math.floor(duration) : 100);
    el.npSeek.value = String(duration > 0 ? Math.floor(currentTime) : 0);
    el.npSeek.disabled = duration <= 0;
  }
  el.npTimeCur.textContent = formatDuration(currentTime) || '0:00';
  el.npTimeDur.textContent = duration > 0 ? formatDuration(duration) : '--:--';

  el.btnPlayPause.textContent = state.playback.isPlaying ? '⏸' : '▶';
  el.btnPlayPause.setAttribute('aria-label', state.playback.isPlaying ? 'Pause' : 'Play');
  el.btnShuffle.classList.toggle('active', Boolean(state.shuffle));
  el.btnRepeat.classList.toggle('active', state.repeatMode !== 'off');
  el.btnRepeat.textContent = state.repeatMode === 'one' ? '🔂' : '🔁';
  el.btnRate.textContent = `${Number(state.settings.playbackRate || 1).toFixed(2).replace(/\.00$/, '.0')}×`;
  el.btnRate.setAttribute('aria-label', `Playback speed ${el.btnRate.textContent}`);

  if (state.sleepTimer.mode === 'end_of_track') {
    el.sleepSelect.value = 'end_of_track';
    el.sleepCountdown.textContent = 'Stops after track';
    el.sleepCountdown.classList.remove('hidden');
  } else if (state.sleepTimer.mode === 'duration' && state.sleepTimer.endsAt > Date.now()) {
    const minsLeft = Math.max(1, Math.ceil((state.sleepTimer.endsAt - Date.now()) / 60000));
    el.sleepCountdown.textContent = `${minsLeft}m left`;
    el.sleepCountdown.classList.remove('hidden');
  } else {
    el.sleepSelect.value = 'off';
    el.sleepCountdown.classList.add('hidden');
  }
}

function renderQueueList(state) {
  const pl = getActivePlaylist(state);
  const upNextId = getUpNextId(state);
  el.queueHeading.textContent = `${pl.name} (${pl.items.length})`;
  el.queueList.textContent = '';

  if (pl.items.length === 0) {
    el.queueEmpty.classList.remove('hidden');
    return;
  }
  el.queueEmpty.classList.add('hidden');

  pl.items.forEach((item, index) => {
    const li = document.createElement('li');
    li.className = 'queue-item';
    if (index === state.currentIndex) li.classList.add('current');
    else if (state.currentIndex > 0 && index < state.currentIndex) li.classList.add('played');

    const main = document.createElement('div');
    main.className = 'queue-main';
    main.addEventListener('click', async () => {
      const isReel = laneForUrl(item.url) === 'reels'; // for watching, so go there
      const res = await sendMsg({ type: 'SELECT_ITEM', id: item.id, focusTab: isReel });
      if (res?.state) renderAll(res.state);
      if (res?.ok && isReel) window.close();
    });

    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.alt = '';
    setImgSafe(thumb, item.thumbnail);

    const meta = document.createElement('div');
    meta.className = 'meta-col';

    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = (index === state.currentIndex ? '▶ ' : '') + item.title;

    const sub = document.createElement('div');
    sub.className = 'item-sub';
    const dur = item.duration ? ` • ${formatDuration(item.duration)}` : '';
    const resStr = item.resumeTime > 5 ? ` • Resume ${formatDuration(item.resumeTime)}` : '';
    const upNext = item.id === upNextId ? 'Up next • ' : '';
    sub.textContent = `${upNext}${item.author || item.domain}${dur}${resStr}`;

    meta.append(title, sub);
    main.append(thumb, meta);

    const actions = document.createElement('div');
    actions.className = 'queue-actions';

    if (index > 0) {
      const upBtn = document.createElement('button');
      upBtn.className = 'mini-btn';
      upBtn.title = 'Move Up';
      upBtn.textContent = '▲';
      upBtn.setAttribute('aria-label', `Move ${item.title} up`);
      upBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const res = await sendMsg({ type: 'MOVE_ITEM', fromIndex: index, toIndex: index - 1 });
        if (res?.state) renderAll(res.state);
      });
      actions.appendChild(upBtn);
    }

    if (index < pl.items.length - 1) {
      const downBtn = document.createElement('button');
      downBtn.className = 'mini-btn';
      downBtn.title = 'Move Down';
      downBtn.textContent = '▼';
      downBtn.setAttribute('aria-label', `Move ${item.title} down`);
      downBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const res = await sendMsg({ type: 'MOVE_ITEM', fromIndex: index, toIndex: index + 1 });
        if (res?.state) renderAll(res.state);
      });
      actions.appendChild(downBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.className = 'mini-btn danger';
    delBtn.title = 'Remove';
    delBtn.textContent = '✕';
    delBtn.setAttribute('aria-label', `Remove ${item.title} from queue`);
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await sendMsg({ type: 'REMOVE_ITEM', id: item.id });
      if (res?.state) renderAll(res.state);
    });
    actions.appendChild(delBtn);

    li.append(main, actions);
    el.queueList.appendChild(li);
  });
}

function renderPlaylistsTab(state) {
  el.playlistsList.textContent = '';
  const { activePlaylistId } = laneView(state, 'videos');
  for (const pl of videoPlaylists(state)) {
    const li = document.createElement('li');
    li.className = 'playlist-row';
    if (pl.id === activePlaylistId) li.classList.add('active');

    const info = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = pl.name;
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = `${pl.items.length} item${pl.items.length === 1 ? '' : 's'}${pl.id === activePlaylistId ? ' • Active' : ''}`;
    info.append(title, sub);

    li.addEventListener('click', async () => {
      const res = await sendMsg({ type: 'SWITCH_PLAYLIST', playlistId: pl.id });
      if (res?.state) {
        renderAll(res.state);
        switchNavTab('queue');
        showToast(`Switched to ${pl.name}`);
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
        const res = await sendMsg({ type: 'DELETE_PLAYLIST', playlistId: pl.id });
        if (res?.state) {
          renderAll(res.state);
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
  el.historyList.textContent = '';
  if (!state.history || state.history.length === 0) {
    el.historyEmpty.classList.remove('hidden');
    return;
  }
  el.historyEmpty.classList.add('hidden');

  for (const item of state.history) {
    const li = document.createElement('li');
    li.className = 'queue-item';

    const main = document.createElement('div');
    main.className = 'queue-main';
    const thumb = document.createElement('img');
    thumb.className = 'thumb';
    thumb.alt = '';
    setImgSafe(thumb, item.thumbnail);

    const meta = document.createElement('div');
    meta.className = 'meta-col';
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = item.title;
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = item.author || item.domain;
    meta.append(title, sub);
    main.append(thumb, meta);

    main.addEventListener('click', async () => {
      const res = await sendMsg({ type: 'PLAY_NOW', item });
      if (res?.state) {
        renderAll(res.state);
        switchNavTab('queue');
      }
    });

    const actions = document.createElement('div');
    actions.className = 'queue-actions';
    const nextBtn = document.createElement('button');
    nextBtn.className = 'mini-btn';
    nextBtn.title = 'Play Next';
    nextBtn.textContent = '⏭';
    nextBtn.setAttribute('aria-label', `Play ${item.title} next`);
    nextBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await sendMsg({ type: 'PLAY_NEXT', item });
      if (res?.state) {
        renderAll(res.state);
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
      const res = await sendMsg({ type: 'ADD_TO_QUEUE', item });
      if (res?.state) {
        renderAll(res.state);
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
  const s = state.settings;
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

function renderAll(state) {
  currentState = state;
  renderPlaylistPicker(state);
  renderActiveTabCard();
  renderNowPlaying(state);
  renderQueueList(state);
  renderPlaylistsTab(state);
  renderHistoryTab(state);
  renderSettings(state);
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

// ============================================================================
// Event Bindings
// ============================================================================
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchNavTab(btn.dataset.tab));
});

initLaneSwitch(
  sendMsg,
  (state, played) => {
    renderAll(state);
    if (played) window.close();
  },
  () => showToast('Could not do that'),
);

el.playlistSelect.addEventListener('change', async () => {
  const res = await sendMsg({ type: 'SWITCH_PLAYLIST', playlistId: el.playlistSelect.value });
  if (res?.state) renderAll(res.state);
});

el.btnAddUrlToggle.addEventListener('click', () => {
  el.urlForm.classList.toggle('hidden');
  if (!el.urlForm.classList.contains('hidden')) el.urlInput.focus();
});

el.btnOpenFull.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'OPEN_FULL_PLAYER' }).catch(() => null);
  if (res?.ok) {
    window.close();
  } else {
    showToast('Could not open queue');
  }
});

el.btnGrantPerms.addEventListener('click', async () => {
  try {
    const granted = await browser.permissions.request({
      origins: ['http://*/*', 'https://*/*'],
    });
    if (granted) {
      el.permBanner.classList.add('hidden');
      showToast('Site access enabled!');
    }
  } catch {
    showToast('Grant permissions in browser extension settings');
  }
});

async function submitPastedUrl(mode) {
  const parsed = parseHttpUrl(el.urlInput.value);
  if (!parsed) {
    showToast('Enter a valid http(s) URL');
    return;
  }
  const res = await sendMsg({
    type: mode === 'next' ? 'PLAY_NEXT' : 'ADD_TO_QUEUE',
    item: { url: parsed },
  }).catch(() => null);
  if (res?.ok && res.state) {
    el.urlInput.value = '';
    el.urlForm.classList.add('hidden');
    renderAll(res.state);
    showToast(describeAdded(res, mode === 'next'));
  } else {
    showToast('Could not add URL to queue');
  }
}

el.urlForm.addEventListener('submit', (e) => {
  e.preventDefault();
  submitPastedUrl('queue');
});

el.btnUrlNext.addEventListener('click', () => submitPastedUrl('next'));

// Current tab quick-add
el.btnPagePlayNext.addEventListener('click', async () => {
  if (!activeTabMedia) return;
  const res = await sendMsg({ type: 'PLAY_NEXT', item: activeTabMedia }).catch(() => null);
  if (res?.ok && res.state) {
    renderAll(res.state);
    showToast(describeAdded(res, true));
  } else {
    showToast('Could not queue current page');
  }
});

el.btnPageAddQueue.addEventListener('click', async () => {
  if (!activeTabMedia) return;
  const res = await sendMsg({ type: 'ADD_TO_QUEUE', item: activeTabMedia }).catch(() => null);
  if (res?.ok && res.state) {
    renderAll(res.state);
    showToast(describeAdded(res));
  } else {
    showToast('Could not queue current page');
  }
});

el.btnPagePlayNow.addEventListener('click', async () => {
  if (!activeTabMedia) return;
  const res = await sendMsg({
    type: 'PLAY_NOW',
    item: activeTabMedia,
    adoptTabId: activeTabId,
    focusTab: false,
  }).catch(() => null);
  if (res?.ok && res.state) {
    renderAll(res.state);
    showToast('Playing Now!');
  } else {
    showToast('Could not start playback');
  }
});

// Transport controls
el.btnPlayPause.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'PLAYER_CONTROL', action: 'toggle' });
  if (res?.state) renderAll(res.state);
});

el.btnNext.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'NEXT_TRACK', auto: false });
  if (res?.state) renderAll(res.state);
});

el.btnPrev.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'PREV_TRACK' });
  if (res?.state) renderAll(res.state);
});

el.btnShuffle.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'TOGGLE_SHUFFLE' });
  if (res?.state) {
    renderAll(res.state);
    showToast(res.shuffle ? 'Shuffle On' : 'Shuffle Off');
  }
});

el.btnRepeat.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'CYCLE_REPEAT' });
  if (res?.state) {
    renderAll(res.state);
    showToast(`Repeat: ${res.repeatMode}`);
  }
});

el.btnFocusTab.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'FOCUS_PLAYER_TAB' }).catch(() => null);
  if (res?.ok) {
    window.close();
  } else {
    showToast('No playing media tab yet');
  }
});

el.npSeek.addEventListener('input', () => {
  isSeeking = true;
  el.npTimeCur.textContent = formatDuration(Number(el.npSeek.value)) || '0:00';
});

el.npSeek.addEventListener('change', async () => {
  const val = Number(el.npSeek.value);
  isSeeking = false;
  await sendMsg({ type: 'PLAYER_CONTROL', action: 'seekTo', value: val });
});

el.btnRate.addEventListener('click', async () => {
  const cur = Number(currentState?.settings?.playbackRate || 1.0);
  const idx = RATES.findIndex((r) => Math.abs(r - cur) < 0.05);
  const next = RATES[(idx + 1) % RATES.length];
  const res = await sendMsg({ type: 'UPDATE_SETTINGS', patch: { playbackRate: next } });
  if (res?.state) {
    renderAll(res.state);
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
    renderAll(res.state);
    showToast(val === 'off' ? 'Sleep timer off' : 'Sleep timer set');
  }
});

el.btnClearPlayed.addEventListener('click', async () => {
  const res = await sendMsg({ type: 'CLEAR_PLAYED' });
  if (res?.state) {
    renderAll(res.state);
    showToast(res.count > 0 ? `Cleared ${res.count} played` : 'No played items');
  }
});

el.btnClearQueue.addEventListener('click', async () => {
  const isReels = currentState?.lane === 'reels';
  if (!window.confirm(isReels ? 'Clear all saved reels?' : 'Clear the entire queue? Playlists will be kept.')) return;
  const res = await sendMsg({ type: 'CLEAR_QUEUE' }).catch(() => null);
  if (res?.state) {
    renderAll(res.state);
    showToast(isReels ? 'Reels cleared' : 'Queue cleared');
  } else {
    showToast('Could not clear queue');
  }
});

// Playlists
el.createPlaylistForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = el.newPlaylistName.value.trim();
  if (!name) return;
  const res = await sendMsg({ type: 'CREATE_PLAYLIST', name });
  if (res?.ok && res.state) {
    el.newPlaylistName.value = '';
    renderAll(res.state);
    showToast(`Created "${name}"`);
  }
});

// History
el.btnClearHistory.addEventListener('click', async () => {
  if (!window.confirm('Clear playback history?')) return;
  const res = await sendMsg({ type: 'CLEAR_HISTORY' }).catch(() => null);
  if (res?.state) {
    renderAll(res.state);
    showToast('History cleared');
  } else {
    showToast('Could not clear history');
  }
});

// Settings toggles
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
  checkbox.addEventListener('change', async () => {
    const res = await sendMsg({
      type: 'UPDATE_SETTINGS',
      patch: { [key]: checkbox.checked ? onValue : offValue },
    });
    if (res?.state) renderAll(res.state);
  });
}

// Export / Import JSON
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

el.btnImportJson.addEventListener('click', () => {
  el.inputImportJson.click();
});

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
    const res = await sendMsg({ type: 'IMPORT_STATE', data });
    if (res?.ok && res.state) {
      renderAll(res.state);
      showToast('Backup restored!');
    } else {
      showToast('Invalid backup file');
    }
  } catch {
    showToast('Failed to read JSON file');
  }
  el.inputImportJson.value = '';
});

// Live updates from background
browser.runtime.onMessage.addListener((message) => {
  if (message?.type === 'NEXTQUEUE_STATE_UPDATED' && message.state) {
    renderAll(message.state);
  } else if (
    message?.type === 'NEXTQUEUE_PROGRESS_UPDATED' &&
    message.lane === currentState?.lane &&
    message.playback
  ) {
    // Lightweight progress tick: only refresh the Now Playing region (no list/image teardown)
    currentState.playback = { ...currentState.playback, ...message.playback };
    const cur = getCurrentItem(currentState);
    if (cur && message.currentItemId === currentState.currentItemId) {
      if (Number.isFinite(message.duration)) cur.duration = message.duration;
      if (Number.isFinite(message.resumeTime)) cur.resumeTime = message.resumeTime;
    }
    renderNowPlaying(currentState);
  }
});

// Boot
async function boot() {
  try {
    if (browser.permissions?.contains) {
      const hasHostPerms = await browser.permissions.contains({
        origins: ['http://*/*', 'https://*/*'],
      });
      if (!hasHostPerms) {
        el.permBanner.classList.remove('hidden');
      }
    }
  } catch {
    // Ignore
  }

  const tabRes = await sendMsg({ type: 'GET_ACTIVE_TAB_MEDIA' }).catch(() => null);
  const pageUrl = tabRes?.media?.url || '';
  const onReelSite = laneForUrl(pageUrl) === 'reels';
  // Open on the queue for the site you are on.
  const stateRes = await sendMsg(
    onReelSite || isKnownMediaUrl(pageUrl)
      ? { type: 'SHOW_LANE', lane: laneForUrl(pageUrl) }
      : { type: 'GET_STATE' },
  ).catch(() => null);

  // (A feed as a whole is nothing you can queue.)
  if (tabRes?.ok && !(onReelSite && !extractReel(pageUrl))) {
    activeTabMedia = tabRes.media;
    activeTabId = tabRes.tabId;
  }
  if (stateRes?.ok && stateRes.state) {
    renderAll(stateRes.state);
  }
}

boot();
