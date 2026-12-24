/**
 * Videos and Reels: two queues that never play into each other.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueItem, laneForUrl } from '../extension/src/shared/media-utils.js';
import {
  DEFAULT_PLAYLIST_ID,
  REELS_PLAYLIST_ID,
  addToQueue,
  advanceNext,
  advancePrev,
  createInitialState,
  createPlaylist,
  cycleRepeatMode,
  deletePlaylist,
  getActivePlaylist,
  getCurrentItem,
  getRemainingCount,
  hydrateState,
  laneView,
  peekNextItem,
  selectItem,
  switchLane,
  switchPlaylist,
  toggleShuffle,
  updateSettings,
} from '../extension/src/shared/queue-store.js';

const video = (c) => ({ url: `https://m.youtube.com/watch?v=${c.repeat(11)}`, title: c });
const reel = (c) => ({ url: `https://www.instagram.com/reel/${c.repeat(11)}/`, title: `reel ${c}` });
const titles = (pl) => pl.items.map((it) => it.title);
const saved = (state) => JSON.parse(JSON.stringify(state));

test('which site belongs to which queue', () => {
  for (const url of [
    'https://www.instagram.com/',
    'https://www.instagram.com/reels/DhGLcCMAmvO/',
    'https://www.instagram.com/p/DhGLcCMAmvO/',
    'https://m.facebook.com/',
    'https://www.facebook.com/reel/2186194275652189/',
    'https://www.facebook.com/groups/123/',
  ]) assert.equal(laneForUrl(url), 'reels', url);
  for (const url of [
    'https://www.youtube.com/shorts/aaaaaaaaaaa',
    'https://m.youtube.com/watch?v=aaaaaaaaaaa',
    'https://www.facebook.com/watch/?v=2186194275652189',
    'https://www.facebook.com/somepage/videos/2186194275652189/',
    'https://notinstagram.com/reel/DhGLcCMAmvO/',
    'https://example.com/podcast.mp3',
    'about:blank',
    '',
    undefined,
  ]) assert.equal(laneForUrl(url), 'videos', String(url));
});

test('a reel without a title is not named after the code in its address', () => {
  assert.equal(createQueueItem({ url: reel('a').url }).title, 'Instagram reel');
  assert.equal(createQueueItem({ url: 'https://www.facebook.com/reel/2186194275652189/' }).title, 'Facebook reel');
});

test('each queue keeps its own place, speed, repeat, shuffle and tab, also when saved', () => {
  let state = createInitialState();
  for (const c of 'abc') addToQueue(state, video(c));
  selectItem(state, { index: 1 });
  updateSettings(state, { playbackRate: 2 });
  state.playerTabId = 7;

  switchLane(state, 'reels');
  assert.equal(getCurrentItem(state), null);
  assert.equal(state.settings.playbackRate, 1);
  assert.equal(state.playerTabId, null);
  for (const c of 'xy') addToQueue(state, reel(c));
  selectItem(state, { index: 0 });
  updateSettings(state, { playbackRate: 1.5 });
  cycleRepeatMode(state);
  toggleShuffle(state);
  state.playerTabId = 8;

  for (const reload of [false, true]) {
    if (reload) state = hydrateState(saved(state));
    const v = laneView(state, 'videos');
    const r = laneView(state, 'reels');
    assert.equal(getCurrentItem(v).title, 'b');
    assert.equal(getCurrentItem(r).title, 'reel x');
    assert.deepEqual([v.settings.playbackRate, r.settings.playbackRate], [2, 1.5]);
    assert.deepEqual([v.playerTabId, r.playerTabId], [7, 8]);
    assert.deepEqual([v.repeatMode, r.repeatMode], ['off', 'all']);
    assert.deepEqual([v.shuffle, r.shuffle], [false, true]);
    assert.deepEqual([getRemainingCount(v), getRemainingCount(r)], [1, 1]);
  }
  assert.equal(state.lane, 'reels', 'looking does not switch');
});

test('no way of moving on ever crosses over, not even in a playlist holding both kinds', () => {
  let seed = 1;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 300; round += 1) {
    const state = createInitialState();
    const mixed = createPlaylist(state, 'Both');
    for (let i = 0; i < 6; i += 1) {
      const c = String.fromCharCode(97 + i);
      addToQueue(state, random(2) ? video(c) : reel(c), { playlistId: mixed.id });
      addToQueue(state, video(c));
      addToQueue(state, reel(c), { playlistId: REELS_PLAYLIST_ID });
    }
    if (random(2)) switchPlaylist(state, mixed.id);
    else if (random(2)) switchPlaylist(state, REELS_PLAYLIST_ID);
    if (random(2)) toggleShuffle(state);
    for (let i = random(3); i > 0; i -= 1) cycleRepeatMode(state);
    if (random(2)) updateSettings(state, { autoRemovePlayed: true });
    for (let step = 0; step < 12; step += 1) {
      const pageUrl = random(3) ? getCurrentItem(state)?.url || '' : (state.lane === 'reels' ? reel('z') : video('z')).url;
      const peeked = peekNextItem(state, pageUrl);
      const got = random(4) ? advanceNext(state, { auto: Boolean(random(2)), pageUrl }).item : advancePrev(state);
      for (const item of [peeked, got]) {
        if (item) assert.equal(laneForUrl(item.url), state.lane, `round ${round} step ${step}`);
      }
    }
  }
});

test('a queue saved by an older version is split, and what was played stays played', () => {
  const items = [reel('a'), video('b'), reel('c'), video('d'), reel('e')].map((it, i) => ({ ...it, id: `item${i}` }));
  const old = (currentItemId) => ({
    version: 1,
    activePlaylistId: 'up_next',
    playlists: [{ id: 'up_next', name: 'Queue', items }, { id: 'pl_mine', name: 'Mine', items: [reel('q'), video('r')] }],
    currentItemId,
    currentIndex: items.findIndex((it) => it.id === currentItemId),
    playerTabId: 5,
    playback: { isPlaying: true, currentTime: 33 },
    settings: { playbackRate: 2 },
  });

  for (const [at, videoNow, reelNow] of [
    [null, null, null],
    ['item1', 'b', 'reel a'],
    ['item2', 'b', 'reel c'],
    ['item3', 'd', 'reel c'],
  ]) {
    const once = hydrateState(old(at));
    const again = hydrateState(saved(once));
    for (const state of [once, again]) {
      assert.deepEqual(state.playlists.map((pl) => pl.name), ['Videos', 'Reels', 'Mine']);
      assert.deepEqual(titles(state.playlists[0]), ['b', 'd']);
      assert.deepEqual(titles(state.playlists[1]), ['reel a', 'reel c', 'reel e']);
      assert.deepEqual(titles(state.playlists[2]), ['reel q', 'r'], 'your own playlists stay as they are');
      assert.equal(state.lane, 'videos');
      assert.equal(getCurrentItem(state)?.title ?? null, videoNow);
      assert.equal(getCurrentItem(laneView(state, 'reels'))?.title ?? null, reelNow);
      assert.equal(state.settings.playbackRate, 2);
      assert.equal(laneView(state, 'reels').settings.playbackRate, 1);
      // Where a reel was playing, that tab is not the Videos queue's to use.
      assert.equal(state.playerTabId, at === 'item2' ? null : 5);
      assert.equal(state.playback.currentTime, at === 'item2' ? 0 : 33);
    }
  }
});

test('the main queue gets its new name, whatever an older version called it', () => {
  for (const name of ['Up Next', 'Queue']) {
    const state = hydrateState({ version: 1, activePlaylistId: 'up_next', playlists: [{ id: 'up_next', name, items: [video('a')] }] });
    assert.equal(state.playlists[0].name, 'Videos');
    assert.deepEqual(titles(state.playlists[0]), ['a']);
  }
});

test('an older version stopped inside a playlist of your own keeps that place', () => {
  const state = hydrateState({
    activePlaylistId: 'pl_mine',
    playlists: [
      { id: 'up_next', name: 'Queue', cursorId: 'item2', items: [{ ...video('a'), id: 'item1' }, { ...reel('b'), id: 'item2' }] },
      { id: 'pl_mine', name: 'Mine', items: [{ ...video('c'), id: 'item3' }] },
    ],
    currentItemId: 'item3',
    currentIndex: 0,
  });
  assert.equal(getCurrentItem(state).title, 'c');
  assert.equal(getCurrentItem(laneView(state, 'reels')).title, 'reel b');
  switchPlaylist(state, DEFAULT_PLAYLIST_ID);
  assert.equal(getCurrentItem(state).title, 'a');
});

test('nothing but reels in Reels, both queues always there, and neither can be deleted', () => {
  const state = hydrateState({
    lane: 'reels',
    activePlaylistId: 'up_next', // makes no sense there
    playlists: [{ id: 'reels', name: 'Reels', items: [video('a'), reel('b')] }],
    parked: { activePlaylistId: 'reels', playbackRate: 'x' },
  });
  assert.deepEqual(state.playlists.map((pl) => pl.id), [DEFAULT_PLAYLIST_ID, REELS_PLAYLIST_ID]);
  assert.deepEqual(titles(state.playlists[0]), ['a']);
  assert.deepEqual(titles(state.playlists[1]), ['reel b']);
  assert.equal(getActivePlaylist(state).id, REELS_PLAYLIST_ID);
  assert.equal(getActivePlaylist(laneView(state, 'videos')).id, DEFAULT_PLAYLIST_ID);
  assert.equal(laneView(state, 'videos').settings.playbackRate, 1);
  assert.equal(deletePlaylist(state, REELS_PLAYLIST_ID), false);
  assert.equal(deletePlaylist(state, DEFAULT_PLAYLIST_ID), false);
});

test('24 playlists of your own survive next to the two queues', () => {
  const mine = Array.from({ length: 24 }, (_, i) => ({ id: `pl_${i}`, name: `P${i}`, items: [] }));
  let state = hydrateState({ playlists: [{ id: 'up_next', name: 'Queue', items: [] }, ...mine] });
  state = hydrateState(saved(state));
  assert.equal(state.playlists.length, 26);
  assert.equal(state.playlists.at(-1).name, 'P23');
});
