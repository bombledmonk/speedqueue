/**
 * The Videos / Reels switch and the "Play reels" button. Same markup on the queue page and in the
 * popup.
 */

import { REELS_PLAYLIST_ID, getActivePlaylist, getRemainingCount, laneView } from './queue-store.js';

const byId = (id) => document.getElementById(id);

/** What to say after adding something: it may have gone to the queue that is not on show. */
export function describeAdded(res, next = false) {
  const queue = res.lane === 'reels' ? 'Reels' : 'Videos';
  if (next) return `Plays next in ${queue}`;
  return res.deduplicated ? `Already in ${queue}` : `Added to ${queue}`;
}

/** Playlists you can switch between under Videos. Reels has just the one queue. */
export function videoPlaylists(state) {
  return state.playlists.filter((pl) => pl.id !== REELS_PLAYLIST_ID);
}

export function renderLaneSwitch(state) {
  const isReels = state.lane === 'reels';
  for (const lane of ['videos', 'reels']) {
    const button = byId(`lane-${lane}`);
    button.setAttribute('aria-pressed', String(state.lane === lane));
    const count = getActivePlaylist(laneView(state, lane)).items.length;
    button.querySelector('.lane-count').textContent = count > 0 ? String(count) : '';
  }

  const total = getActivePlaylist(state).items.length;
  const left = getRemainingCount(state);
  const play = byId('btn-play-reels');
  play.classList.toggle('hidden', !isReels || total === 0);
  play.textContent = left > 0 ? `▶ Play reels (${left})` : '▶ Play reels again';

  byId('playlist-select').classList.toggle('hidden', isReels || videoPlaylists(state).length < 2);
  for (const el of document.querySelectorAll('[data-lane]')) {
    el.classList.toggle('hidden', el.dataset.lane !== state.lane);
  }
  for (const input of document.querySelectorAll('[data-reels-placeholder]')) {
    input.dataset.videosPlaceholder ??= input.placeholder;
    input.placeholder = isReels ? input.dataset.reelsPlaceholder : input.dataset.videosPlaceholder;
  }
}

/** onState(state, played) is called with every answer. */
export function initLaneSwitch(send, onState, onError) {
  const ask = async (message, played = false) => {
    const res = await send(message).catch(() => null);
    if (res?.ok && res.state) onState(res.state, played);
    else onError();
  };
  for (const lane of ['videos', 'reels']) {
    byId(`lane-${lane}`).addEventListener('click', () => ask({ type: 'SHOW_LANE', lane }));
  }
  byId('btn-play-reels').addEventListener('click', async () => {
    const res = await send({ type: 'GET_STATE' }).catch(() => null);
    if (!res?.state) {
      onError();
      return;
    }
    // Reels are for watching, so their tab comes to the front.
    const where = { lane: 'reels', focusTab: true };
    if (getRemainingCount(laneView(res.state, 'reels')) > 0) {
      await ask({ type: 'NEXT_TRACK', auto: false, ...where }, true);
    } else {
      await ask({ type: 'SELECT_ITEM', index: 0, ...where }, true);
    }
  });
}
