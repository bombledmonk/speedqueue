/**
 * What plays next, in every situation that used to go wrong. Pure state, no browser.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addToQueue,
  advanceNext,
  advancePrev,
  alignToWatching,
  createInitialState,
  createPlaylist,
  getActivePlaylist,
  getCurrentItem,
  getRemainingCount,
  hydrateState,
  peekNextItem,
  playNext,
  removeItem,
  selectItem,
  switchPlaylist,
  toggleShuffle,
} from '../extension/src/shared/queue-store.js';

const url = (c) => `https://m.youtube.com/watch?v=${c.repeat(11)}`;
const fill = (state, letters, playlistId = null) => {
  for (const c of letters) addToQueue(state, { url: url(c), title: c }, { playlistId });
};
const queueOf = (letters) => {
  const state = createInitialState();
  fill(state, letters);
  return state;
};
const order = (state) => getActivePlaylist(state).items.map((i) => i.title).join('');
/** The tab showing `c` reaches the end of its video. */
const ends = (state, c) => {
  alignToWatching(state, url(c));
  return advanceNext(state, { auto: true, pageUrl: url(c) }).item?.title ?? null;
};

test('landing on a video that is not queued continues with the first item', () => {
  const s = queueOf('AB');
  assert.equal(ends(s, 'X'), 'A');
  assert.equal(ends(s, 'A'), 'B');
  assert.equal(ends(s, 'B'), null);
});

test('landing on a queued video neither skips nor repeats anything', () => {
  const s = queueOf('ABC');
  assert.equal(ends(s, 'C'), 'A');
  assert.equal(ends(s, 'A'), 'B');
  assert.equal(ends(s, 'B'), null);
});

test('jumping ahead mid-queue comes back for what was in between', () => {
  const s = queueOf('ABCD');
  selectItem(s, { index: 0 });
  assert.equal(ends(s, 'C'), 'B');
  assert.equal(ends(s, 'B'), 'D');
});

test('a detour mid-queue does not consume or rename the current item', () => {
  const s = queueOf('ABC');
  selectItem(s, { index: 0 });
  assert.equal(ends(s, 'X'), 'B');
  assert.equal(order(s), 'ABC');
});

test('re-watching something already played goes on from where the queue was', () => {
  const s = queueOf('ABC');
  selectItem(s, { index: 1 });
  assert.equal(ends(s, 'A'), 'C');
});

test('named playlists keep their order and continue from the video being watched', () => {
  const s = createInitialState();
  const pl = createPlaylist(s, 'Course');
  fill(s, 'ABCD', pl.id);
  switchPlaylist(s, pl.id);
  assert.equal(ends(s, 'B'), 'C');
  assert.equal(order(s), 'ABCD');
});

test('a time stamp or share token does not make it a different video', () => {
  const s = queueOf('AB');
  selectItem(s, { index: 0 });
  const page = `https://www.youtube.com/watch?v=${'A'.repeat(11)}&t=93s&si=abc`;
  assert.equal(advanceNext(s, { auto: true, pageUrl: page }).item.title, 'B');
  assert.equal(addToQueue(s, { url: page, title: 'A' }).deduplicated, true);
});

test('what Up Next shows is what plays, whatever the mode', () => {
  for (const repeatMode of ['off', 'all']) {
    for (const shuffle of [false, true]) {
      const s = queueOf('ABCDEFG');
      s.repeatMode = repeatMode;
      if (shuffle) toggleShuffle(s);
      let page = 'X';
      for (let i = 0; i < 20; i++) {
        const shown = peekNextItem(s, url(page));
        const played = advanceNext(s, { auto: true, pageUrl: url(page) }).item;
        assert.equal(played?.title, shown?.title);
        if (!played) break;
        page = played.title;
      }
    }
  }
});

test('shuffle plays everything exactly once, then stops', () => {
  const s = queueOf('ABCDEFG');
  toggleShuffle(s);
  const played = [];
  for (let page = 'X', next; (next = ends(s, page)); page = next) played.push(next);
  assert.deepEqual([...played].sort(), [...'ABCDEFG']);
  assert.equal(getRemainingCount(s), 0);
});

test('Play Next beats shuffle', () => {
  const s = queueOf('ABCDEFG');
  toggleShuffle(s);
  selectItem(s, { index: 2 });
  playNext(s, { url: url('N'), title: 'N' });
  assert.equal(ends(s, 'C'), 'N');
});

test('repeat one repeats the queue item, not some other video', () => {
  const s = queueOf('AB');
  selectItem(s, { index: 0 });
  s.repeatMode = 'one';
  assert.equal(ends(s, 'A'), 'A');
  assert.equal(ends(s, 'X'), 'B');
});

test('stop-after-this stops once, then the queue works again', () => {
  const s = queueOf('ABC');
  selectItem(s, { index: 0 });
  s.sleepTimer = { mode: 'end_of_track', endsAt: 0 };
  assert.equal(peekNextItem(s, url('A')), null);
  assert.equal(advanceNext(s, { auto: true, pageUrl: url('A') }).stoppedBySleepTimer, true);
  assert.equal(ends(s, 'A'), 'B');
});

test('removing the playing item does not skip the one after it', () => {
  const s = queueOf('ABC');
  selectItem(s, { index: 1 });
  removeItem(s, getCurrentItem(s).id);
  assert.equal(advanceNext(s, { auto: true }).item.title, 'C');
});

test('auto-remove only removes what actually finished', () => {
  const s = queueOf('ABC');
  s.settings.autoRemovePlayed = true;
  selectItem(s, { index: 0 });
  assert.equal(ends(s, 'X'), 'B');
  assert.equal(order(s), 'ABC');
  assert.equal(ends(s, 'B'), 'C');
  assert.equal(order(s), 'AC');
});

test('switching playlists remembers the place in each', () => {
  const s = queueOf('ABC');
  selectItem(s, { index: 1 });
  const pl = createPlaylist(s, 'Other');
  fill(s, 'KL', pl.id);
  switchPlaylist(s, pl.id);
  assert.equal(getCurrentItem(s), null);
  assert.equal(advanceNext(s, { auto: true }).item.title, 'K');
  switchPlaylist(s, 'up_next');
  assert.equal(getCurrentItem(s).title, 'B');
  assert.equal(ends(s, 'B'), 'C');
});

test('previous walks back through what shuffle played', () => {
  const s = queueOf('ABCDE');
  toggleShuffle(s);
  const first = ends(s, 'X');
  ends(s, first);
  assert.equal(advancePrev(s).title, first);
});

test('all of it survives being saved and loaded between every step', () => {
  let s = queueOf('ABCD');
  toggleShuffle(s);
  const played = [];
  for (let page = 'X', next; (next = ends(s, page)); page = next) {
    played.push(next);
    s = hydrateState(JSON.parse(JSON.stringify(s)));
  }
  assert.deepEqual([...played].sort(), [...'ABCD']);
});
