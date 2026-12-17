import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PLAYLIST_ID,
  addToQueue,
  advanceNext,
  advancePrev,
  clearPlayed,
  clearQueue,
  createInitialState,
  createPlaylist,
  cycleRepeatMode,
  deletePlaylist,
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
} from '../extension/src/shared/queue-store.js';

test('playNext inserts immediately after the currently playing item', () => {
  const state = createInitialState();
  addToQueue(state, { url: 'https://youtu.be/aaaaaaaaaaa', title: 'Track 1' });
  addToQueue(state, { url: 'https://youtu.be/bbbbbbbbbbb', title: 'Track 2' });
  addToQueue(state, { url: 'https://youtu.be/ccccccccccc', title: 'Track 3' });

  selectItem(state, { index: 0 });
  assert.equal(getCurrentItem(state).title, 'Track 1');

  playNext(state, { url: 'https://youtu.be/ddddddddddd', title: 'Urgent Next' });

  const titles = getActivePlaylist(state).items.map((it) => it.title);
  assert.deepEqual(titles, ['Track 1', 'Urgent Next', 'Track 2', 'Track 3']);
  assert.equal(state.currentIndex, 0);
});

test('playNext moves an already-queued item into the Play Next slot without duplicating', () => {
  const state = createInitialState();
  addToQueue(state, { url: 'https://youtu.be/aaaaaaaaaaa', title: 'Track 1' });
  addToQueue(state, { url: 'https://youtu.be/bbbbbbbbbbb', title: 'Track 2' });
  addToQueue(state, { url: 'https://youtu.be/ccccccccccc', title: 'Track 3' });
  selectItem(state, { index: 0 });

  playNext(state, { url: 'https://www.youtube.com/watch?v=ccccccccccc&si=foo', title: 'Track 3' });
  const titles = getActivePlaylist(state).items.map((it) => it.title);
  assert.deepEqual(titles, ['Track 1', 'Track 3', 'Track 2']);
  assert.equal(state.currentIndex, 0);
});

test('advanceNext respects repeat off, repeat all, repeat one, and end_of_track sleep timer', () => {
  const state = createInitialState();
  addToQueue(state, { url: 'https://cdn.example.com/1.mp3', title: 'One' });
  addToQueue(state, { url: 'https://cdn.example.com/2.mp3', title: 'Two' });
  selectItem(state, { index: 0 });

  // Sleep timer: end_of_track stops on auto advance
  state.sleepTimer = { mode: 'end_of_track', endsAt: 0 };
  const sleepRes = advanceNext(state, { auto: true });
  assert.equal(sleepRes.item, null);
  assert.equal(sleepRes.stoppedBySleepTimer, true);
  assert.equal(state.sleepTimer.mode, 'off');

  // Repeat one repeats same track on auto advance
  state.repeatMode = 'one';
  const repOne = advanceNext(state, { auto: true });
  assert.equal(repOne.item.title, 'One');
  assert.equal(repOne.repeatedOne, true);

  // Manual next advances even in repeat one
  const manualNext = advanceNext(state, { auto: false });
  assert.equal(manualNext.item.title, 'Two');

  // Repeat off stops at end
  state.repeatMode = 'off';
  const endRes = advanceNext(state, { auto: true });
  assert.equal(endRes.item, null);

  // Repeat all wraps to start
  state.repeatMode = 'all';
  const wrapRes = advanceNext(state, { auto: true });
  assert.equal(wrapRes.item.title, 'One');
  assert.equal(wrapRes.wrapped, true);
});

test('advanceNext with autoRemovePlayed removes finished track and advances cleanly', () => {
  const state = createInitialState();
  updateSettings(state, { autoRemovePlayed: true });
  addToQueue(state, { url: 'https://cdn.example.com/1.mp3', title: 'One' });
  addToQueue(state, { url: 'https://cdn.example.com/2.mp3', title: 'Two' });
  selectItem(state, { index: 0 });

  const res = advanceNext(state, { auto: true });
  assert.equal(res.item.title, 'Two');
  assert.equal(getActivePlaylist(state).items.length, 1);
  assert.equal(state.currentIndex, 0);
});

test('moveItem and removeItem preserve currentItemId accurately', () => {
  const state = createInitialState();
  addToQueue(state, { url: 'https://cdn.example.com/1.mp3', title: 'A' });
  addToQueue(state, { url: 'https://cdn.example.com/2.mp3', title: 'B' });
  addToQueue(state, { url: 'https://cdn.example.com/3.mp3', title: 'C' });
  selectItem(state, { index: 1 }); // B

  moveItem(state, 2, 0); // [C, A, B]
  assert.equal(getCurrentItem(state).title, 'B');
  assert.equal(state.currentIndex, 2);

  const firstId = getActivePlaylist(state).items[0].id;
  removeItem(state, firstId); // [A, B]
  assert.equal(getCurrentItem(state).title, 'B');
  assert.equal(state.currentIndex, 1);
});

test('clearPlayed removes only items before currentIndex', () => {
  const state = createInitialState();
  addToQueue(state, { url: 'https://cdn.example.com/1.mp3', title: 'A' });
  addToQueue(state, { url: 'https://cdn.example.com/2.mp3', title: 'B' });
  addToQueue(state, { url: 'https://cdn.example.com/3.mp3', title: 'C' });
  selectItem(state, { index: 1 });

  const cleared = clearPlayed(state);
  assert.equal(cleared, 1);
  assert.deepEqual(
    getActivePlaylist(state).items.map((i) => i.title),
    ['B', 'C'],
  );
  assert.equal(state.currentIndex, 0);
});

test('updatePlaybackProgress saves resume position for long media and clears near end', () => {
  const state = createInitialState();
  playNow(state, { url: 'https://cdn.example.com/podcast.mp3', title: 'Long Podcast' });

  updatePlaybackProgress(state, { currentTime: 245, duration: 1800, isPlaying: true });
  assert.equal(getCurrentItem(state).resumeTime, 245);

  updatePlaybackProgress(state, { currentTime: 1790, duration: 1800, isPlaying: true });
  assert.equal(getCurrentItem(state).resumeTime, 0);
});

test('playlist creation, switching, deletion, and hydration work end-to-end', () => {
  const state = createInitialState();
  const pl = createPlaylist(state, 'Podcasts');
  assert.ok(pl);
  assert.equal(switchPlaylist(state, pl.id), true);
  addToQueue(state, { url: 'https://cdn.example.com/ep1.mp3', title: 'Ep 1' });

  const roundTripped = hydrateState(JSON.parse(JSON.stringify(state)));
  assert.equal(roundTripped.activePlaylistId, pl.id);
  assert.equal(getActivePlaylist(roundTripped).items.length, 1);

  assert.equal(deletePlaylist(roundTripped, DEFAULT_PLAYLIST_ID), false);
  assert.equal(deletePlaylist(roundTripped, pl.id), true);
  assert.equal(roundTripped.activePlaylistId, DEFAULT_PLAYLIST_ID);

  assert.equal(cycleRepeatMode(roundTripped), 'all');
  assert.equal(cycleRepeatMode(roundTripped), 'one');
  assert.equal(cycleRepeatMode(roundTripped), 'off');

  addToQueue(roundTripped, { url: 'https://cdn.example.com/a.mp3', title: 'A' });
  selectItem(roundTripped, { index: 0 });
  assert.equal(advancePrev(roundTripped).title, 'A');
  clearQueue(roundTripped);
  assert.equal(getActivePlaylist(roundTripped).items.length, 0);
});

test('peekNextItem supports in-tab auto-adopt without repeating the current video', () => {
  const state = createInitialState();
  addToQueue(state, { url: 'https://youtu.be/aaaaaaaaaaa', title: 'Video A' });
  addToQueue(state, { url: 'https://youtu.be/bbbbbbbbbbb', title: 'Video B' });

  // Watching an unrelated video while queue hasn't started -> Up Next is Video A
  assert.equal(peekNextItem(state, 'https://youtu.be/zzzzzzzzzzz')?.title, 'Video A');

  // Already watching Video A while currentIndex === -1 -> Up Next skips to Video B
  assert.equal(peekNextItem(state, 'https://www.youtube.com/watch?v=aaaaaaaaaaa')?.title, 'Video B');

  // Sleep timer end_of_track suppresses Up Next
  state.sleepTimer = { mode: 'end_of_track', endsAt: 0 };
  assert.equal(peekNextItem(state, 'https://youtu.be/zzzzzzzzzzz'), null);
});

test('updateSettings supports playback speed up to 4.0x and new 1B/2A defaults', () => {
  const state = createInitialState();
  assert.equal(state.settings.showThumbnailButtons, true);
  assert.equal(state.settings.upNextCountdown, true);

  updateSettings(state, { playbackRate: 3.5 });
  assert.equal(state.settings.playbackRate, 3.5);

  updateSettings(state, { playbackRate: 5.0 });
  assert.equal(state.settings.playbackRate, 4.0);
});

test('updateSettings rejects unknown keys and wrong-typed values', () => {
  const state = createInitialState();
  updateSettings(state, { injected: 'evil', autoAdvance: 'yes', showFloatingPill: false, playbackRate: 'abc' });
  assert.equal('injected' in state.settings, false);
  assert.equal(state.settings.autoAdvance, true);
  assert.equal(state.settings.showFloatingPill, false);
  assert.equal(state.settings.playbackRate, 1.0);
});

test('invalid URLs are rejected without mutating the queue', () => {
  const state = createInitialState();
  const addRes = addToQueue(state, { url: 'javascript:alert(1)', title: 'Bad' });
  assert.equal(addRes.item, null);
  assert.equal(addRes.invalid, true);
  assert.equal(getActivePlaylist(state).items.length, 0);

  const nextRes = playNext(state, { url: 'file:///etc/passwd' });
  assert.equal(nextRes.item, null);
  assert.equal(getActivePlaylist(state).items.length, 0);

  const nowRes = playNow(state, { url: 'data:text/html,evil' });
  assert.equal(nowRes.item, null);
  assert.equal(getActivePlaylist(state).items.length, 0);
});

test('hydrateState drops unsafe items/history and sanitizes settings', () => {  const hydrated = hydrateState({
    playlists: [
      {
        id: 'up_next',
        name: 'X'.repeat(500),
        items: [
          { url: 'javascript:alert(1)' },
          { url: 'https://example.com/ok.mp4', title: 'OK', thumbnail: 'http://insecure.example/x.jpg' },
        ],
      },
    ],
    history: [{ url: 'javascript:alert(1)' }, { url: 'https://example.com/h', title: 'H' }],
    settings: { shadow: 'evil', autoAdvance: 'yes', playbackRate: 99, disabledDomains: ['<bad>', 'Good.Example'] },
  });
  const pl = getActivePlaylist(hydrated);
  assert.equal(pl.name.length, 60);
  assert.equal(pl.items.length, 1);
  assert.equal(pl.items[0].thumbnail, '');
  assert.equal(hydrated.history.length, 1);
  assert.equal('shadow' in hydrated.settings, false);
  assert.equal(hydrated.settings.autoAdvance, true);
  assert.equal(hydrated.settings.playbackRate, 4);
  assert.deepEqual(hydrated.settings.disabledDomains, ['good.example']);
});

test('getRemainingCount reports upcoming items excluding the currently playing item', () => {
  const state = createInitialState();
  addToQueue(state, { url: 'https://example.com/1.mp3', title: 'One' });
  addToQueue(state, { url: 'https://example.com/2.mp3', title: 'Two' });
  addToQueue(state, { url: 'https://example.com/3.mp3', title: 'Three' });

  assert.equal(getRemainingCount(state), 3, 'Nothing playing yet: all items are upcoming');
  selectItem(state, { index: 0 });
  assert.equal(getRemainingCount(state), 2, 'Current item is excluded from upcoming count');
  selectItem(state, { index: 2 });
  assert.equal(getRemainingCount(state), 0, 'Last item playing: nothing left upcoming');
  clearQueue(state);
  assert.equal(getRemainingCount(state), 0);
});
