/**
 * Live-site integration test for SpeedQueue against REAL m.youtube.com.
 *
 * Why this exists:
 * Hand-written mock YouTube pages cannot reproduce YouTube's real SPA router, Trusted
 * Types CSP, recommendation renderers, or video element lifecycle. This harness loads
 * the real scripts (page-world.js injected at document_start, media-bridge.js injected at
 * document_idle) plus the REAL background.js logic running in Node with mocked browser
 * APIs, and drives live m.youtube.com with a mobile viewport.
 *
 * Run with: npm run test:live
 * Requires network access to m.youtube.com and Chrome/Edge installed.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = path.resolve('.');
const EXT_DIR = path.join(ROOT, 'extension');
const PAGE_WORLD_SRC = fs.readFileSync(path.join(EXT_DIR, 'src/content/page-world.js'), 'utf8');
const MEDIA_BRIDGE_SRC = fs.readFileSync(path.join(EXT_DIR, 'src/content/media-bridge.js'), 'utf8');

const VIDEO_A = process.env.LIVE_VIDEO_A || 'dQw4w9WgXcQ';
const VIDEO_B = process.env.LIVE_VIDEO_B || '9bZkp7q19f0';
const EXT_ID = 'speedqueue@live-test';
const EXT_PREFIX = 'moz-extension://speedqueue-live/';

function findBrowserExecutable() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const executablePath = findBrowserExecutable();
if (!executablePath) {
  console.error('No Chrome/Edge executable found for live tests.');
  process.exit(1);
}

// =============================================================================
// In-Node mock browser for the REAL background.js
// =============================================================================
const storageData = {};
const tabsById = new Map();
const createdTabs = [];
const updatedTabs = [];
const sentTabMessages = [];
let nextTabId = 100;
let livePage = null;
let messageHandler = null;

function liveTab() {
  const url = livePage ? livePage.url() : `https://m.youtube.com/watch?v=${VIDEO_A}`;
  return { id: 1, url, title: 'YouTube', active: true };
}

globalThis.browser = {
  runtime: {
    id: EXT_ID,
    getURL: (p) => `${EXT_PREFIX}${p}`,
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onMessage: {
      addListener: (fn) => {
        messageHandler = fn;
      },
    },
    sendMessage: async () => {},
  },
  tabs: {
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    query: async (queryInfo) => {
      const tabs = [liveTab(), ...Array.from(tabsById.values())];
      if (queryInfo && Array.isArray(queryInfo.url)) {
        return tabs.filter((t) => /^https?:\/\//i.test(t.url || ''));
      }
      return tabs;
    },
    get: async (id) => {
      if (id === 1) return liveTab();
      const tab = tabsById.get(id);
      if (!tab) throw new Error('No tab');
      return { ...tab };
    },
    sendMessage: async (id, msg) => {
      sentTabMessages.push({ id, msg });
      if (id === 1 && livePage) {
        try {
          await livePage.evaluate((m) => window.__dispatchBgMessage(m), msg);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      }
      return { ok: true };
    },
    create: async ({ url, active }) => {
      const id = nextTabId++;
      const tab = { id, url, active: Boolean(active) };
      tabsById.set(id, tab);
      createdTabs.push(tab);
      return { ...tab };
    },
    update: async (id, { url, active }) => {
      const prev = tabsById.get(id) || { id };
      const tab = {
        ...prev,
        id,
        url: url || prev.url,
        active: active === undefined ? prev.active : Boolean(active),
      };
      if (id !== 1) tabsById.set(id, tab);
      updatedTabs.push(tab);
      return { ...tab };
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
        Object.assign(storageData, obj);
      },
    },
  },
};

await import('../extension/src/background/background.js');
assert.equal(typeof messageHandler, 'function', 'Background message handler registered');

const extensionSender = { id: EXT_ID, url: `${EXT_PREFIX}src/popup/popup.html` };
const contentSender = () => {
  const url = livePage.url();
  return { id: EXT_ID, url, tab: { id: 1, url } };
};
const sendAsExtension = async (msg) => {
  const res = await messageHandler(msg, extensionSender);
  if (res === undefined) return { ok: false };
  return res;
};
const sendAsContent = async (msg) => {
  const res = await messageHandler(msg, contentSender());
  if (res === undefined) return { ok: false };
  return res;
};
const getState = () => storageData.speedqueue_state_v1;

// =============================================================================
// Launch real Chromium and open live m.youtube.com
// =============================================================================
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required'],
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  bypassCSP: true, // test-only: real extension injection is privileged and bypasses page CSP
  userAgent:
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
});
const page = await context.newPage();
livePage = page;

const pageErrors = [];
const ourScriptErrors = [];
page.on('pageerror', (err) => {
  pageErrors.push(err.message);
  if (/nextqueue|page-world|media-bridge|speedqueue/i.test(`${err.message}\n${err.stack || ''}`)) {
    ourScriptErrors.push(err.message);
  }
});

await page.exposeFunction('__liveSendMessage', async (msg) => {
  const res = await messageHandler(msg, contentSender());
  return res === undefined ? { ok: false } : res;
});

await page.addInitScript(() => {
  window.__closedShadowRoots = new WeakMap();
  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function patchedAttachShadow(init) {
    const root = origAttachShadow.call(this, init);
    window.__closedShadowRoots.set(this, root);
    return root;
  };

  const runtimeListeners = [];
  window.__dispatchBgMessage = async (msg) => {
    for (const fn of runtimeListeners) {
      const out = await fn(msg);
      if (out !== undefined) return out;
    }
    return undefined;
  };

  window.__lastSpaStrategy = null;
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (
      data &&
      data.channel === '__nextqueue_bridge_v1__' &&
      data.from === 'page' &&
      data.type === 'SPA_NAVIGATE_RESULT'
    ) {
      window.__lastSpaStrategy = data.strategy;
    }
  });

  window.browser = {
    runtime: {
      id: 'speedqueue@live-test',
      sendMessage: (msg) => window.__liveSendMessage(msg),
      onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
      getURL: (p) => `moz-extension://speedqueue-live/${p}`,
    },
  };
});

const results = [];
function ok(name, detail = '') {
  results.push(`PASS  ${name}${detail ? ` — ${detail}` : ''}`);
  console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
}

let failed = false;
try {
  console.log(`\nLive SpeedQueue test against real m.youtube.com`);
  console.log(`  Video A: ${VIDEO_A}\n  Video B: ${VIDEO_B}\n`);

  await page.addInitScript({ content: PAGE_WORLD_SRC });
  await page.goto(`https://m.youtube.com/watch?v=${VIDEO_A}`, {
    waitUntil: 'domcontentloaded',
    timeout: 45000,
  });

  await page.waitForSelector('#movie_player video, .html5-video-player video', { timeout: 20000 });
  await page.waitForTimeout(4500);

  const initial = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    recs: document.querySelectorAll(
      'ytm-compact-video-renderer, ytm-video-with-context-renderer, ytm-video-renderer',
    ).length,
    hasVideo: Boolean(document.querySelector('video')),
  }));
  assert.ok(initial.hasVideo, 'Live YouTube video element exists');
  assert.ok(initial.recs >= 3, `Live YouTube page has suggested videos (got ${initial.recs})`);
  ok('live YouTube loads with suggested videos', `${initial.recs} renderers`);

  // Inject the isolated-world bridge at "document_idle" (after page load, like the extension)
  await page.addScriptTag({ content: MEDIA_BRIDGE_SRC });

  await page.waitForFunction(
    () => {
      const count = document.querySelectorAll('.nq-thumb-btn').length;
      const pill = document.getElementById('nextqueue-floating-pill-host');
      return count > 0 && Boolean(pill) && Boolean(window.__closedShadowRoots.get(pill));
    },
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(800);

  const injected = await page.evaluate(() => {
    const pill = document.getElementById('nextqueue-floating-pill-host');
    const root = pill ? window.__closedShadowRoots.get(pill) : null;
    const add = root ? root.getElementById('nq-add') : null;
    const q = root ? root.getElementById('nq-queue') : null;
    return {
      thumbs: document.querySelectorAll('.nq-thumb-btn').length,
      inPlayer: document.querySelectorAll('#player-container-id .nq-thumb-btn, #movie_player .nq-thumb-btn').length,
      pillExists: Boolean(root),
      pillClosed: Boolean(pill) && pill.shadowRoot === null,
      pillButtons: root ? Array.from(root.querySelectorAll('button')).map((b) => b.id) : [],
      addShown: add ? add.style.display !== 'none' : null,
      addLabel: add ? add.textContent : '',
      queueLabel: q ? q.firstElementChild?.textContent || '' : '',
    };
  });
  assert.ok(injected.thumbs > 0, 'Thumbnail + buttons injected on live YouTube cards');
  assert.equal(injected.inPlayer, 0, 'No + button injected inside the live player');
  assert.equal(injected.pillClosed, true, 'Live pill uses closed Shadow DOM');
  assert.equal(injected.addShown, true, 'Non-player pill shows separate + Page button');
  assert.equal(injected.addLabel, '+ Page');
  assert.equal(injected.queueLabel, 'Queue', 'Main Queue button is always present on non-player pages');
  ok('thumbnail + buttons & closed-shadow pill injected', `${injected.thumbs} buttons`);

  // Queue Video A (current page), adopt tab 1 as player, then queue Video B as Play Next
  const extractA = await page.evaluate(() => window.__dispatchBgMessage({ type: 'NEXTQUEUE_EXTRACT_MEDIA' }));
  assert.equal(extractA.ok, true);
  const itemA = extractA.media;
  assert.match(itemA.url, new RegExp(VIDEO_A));

  let res = await sendAsExtension({ type: 'ADD_TO_QUEUE', item: itemA });
  assert.equal(res.ok, true, 'ADD_TO_QUEUE A succeeds');
  res = await sendAsExtension({
    type: 'PLAY_NOW',
    item: itemA,
    adoptTabId: 1,
    focusTab: false,
  });
  assert.equal(res.ok, true, 'PLAY_NOW adopt succeeds');
  assert.equal(getState().playerTabId, 1, 'Live tab 1 adopted as player tab');

  res = await sendAsExtension({
    type: 'ADD_TO_QUEUE',
    item: {
      url: `https://m.youtube.com/watch?v=${VIDEO_B}`,
      title: 'PSY - GANGNAM STYLE',
      author: 'officialpsy',
    },
  });
  assert.equal(res.ok, true);
  assert.equal(getState().playlists[0].items.length, 2);

  await page.waitForTimeout(1200);
  const beforeTransition = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    recs: document.querySelectorAll(
      'ytm-compact-video-renderer, ytm-video-with-context-renderer, ytm-video-renderer',
    ).length,
    tapOverlay: Boolean(document.getElementById('nextqueue-tap-overlay')),
    countdown: Boolean(document.getElementById('nextqueue-upnext-countdown')),
  }));
  assert.equal(beforeTransition.tapOverlay, false, 'No stray tap-to-play overlay while playing correctly');
  ok('real background + content script queue setup works', `queue=${getState().playlists[0].items.length}, recs=${beforeTransition.recs}`);

  // Trigger a real queued transition through the actual background NEXT_TRACK path
  console.log('\n  Triggering NEXT_TRACK to Video B through real background SPA path...');
  const nextRes = await sendAsContent({ type: 'NEXT_TRACK', auto: false });
  assert.equal(nextRes.ok, true, 'NEXT_TRACK handled');
  assert.equal(nextRes.item.url.includes(VIDEO_B), true, 'Background advanced to Video B');

  await page.waitForFunction(
    (id) => location.href.includes(id),
    VIDEO_B,
    { timeout: 10000 },
  );

  // Wait for YouTube's own metadata to update (the old loadVideoById fallback never did this)
  await page.waitForFunction(
    (oldTitle) => document.title !== oldTitle && /PSY|GANGNAM/i.test(document.title),
    beforeTransition.title,
    { timeout: 15000 },
  ).catch(async () => {
    const dbg = await page.evaluate(() => ({ title: document.title, body: document.body.innerText.slice(0, 200) }));
    throw new Error(`YouTube page metadata did not update after SPA switch: ${JSON.stringify(dbg)}`);
  });
  await page.waitForTimeout(1800);

  const afterTransition = await page.evaluate(() => {
    const video = document.querySelector('video');
    const recs = document.querySelectorAll(
      'ytm-compact-video-renderer, ytm-video-with-context-renderer, ytm-video-renderer',
    ).length;
    const watchLinks = Array.from(document.querySelectorAll('a[href*="watch?v="]')).filter((a) =>
      (a.getAttribute('href') || '').startsWith('/watch'),
    ).length;
    const pill = document.getElementById('nextqueue-floating-pill-host');
    const root = pill ? window.__closedShadowRoots.get(pill) : null;
    const queueBtn = root ? root.getElementById('nq-queue') : null;
    return {
      url: location.href,
      title: document.title,
      recs,
      watchLinks,
      videoPaused: video ? video.paused : null,
      videoTime: video ? video.currentTime : 0,
      hasVideo: Boolean(video),
      spaStrategy: window.__lastSpaStrategy,
      thumbs: document.querySelectorAll('.nq-thumb-btn').length,
      tapOverlay: Boolean(document.getElementById('nextqueue-tap-overlay')),
      pillExists: Boolean(root),
      queueLabel: queueBtn ? queueBtn.textContent : '',
    };
  });

  assert.match(afterTransition.url, new RegExp(VIDEO_B), 'URL switched to Video B');
  assert.match(afterTransition.title, /PSY|GANGNAM/i, 'YouTube metadata updated to Video B');
  assert.ok(afterTransition.recs >= 3, `Suggested videos remain populated after SPA switch (got ${afterTransition.recs})`);
  assert.ok(afterTransition.watchLinks >= 3, 'Suggested video links remain in DOM');
  assert.equal(afterTransition.spaStrategy, 'anchor-click', 'SPA transition used YouTube native router (anchor-click)');
  assert.equal(afterTransition.hasVideo, true, 'Video element still present');
  assert.equal(afterTransition.videoPaused, false, 'Video is playing after transition');
  assert.equal(afterTransition.tapOverlay, false, 'No stray tap-to-play overlay after transition');
  assert.ok(afterTransition.thumbs > 0, 'Thumbnail + buttons still injected on new page cards');
  ok(
    'YouTube SPA switch keeps metadata & suggested videos',
    `strategy=${afterTransition.spaStrategy}, recs=${afterTransition.recs}, title="${afterTransition.title.slice(0, 40)}…"`,
  );

  // Make sure the content script has refreshed into player context after the SPA switch
  await page.waitForFunction(
    () => {
      const pill = document.getElementById('nextqueue-floating-pill-host');
      const root = pill ? window.__closedShadowRoots.get(pill) : null;
      const btn = root ? root.getElementById('nq-queue') : null;
      return Boolean(btn) && btn.firstElementChild?.textContent === 'Queue';
    },
    null,
    { timeout: 8000 },
  );

  const playerState = await page.evaluate(() => {
    const pill = document.getElementById('nextqueue-floating-pill-host');
    const root = window.__closedShadowRoots.get(pill);
    const qbtn = root.getElementById('nq-queue');
    const rect = qbtn.getBoundingClientRect();
    window.__queueBtnProbe = qbtn;
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      label: qbtn.textContent,
    };
  });
  assert.match(playerState.label, /Queue/);

  // Test 1: trusted click on Queue opens the full queue page
  const createdBefore = createdTabs.length;
  await page.mouse.click(playerState.x, playerState.y);
  await page.waitForTimeout(350);
  assert.equal(createdTabs.length, createdBefore + 1, 'Queue button opens a full queue tab');
  assert.match(createdTabs[createdTabs.length - 1].url, /src\/player\/player\.html$/);
  const firstPlayerTabId = createdTabs[createdTabs.length - 1].id;
  ok('Queue button opens the full queue player tab');

  // Test 2: clicking again focuses the existing queue tab (no duplicate tabs)
  const updatesBefore = updatedTabs.length;
  await page.mouse.click(playerState.x, playerState.y);
  await page.waitForTimeout(350);
  assert.equal(createdTabs.length, createdBefore + 1, 'Second click does not open a duplicate queue tab');
  const focusUpdate = updatedTabs.slice(updatesBefore).find((t) => t.id === firstPlayerTabId);
  assert.ok(focusUpdate && focusUpdate.active === true, 'Second click focuses existing queue tab');
  ok('Queue button reuses/focuses existing queue tab');

  // Test 3: mid-tap state sync does not break the button
  const midTap = await page.evaluate(async () => {
    const pill = document.getElementById('nextqueue-floating-pill-host');
    const root = window.__closedShadowRoots.get(pill);
    const btn = root.getElementById('nq-queue');
    window.__midTapBtn = btn;
    const rect = btn.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  const createdBeforeMidTap = createdTabs.length;
  const updatesBeforeMidTap = updatedTabs.length;
  await page.mouse.move(midTap.x, midTap.y);
  await page.mouse.down();
  // Simulate background tab sync arriving mid-tap (this used to replace the button DOM)
  await page.evaluate(() => window.__dispatchBgMessage({ type: 'NEXTQUEUE_TAB_SYNC', isPlayerTab: true, queuedCanonicalUrls: [], remainingCount: 1, hasPrev: false, settings: {} }));
  await page.mouse.up();
  await page.waitForTimeout(350);
  const midTapResult = await page.evaluate(() => {
    const pill = document.getElementById('nextqueue-floating-pill-host');
    const root = window.__closedShadowRoots.get(pill);
    return { sameNode: root.getElementById('nq-queue') === window.__midTapBtn };
  });
  assert.equal(midTapResult.sameNode, true, 'Pill button DOM remains stable across state sync');
  assert.ok(
    createdTabs.length > createdBeforeMidTap || updatedTabs.length > updatesBeforeMidTap,
    'Queue tap still triggers open/focus when a sync arrives mid-tap',
  );
  ok('Queue button survives a mid-tap state sync');

  // Test 4: opening the queue page itself (if we open a real tab) is covered by mock tab tracking;
  // the live focus is YouTube-specific behavior. Verify no unexpected overlays remain.
  const strayOverlays = await page.evaluate(() => ({
    tap: Boolean(document.getElementById('nextqueue-tap-overlay')),
    countdown: Boolean(document.getElementById('nextqueue-upnext-countdown')),
    pill: Boolean(document.getElementById('nextqueue-floating-pill-host')),
  }));
  assert.equal(strayOverlays.tap, false, 'No stray tap overlay on live page');
  ok('no stray overlays after live interactions');

  console.log('\n  Console/page errors from our scripts:');
  if (ourScriptErrors.length) {
    console.log(ourScriptErrors.map((e) => `    ${e}`).join('\n'));
  } else {
    console.log('    (none)');
  }
  if (pageErrors.length) {
    console.log(`    (note: page reported ${pageErrors.length} unrelated errors, e.g. YouTube ads/CORS)`);
  }
  assert.deepEqual(ourScriptErrors, [], 'No page errors originating from SpeedQueue scripts');

  console.log('\nLIVE TEST PASSED\n');
} catch (err) {
  failed = true;
  console.error('\nLIVE TEST FAILED:', err?.stack || err);
  try {
    await page.screenshot({ path: path.join(ROOT, 'live-test-failure.png'), fullPage: false });
    console.error('Saved screenshot: live-test-failure.png');
  } catch {
    // ignore
  }
  process.exitCode = 1;
} finally {
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
}

if (!failed) {
  console.log(results.join('\n'));
}
