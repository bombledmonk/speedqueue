/**
 * Security regression tests for the background message router:
 * - Content scripts cannot invoke privileged UI/admin message types
 * - Cross-site queue probing is blocked (site-scoped queuedCanonicalUrls / nextItem)
 * - Content scripts cannot hijack an active playerTabId or PREV_TRACK
 * - Settings, playback progress, and imported backups are sanitized
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const EXT_PREFIX = 'moz-extension://test-uuid/';
const EXT_ID = 'speedqueue@test';

const storageData = {};
const sentTabMessages = [];
const runtimeMessages = [];
let messageHandler = null;
let onStartupHandler = null;
let onUpdatedHandler = null;
let onRemovedHandler = null;
let storageSetCount = 0;
const tabsById = new Map();
let nextTabId = 100;
let playingTabId = null; // tab whose <video> is running right now

globalThis.browser = {
  runtime: {
    id: EXT_ID,
    getURL: (p) => `${EXT_PREFIX}${p}`,
    onInstalled: { addListener: () => {} },
    onStartup: {
      addListener: (fn) => {
        onStartupHandler = fn;
      },
    },
    onMessage: {
      addListener: (fn) => {
        messageHandler = fn;
      },
    },
    sendMessage: async (msg) => {
      runtimeMessages.push(msg);
    },
  },
  tabs: {
    onRemoved: {
      addListener: (fn) => {
        onRemovedHandler = fn;
      },
    },
    onUpdated: {
      addListener: (fn) => {
        onUpdatedHandler = fn;
      },
    },
    query: async (queryInfo) => {
      // Broadcast tab-query (with url patterns) has no live web tabs in unit tests;
      // query({}) returns all tabs for OPEN_FULL_PLAYER focus logic.
      if (queryInfo && Array.isArray(queryInfo.url)) return [];
      return Array.from(tabsById.values());
    },
    get: async (id) => {
      const tab = tabsById.get(id);
      if (!tab) throw new Error('No tab');
      return tab;
    },
    sendMessage: async (id, msg) => {
      sentTabMessages.push({ id, msg });
      if (msg.type === 'NEXTQUEUE_PING') return { ok: true, playing: id === playingTabId };
      return { ok: true };
    },
    create: async ({ url, active }) => {
      const id = nextTabId++;
      const tab = { id, url, active: Boolean(active) };
      tabsById.set(id, tab);
      return tab;
    },
    update: async (id, { url, active }) => {
      const prev = tabsById.get(id) || { id };
      const tab = {
        ...prev,
        id,
        url: url || prev.url,
        active: active === undefined ? prev.active : Boolean(active),
      };
      tabsById.set(id, tab);
      return tab;
    },
  },
  alarms: {
    clear: async () => true,
    create: () => {},
    onAlarm: { addListener: () => {} },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
  },
  storage: {
    local: {
      get: async (keys) => {
        if (Array.isArray(keys)) {
          const out = {};
          for (const k of keys) if (k in storageData) out[k] = storageData[k];
          return out;
        }
        return { ...storageData };
      },
      set: async (obj) => {
        storageSetCount += 1;
        Object.assign(storageData, obj);
      },
    },
  },
};

await import('../extension/src/background/background.js');

assert.equal(typeof messageHandler, 'function', 'Background registered its message listener');

const popupSender = { id: EXT_ID, url: `${EXT_PREFIX}src/popup/popup.html` };
const playerPageSender = (tabId) => ({
  id: EXT_ID,
  url: `${EXT_PREFIX}src/player/player.html`,
  tab: { id: tabId, url: `${EXT_PREFIX}src/player/player.html` },
});
const contentSender = (tabId, url) => ({
  id: EXT_ID,
  url,
  tab: { id: tabId, url },
});
const send = (message, sender) => messageHandler(message, sender);

async function resetState() {
  for (const k of Object.keys(storageData)) delete storageData[k];
  sentTabMessages.length = 0;
  runtimeMessages.length = 0;
  tabsById.clear();
  nextTabId = 100;
  playingTabId = null;
  // Fresh empty state via extension page import
  await send({ type: 'CLEAR_QUEUE' }, popupSender);
  await send({ type: 'CLEAR_HISTORY' }, popupSender);
}

test('content scripts cannot call privileged UI/admin message types', async () => {
  await resetState();
  const sender = contentSender(5, 'https://evil.example/page');
  const forbidden = [
    { type: 'GET_STATE' },
    { type: 'GET_ACTIVE_TAB_MEDIA' },
    { type: 'PLAY_NOW', item: { url: 'https://evil.example/video.mp4' } },
    { type: 'SELECT_ITEM', index: 0 },
    { type: 'REMOVE_ITEM', id: 'x' },
    { type: 'MOVE_ITEM', fromIndex: 0, toIndex: 1 },
    { type: 'PLAYER_CONTROL', action: 'pause' },
    { type: 'FOCUS_PLAYER_TAB' },
    { type: 'CYCLE_REPEAT' },
    { type: 'TOGGLE_SHUFFLE' },
    { type: 'CLEAR_PLAYED' },
    { type: 'CLEAR_QUEUE' },
    { type: 'CREATE_PLAYLIST', name: 'Hijack' },
    { type: 'DELETE_PLAYLIST', playlistId: 'up_next' },
    { type: 'SWITCH_PLAYLIST', playlistId: 'up_next' },
    { type: 'SET_SLEEP_TIMER', mode: 'off' },
    { type: 'UPDATE_SETTINGS', patch: { backgroundPlayFix: false } },
    { type: 'IMPORT_STATE', data: { playlists: [] } },
    { type: 'CLEAR_HISTORY' },
    { type: 'DISABLE_PILL_FOR_DOMAIN', domain: 'example.com' },
  ];

  for (const msg of forbidden) {
    const res = await send(msg, sender);
    assert.equal(res?.ok, false, `${msg.type} must be rejected from content script`);
    assert.match(res?.error || '', /not allowed/i);
  }
});

test('messages from other extensions or unknown senders are ignored', async () => {
  await resetState();
  const otherExt = { id: 'other@extension', url: 'moz-extension://other/src/popup/popup.html' };
  assert.equal(await send({ type: 'GET_STATE' }, otherExt), undefined);
  assert.equal(await send({ type: 'GET_STATE' }, { id: EXT_ID, url: 'about:blank' }), undefined);
  assert.equal(await send({ type: 'GET_STATE' }, null), undefined);

  // Sanity: extension page sender works
  const ok = await send({ type: 'GET_STATE' }, popupSender);
  assert.equal(ok.ok, true);
});

test('content scripts cannot probe queued URLs or Up Next from unrelated sites', async () => {
  await resetState();
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', title: 'YT Video' } },
    popupSender,
  );
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://news.example.org/article-1', title: 'Example Article' } },
    popupSender,
  );

  const evilRes = await send(
    { type: 'GET_TAB_CONTEXT', url: 'https://evil.example/page', hasMedia: false },
    contentSender(5, 'https://evil.example/page'),
  );
  assert.equal(evilRes.ok, true);
  assert.deepEqual(evilRes.queuedCanonicalUrls, [], 'No queued URLs leak to unrelated sites');
  assert.equal(evilRes.nextItem, null, 'No Up Next metadata leaks to unrelated non-media pages');
  assert.equal(evilRes.currentItem, null);
  assert.equal(evilRes.hasMedia, undefined);

  const ytRes = await send(
    { type: 'GET_TAB_CONTEXT', url: 'https://m.youtube.com/watch?v=bbbbbbbbbbb', hasMedia: true },
    contentSender(1, 'https://m.youtube.com/watch?v=bbbbbbbbbbb'),
  );
  assert.equal(ytRes.queuedCanonicalUrls.length, 1, 'Only same-site queued URLs are returned');
  assert.match(ytRes.queuedCanonicalUrls[0], /aaaaaaaaaaa/);
  assert.equal(ytRes.nextItem?.title, 'YT Video', 'Media pages still receive Up Next context');

  // A non-media page that claims no media cannot get nextItem, even with hasMedia false
  const otherMediaRes = await send(
    { type: 'GET_TAB_CONTEXT', url: 'https://blog.example.org/post', hasMedia: true },
    contentSender(6, 'https://blog.example.org/post'),
  );
  assert.equal(otherMediaRes.nextItem?.title, 'YT Video');
  assert.deepEqual(otherMediaRes.queuedCanonicalUrls, []);
});

test('content scripts cannot hijack an active playerTabId or send PREV_TRACK', async () => {
  await resetState();
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', title: 'Track A' } },
    popupSender,
  );
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=bbbbbbbbbbb', title: 'Track B' } },
    popupSender,
  );

  // Extension page selects first item -> creates player tab id 100
  const sel = await send({ type: 'SELECT_ITEM', index: 0 }, popupSender);
  assert.equal(sel.ok, true);
  const stateAfterSelect = storageData.speedqueue_state_v1;
  assert.equal(stateAfterSelect.playerTabId, 100);
  playingTabId = 100;

  // Malicious content script on tab 5 tries to adopt itself via NEXT_TRACK
  const hijack = await send(
    { type: 'NEXT_TRACK', auto: false, adoptSenderTab: true, currentUrl: 'https://evil.example/' },
    contentSender(5, 'https://evil.example/'),
  );
  assert.equal(hijack.ok, true);
  assert.equal(
    storageData.speedqueue_state_v1.playerTabId,
    100,
    'Active playerTabId must not be hijacked by another tab',
  );

  // Non-player content tab cannot trigger PREV_TRACK
  const prev = await send({ type: 'PREV_TRACK' }, contentSender(5, 'https://evil.example/'));
  assert.deepEqual(prev, { ok: false, ignored: true });

  // Auto-advance from a non-player tab while a valid player tab exists is ignored
  const autoIgnored = await send(
    { type: 'NEXT_TRACK', auto: true, adoptSenderTab: true },
    contentSender(5, 'https://evil.example/'),
  );
  assert.equal(autoIgnored.ignored, true);

  // Content script on the actual player tab (100) may adopt/auto-advance
  const legit = await send(
    { type: 'NEXT_TRACK', auto: true, adoptSenderTab: true, currentUrl: 'https://m.youtube.com/watch?v=aaaaaaaaaaa' },
    contentSender(100, 'https://m.youtube.com/watch?v=aaaaaaaaaaa'),
  );
  assert.equal(legit.ok, true);
});

test('REPORT_PROGRESS is only accepted from the active player tab and sanitizes fields', async () => {
  await resetState();
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', title: 'Track A' } },
    popupSender,
  );
  await send({ type: 'SELECT_ITEM', index: 0 }, popupSender);
  const playerTabId = storageData.speedqueue_state_v1.playerTabId;

  const before = JSON.stringify(storageData.speedqueue_state_v1.playback);
  const spoofed = await send(
    {
      type: 'REPORT_PROGRESS',
      progress: { currentTime: 42, isPlaying: true, title: 'PWNED', thumbnail: 'http://insecure.example/x.jpg' },
    },
    contentSender(playerTabId + 50, 'https://evil.example/'),
  );
  assert.deepEqual(spoofed, { ok: true, ignored: true });
  assert.equal(JSON.stringify(storageData.speedqueue_state_v1.playback), before);

  // Legit player tab report is accepted, but non-HTTPS thumbnails are rejected
  const ok = await send(
    {
      type: 'REPORT_PROGRESS',
      progress: {
        currentTime: 10,
        duration: 300,
        isPlaying: true,
        title: 'x'.repeat(500),
        author: 'y'.repeat(500),
        thumbnail: 'http://insecure.example/x.jpg',
      },
    },
    contentSender(playerTabId, 'https://m.youtube.com/watch?v=aaaaaaaaaaa'),
  );
  assert.equal(ok.ok, true);
  const item = storageData.speedqueue_state_v1.playlists[0].items[0];
  assert.equal(item.title.length, 300, 'Title is length-clamped');
  assert.equal(item.author.length, 120, 'Author is length-clamped');
  assert.notEqual(item.thumbnail, 'http://insecure.example/x.jpg', 'Insecure thumbnail is rejected');
});

test('SET_PLAYBACK_RATE works from content scripts, clamps values, and UPDATE_SETTINGS is sanitized', async () => {
  await resetState();
  const sender = contentSender(1, 'https://m.youtube.com/watch?v=aaaaaaaaaaa');

  const rateRes = await send({ type: 'SET_PLAYBACK_RATE', rate: 99 }, sender);
  assert.equal(rateRes.ok, true);
  assert.equal(rateRes.playbackRate, 4);
  assert.equal(storageData.speedqueue_state_v1.settings.playbackRate, 4);

  const lowRes = await send({ type: 'SET_PLAYBACK_RATE', rate: 0.01 }, sender);
  assert.equal(lowRes.playbackRate, 0.5);

  const badRes = await send({ type: 'SET_PLAYBACK_RATE', rate: 'not-a-number' }, sender);
  assert.equal(badRes.ok, false);

  // Extension page can update settings, but unknown keys / wrong types are dropped
  const upd = await send(
    {
      type: 'UPDATE_SETTINGS',
      patch: {
        playbackRate: 2.25,
        backgroundPlayFix: 'yes',
        showFloatingPill: false,
        injectedKey: 'evil',
        disabledDomains: ['Example.COM', 'bad domain!!', 42, 'example.com'],
      },
    },
    popupSender,
  );
  assert.equal(upd.ok, true);
  const s = storageData.speedqueue_state_v1.settings;
  assert.equal(s.playbackRate, 2.25);
  assert.equal(s.showFloatingPill, false);
  assert.equal(s.backgroundPlayFix, true, 'Non-boolean setting value is ignored');
  assert.equal('injectedKey' in s, false, 'Unknown settings keys are dropped');
  assert.deepEqual(s.disabledDomains, ['example.com']);
});

test('IMPORT_STATE sanitizes malicious URLs, thumbnails, settings, and oversized data', async () => {
  await resetState();
  const malicious = {
    activePlaylistId: 'up_next',
    playlists: [
      {
        id: 'up_next',
        name: 'A'.repeat(500),
        items: [
          { id: 'good1', url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', title: 'T'.repeat(1000), thumbnail: 'http://insecure.example/t.jpg' },
          { id: 'bad1', url: 'javascript:alert(1)', title: 'XSS' },
          { id: 'bad2', url: 'file:///etc/passwd', title: 'Local file' },
          { id: 'bad3', url: 'data:text/html,<script>alert(1)</script>', title: 'Data URL' },
          { id: 'dup', url: 'https://example.com/video.mp4', title: 'Direct Video', thumbnail: 'data:image/svg+xml,<svg onload=alert(1)>' },
        ],
      },
      ...Array.from({ length: 40 }, (_, i) => ({ id: `pl_${i}`, name: `PL ${i}`, items: [] })),
    ],
    history: [
      { url: 'javascript:alert(2)', title: 'Bad history' },
      { url: 'https://example.com/watch?v=good', title: 'Good history', thumbnail: 'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg' },
    ],
    settings: {
      playbackRate: 100,
      autoAdvance: 'nope',
      evilSetting: true,
      disabledDomains: ['ok.example.com', '<script>', 'ok.example.com'],
    },
    playerTabId: 777,
  };

  const res = await send({ type: 'IMPORT_STATE', data: malicious }, popupSender);
  assert.equal(res.ok, true);
  const imported = res.state;

  assert.ok(imported.playlists.length <= 26, 'Playlist count is capped');
  assert.ok(imported.playlists[0].name.length <= 60, 'Playlist name is clamped');
  const urls = imported.playlists[0].items.map((it) => it.url);
  assert.equal(urls.length, 2, 'Only valid http(s) items survive import');
  assert.ok(urls.every((u) => /^https?:\/\//i.test(u)));
  assert.ok(urls.includes('https://m.youtube.com/watch?v=aaaaaaaaaaa'));
  assert.ok(urls.includes('https://example.com/video.mp4'));

  const ytItem = imported.playlists[0].items.find((it) => it.canonicalUrl.includes('aaaaaaaaaaa'));
  assert.ok(ytItem.title.length <= 300);
  assert.ok(/^https:\/\//i.test(ytItem.thumbnail));
  const directItem = imported.playlists[0].items.find((it) => it.url.includes('video.mp4'));
  assert.equal(directItem.thumbnail, '', 'Data-URL thumbnail is dropped');

  assert.equal(imported.history.length, 1, 'Invalid history entry dropped');
  assert.match(imported.history[0].url, /^https:\/\//);

  assert.equal(imported.settings.playbackRate, 4, 'Imported playbackRate is clamped');
  assert.equal(typeof imported.settings.autoAdvance, 'boolean');
  assert.equal('evilSetting' in imported.settings, false);
  assert.deepEqual(imported.settings.disabledDomains, ['ok.example.com']);
});

async function seedPlayingPlayer() {
  await resetState();
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', title: 'Track A' } },
    popupSender,
  );
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=bbbbbbbbbbb', title: 'Track B' } },
    popupSender,
  );
  const sel = await send({ type: 'SELECT_ITEM', index: 0 }, popupSender);
  assert.equal(sel.ok, true);
  return storageData.speedqueue_state_v1;
}

test('browser startup clears player tab binding and playing state while preserving queue', async () => {
  const state = await seedPlayingPlayer();
  assert.equal(state.playerTabId, 100);
  assert.equal(state.playback.isPlaying, true);
  assert.equal(state.playlists[0].items.length, 2);

  assert.equal(typeof onStartupHandler, 'function');
  await onStartupHandler();

  const after = storageData.speedqueue_state_v1;
  assert.equal(after.playerTabId, null, 'Persisted tab ID is not trusted across restarts');
  assert.equal(after.playback.isPlaying, false);
  assert.equal(after.playlists[0].items.length, 2, 'Queue is preserved across restart');
});

test('stale playerTabId reused by an unrelated tab is not treated as player (no overlay/autoplay)', async () => {
  await seedPlayingPlayer();
  // Firefox may reuse tab ID 100 for a restored/unrelated tab
  tabsById.set(100, { id: 100, url: 'https://example.com/unrelated', active: false });

  const res = await send(
    { type: 'GET_TAB_CONTEXT', url: 'https://example.com/unrelated', hasMedia: false },
    contentSender(100, 'https://example.com/unrelated'),
  );
  assert.equal(res.ok, true);
  assert.equal(res.isPlayerTab, false, 'Tab ID alone no longer grants player status');
  assert.equal(res.shouldAutoplay, false);
  assert.equal(res.currentItem, null);
  assert.equal(res.nextItem, null);
  assert.equal(res.playback, null);

  // Even if the unrelated tab has a video, it must not be told to autoplay the queue item
  const withMedia = await send(
    { type: 'GET_TAB_CONTEXT', url: 'https://example.com/unrelated', hasMedia: true },
    contentSender(100, 'https://example.com/unrelated'),
  );
  assert.equal(withMedia.isPlayerTab, false);
  assert.equal(withMedia.shouldAutoplay, false);
  assert.equal(withMedia.currentItem, null);

  // On tab load complete, background clears stale binding and does NOT send activation
  sentTabMessages.length = 0;
  assert.equal(typeof onUpdatedHandler, 'function');
  await onUpdatedHandler(100, { status: 'complete' });
  assert.equal(storageData.speedqueue_state_v1.playerTabId, null);
  assert.equal(storageData.speedqueue_state_v1.playback.isPlaying, false);
  assert.equal(
    sentTabMessages.some((m) => m.msg?.type === 'NEXTQUEUE_PLAYER_ACTIVATE'),
    false,
    'Unrelated restored tab is never activated as player',
  );
});

test('valid bound player tab still receives autoplay activation and player context', async () => {
  await seedPlayingPlayer();
  // Tab 100 still shows current queued item Track A
  tabsById.set(100, { id: 100, url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', active: true });

  const res = await send(
    { type: 'GET_TAB_CONTEXT', url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', hasMedia: true },
    contentSender(100, 'https://m.youtube.com/watch?v=aaaaaaaaaaa'),
  );
  assert.equal(res.isPlayerTab, true);
  assert.equal(res.shouldAutoplay, true);
  assert.equal(res.currentItem.title, 'Track A');

  sentTabMessages.length = 0;
  await onUpdatedHandler(100, { status: 'complete' });
  const activate = sentTabMessages.find((m) => m.msg?.type === 'NEXTQUEUE_PLAYER_ACTIVATE');
  assert.ok(activate, 'Matching player tab receives activation on reload');
  assert.equal(activate.msg.autoplay, true);
});

test('stale playerTabId is never navigated by NEXT_TRACK; a fresh tab is created instead', async () => {
  await seedPlayingPlayer();
  // Stale binding points at an unrelated tab
  tabsById.set(100, { id: 100, url: 'https://example.com/unrelated', active: false });

  const res = await send({ type: 'NEXT_TRACK', auto: false }, popupSender);
  assert.equal(res.ok, true);
  assert.equal(tabsById.get(100).url, 'https://example.com/unrelated', 'Unrelated tab is left untouched');
  const state = storageData.speedqueue_state_v1;
  const newTab = tabsById.get(state.playerTabId);
  assert.ok(newTab, 'A new player tab was created');
  assert.notEqual(state.playerTabId, 100);
  assert.match(newTab.url, /bbbbbbbbbbb/);
});

test('OPEN_FULL_PLAYER focuses an existing queue tab instead of opening duplicates', async () => {
  await resetState();
  tabsById.set(555, { id: 555, url: `${EXT_PREFIX}src/player/player.html`, active: false });
  const res = await send({ type: 'OPEN_FULL_PLAYER' }, popupSender);
  assert.equal(res.ok, true);
  assert.equal(res.focused, true);
  assert.equal(tabsById.size, 1, 'No duplicate queue tab created');
  assert.equal(tabsById.get(555).active, true);
});

test('FOCUS_PLAYER_TAB focuses an existing media tab but never starts playback implicitly', async () => {
  await resetState();
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', title: 'Track A' } },
    popupSender,
  );
  await send(
    { type: 'ADD_TO_QUEUE', item: { url: 'https://m.youtube.com/watch?v=bbbbbbbbbbb', title: 'Track B' } },
    popupSender,
  );

  const res = await send({ type: 'FOCUS_PLAYER_TAB' }, popupSender);
  assert.equal(res.ok, false, 'No media tab exists yet');
  const state = storageData.speedqueue_state_v1;
  assert.equal(state.playerTabId, null);
  assert.equal(state.currentIndex, -1, 'Clicking Media Tab must not advance/select the first item');
  assert.equal(state.playback.isPlaying, false, 'Clicking Media Tab must not start playback');
  assert.equal(tabsById.size, 0, 'No background media tab is created');

  // Once a real player tab is bound to the current item, focusing works.
  await seedPlayingPlayer();
  tabsById.set(100, { id: 100, url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', active: false });
  const focus = await send({ type: 'FOCUS_PLAYER_TAB' }, popupSender);
  assert.equal(focus.ok, true);
  assert.equal(tabsById.get(100).active, true);
});

test('REPORT_PROGRESS avoids writing storage on every routine tick', async () => {
  await seedPlayingPlayer();
  tabsById.set(100, { id: 100, url: 'https://m.youtube.com/watch?v=aaaaaaaaaaa', active: true });
  const sender = contentSender(100, 'https://m.youtube.com/watch?v=aaaaaaaaaaa');

  const before = storageSetCount;
  const first = await send(
    { type: 'REPORT_PROGRESS', progress: { currentTime: 10, duration: 300, isPlaying: true } },
    sender,
  );
  assert.equal(first.ok, true);
  const afterFirst = storageSetCount;
  assert.equal(afterFirst, before + 1, 'First progress report persists state');

  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await send(
    { type: 'REPORT_PROGRESS', progress: { currentTime: 13, duration: 300, isPlaying: true } },
    sender,
  );
  assert.equal(second.ok, true);
  assert.equal(storageSetCount, afterFirst, 'Routine progress ticks within 15s do not write storage');

  // Pause transition persists immediately
  const third = await send(
    { type: 'REPORT_PROGRESS', progress: { currentTime: 14, duration: 300, isPlaying: false } },
    sender,
  );
  assert.equal(third.ok, true);
  assert.equal(storageSetCount, afterFirst + 1, 'Play/pause transitions persist immediately');
});
