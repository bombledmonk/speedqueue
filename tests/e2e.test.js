/**
 * End-to-End Mobile Browser Verification Suite for SpeedQueue (Playwright + Real DOM/CSS/Shadow DOM).
 *
 * Tests real extension scripts (page-world.js, media-bridge.js, popup.html/js, player.html/js)
 * inside a headless Chromium mobile viewport (390x844) against a realistic m.youtube.com harness:
 *  1. Sticky player z-index / stacking test: scrolling thumbnail `+` buttons stay BEHIND playing video
 *  2. Thumbnail `+` button sizing (48x48), 1-tap add, inline Play Next toast, and DOM recycling safety
 *  3. One-tap 2x toggle + faster stepper (2.25x..4x) + anti-clamping resistance
 *  4. YouTube ad (.ad-showing) guard: ads never trigger Up Next countdown or premature skipping
 *  5. YouTube-style "Up Next in 5s" countdown, Cancel, auto-advance without pausing, double-skip lock
 *  6. Screen-off (Document.hidden = true) Background Play Fix + background loadVideoById SPA transition
 *  7. Mobile Popup & Player UI full interactive smoke test (zero console/page errors)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

import {
  addToQueue,
  advanceNext,
  createInitialState,
  createPlaylist,
  getActivePlaylist,
  getCurrentItem,
  getRemainingCount,
  moveItem,
  peekNextItem,
  playNext,
  removeItem,
  selectItem,
  switchPlaylist,
  updateSettings,
} from '../extension/src/shared/queue-store.js';

const ROOT = path.resolve('.');
const EXT_DIR = path.join(ROOT, 'extension');
const PAGE_WORLD_SRC = fs.readFileSync(path.join(EXT_DIR, 'src/content/page-world.js'), 'utf8');
const MEDIA_BRIDGE_SRC = fs.readFileSync(path.join(EXT_DIR, 'src/content/media-bridge.js'), 'utf8');

function findBrowserExecutable() {
  const shells = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const candidates = [
    process.env.CHROME_BIN,
    ...(process.env.LOCALAPPDATA && fs.existsSync(shells) ? fs.readdirSync(shells) : [])
      .filter((d) => d.startsWith('chromium_headless_shell'))
      .map((d) => path.join(shells, d, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe')),
    '/usr/bin/google-chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json',
};

function startExtensionStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(EXT_DIR, safePath);
      if (!fullPath.startsWith(EXT_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function buildMockMobileYouTubeHtml() {
  // 1x1 transparent PNG data URI (sized by CSS on thumbnails)
  const px = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Start Video - YouTube</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #0f0f0f; color: #fff; font-family: system-ui, sans-serif; padding-top: 220px; min-height: 2000px; }
    /* Mirrors m.youtube.com sticky/fixed player with low z-index (z-index: 4) */
    #player-container-id {
      position: fixed; top: 0; left: 0; right: 0; height: 220px;
      background: #000; z-index: 4;
    }
    #movie_player { width: 100%; height: 100%; position: relative; }
    video { width: 100%; height: 100%; background: #111; }
    .feed { padding: 12px; display: flex; flex-direction: column; gap: 16px; }
    ytm-video-with-context-renderer { display: block; }
    .media-item-thumbnail-container {
      display: block; width: 100%; height: 200px; background: #222; position: relative; overflow: hidden;
    }
    .media-item-thumbnail-container img { width: 100%; height: 100%; object-fit: cover; display: block; }
    h3.media-item-headline { font-size: 15px; margin-top: 6px; }
  </style>
</head>
<body>
  <ytm-app>
    <div id="player-container-id" class="player-container">
      <div id="movie_player" class="html5-video-player">
        <video id="main-video" playsinline></video>
      </div>
    </div>

    <div class="feed">
      <ytm-video-with-context-renderer id="card-1">
        <a id="link-1" class="media-item-thumbnail-container" href="https://m.youtube.com/watch?v=videoOne111">
          <img src="${px}" alt="Video One Thumbnail" />
        </a>
        <h3 class="media-item-headline">First Queued Video</h3>
      </ytm-video-with-context-renderer>

      <ytm-video-with-context-renderer id="card-2">
        <a id="link-2" class="media-item-thumbnail-container" href="https://m.youtube.com/watch?v=videoTwo222">
          <img src="${px}" alt="Video Two Thumbnail" />
        </a>
        <h3 class="media-item-headline">Second Queued Video</h3>
      </ytm-video-with-context-renderer>

      <ytm-video-with-context-renderer id="card-3">
        <a id="link-3" class="media-item-thumbnail-container" href="https://m.youtube.com/watch?v=videoThr333">
          <img src="${px}" alt="Video Three Thumbnail" />
        </a>
        <h3 class="media-item-headline">Third Queued Video</h3>
      </ytm-video-with-context-renderer>
    </div>
  </ytm-app>
</body>
</html>`;
}

const executablePath = findBrowserExecutable();

async function clickClosedShadowButton(page, hostSelector, text) {
  const point = await page.evaluate(
    ({ hostSelector: sel, text: label }) => {
      const host = document.querySelector(sel);
      const root = host && window.__closedShadowRoots?.get(host);
      if (!root) return null;
      const btn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent === label);
      if (!btn) return null;
      const rect = btn.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    { hostSelector, text },
  );
  assert.ok(point, `Expected trusted-click target button "${text}" inside ${hostSelector}`);
  await page.mouse.click(point.x, point.y);
}

async function clickClosedShadowId(page, hostSelector, elementId) {
  const point = await page.evaluate(
    ({ hostSelector: sel, id }) => {
      const host = document.querySelector(sel);
      const root = host && window.__closedShadowRoots?.get(host);
      if (!root) return null;
      const btn = root.getElementById(id);
      if (!btn) return null;
      const rect = btn.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    { hostSelector, id: elementId },
  );
  assert.ok(point, `Expected trusted-click target #${elementId} inside ${hostSelector}`);
  await page.mouse.click(point.x, point.y);
}

test('E2E Mobile Browser Suite: UI, Stacking, Speed, Ads, Transitions & Screen-Off', { skip: !executablePath }, async (t) => {
  const { server, baseUrl } = await startExtensionStaticServer();
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });

  t.after(async () => {
    await browser.close();
    server.close();
  });

  // Shared in-memory backend powered by the real queue-store.js state machine
  let state = createInitialState();
  const dispatchedMessages = [];

  function handleExtensionMessage(msg, tabUrl) {
    dispatchedMessages.push(msg);
    switch (msg.type) {
      case 'GET_STATE':
        return { ok: true, state };
      case 'GET_ACTIVE_TAB_MEDIA':
        return {
          ok: true,
          tabId: 1,
          media: {
            url: tabUrl || 'https://m.youtube.com/watch?v=startVid000',
            title: 'Start Video',
            author: 'Test Channel',
            thumbnail: '',
            duration: 120,
          },
        };
      case 'GET_TAB_CONTEXT': {
        const pl = getActivePlaylist(state);
        const nextItem = peekNextItem(state, msg.url || tabUrl);
        return {
          ok: true,
          isPlayerTab: state.playerTabId === 1,
          isBoundTab: state.playerTabId === 1,
          shouldAutoplay: state.playerTabId === 1 && state.playback.isPlaying,
          inQueue: false,
          queuedCanonicalUrls: pl.items.map((i) => i.canonicalUrl),
          remainingCount: getRemainingCount(state),
          currentItem: getCurrentItem(state),
          nextItem,
          hasNext: Boolean(nextItem),
          hasPrev: pl.items.length > 1,
          settings: state.settings,
          playback: state.playback,
          sleepTimer: state.sleepTimer,
        };
      }
      case 'ADD_TO_QUEUE': {
        const res = addToQueue(state, msg.item);
        return { ok: true, ...res, state };
      }
      case 'PLAY_NEXT': {
        const res = playNext(state, msg.item);
        return { ok: true, ...res, state };
      }
      case 'SELECT_ITEM': {
        const item = selectItem(state, { id: msg.id, index: msg.index });
        state.playerTabId = 1;
        return { ok: Boolean(item), item, state };
      }
      case 'REMOVE_ITEM': {
        const res = removeItem(state, msg.id);
        return { ok: true, ...res, state };
      }
      case 'MOVE_ITEM': {
        const moved = moveItem(state, msg.fromIndex, msg.toIndex);
        return { ok: moved, state };
      }
      case 'CAN_ADVANCE':
        return { ok: true, allowed: true, nextItem: peekNextItem(state, msg.url), sleepAtEnd: false };
      case 'NEXT_TRACK': {
        const res = advanceNext(state, { auto: Boolean(msg.auto), pageUrl: msg.currentUrl });
        return { ok: true, advanced: Boolean(res.item), ...res, state };
      }
      case 'UPDATE_SETTINGS': {
        updateSettings(state, msg.patch);
        return { ok: true, settings: state.settings, state };
      }
      case 'SET_PLAYBACK_RATE': {
        state.settings.playbackRate = msg.rate;
        return { ok: true, playbackRate: msg.rate, state };
      }
      case 'CREATE_PLAYLIST': {
        const pl = createPlaylist(state, msg.name);
        return { ok: Boolean(pl), playlist: pl, state };
      }
      case 'SWITCH_PLAYLIST': {
        const ok = switchPlaylist(state, msg.playlistId);
        return { ok, state };
      }
      case 'REPORT_PROGRESS':
        return { ok: true };
      default:
        return { ok: true, state };
    }
  }

  // =========================================================================
  // SUBTEST 1: Mobile YouTube Feed, Stacking, 48x48 `+`, Speed, Ads, Screen-Off
  // =========================================================================
  await t.test('m.youtube.com harness: stacking, 48x48 +, recycling, 2x..4x speed, ad guard, countdown, screen-off SPA', async () => {
    state = createInitialState();
    // The controls built into the page are covered by tests/firefox; this is the floating version.
    updateSettings(state, { controlsPlacement: 'floating' });
    dispatchedMessages.length = 0;

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();

    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // Serve realistic m.youtube.com page via route interception so location.hostname === 'm.youtube.com'
    await page.route('https://m.youtube.com/**', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: buildMockMobileYouTubeHtml(),
      });
    });

    await page.exposeFunction('__testSendMessage', (msg, currentUrl) => handleExtensionMessage(msg, currentUrl));

    // Inject controllable real Document.hidden + fake browser.runtime shim BEFORE page-world.js runs!
    await page.addInitScript(() => {
      window.__simActuallyHidden = false;
      Object.defineProperty(Document.prototype, 'hidden', {
        configurable: true,
        get() {
          return window.__simActuallyHidden;
        },
      });
      Object.defineProperty(Document.prototype, 'visibilityState', {
        configurable: true,
        get() {
          return window.__simActuallyHidden ? 'hidden' : 'visible';
        },
      });

      const runtimeListeners = [];
      window.__dispatchBgMessage = async (msg) => {
        for (const fn of runtimeListeners) {
          const out = await fn(msg);
          if (out !== undefined) return out;
        }
        return undefined;
      };

      window.browser = {
        runtime: {
          sendMessage: (msg) => window.__testSendMessage(msg, location.href),
          onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
          getURL: (p) => `https://m.youtube.com/${p}`,
        },
      };
    });

    // Capture closed shadow roots for test-only trusted-click coordinate lookup
    await page.addInitScript(() => {
      window.__closedShadowRoots = new WeakMap();
      const origAttachShadow = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function patchedAttachShadow(init) {
        const root = origAttachShadow.call(this, init);
        window.__closedShadowRoots.set(this, root);
        return root;
      };
    });

    // Inject REAL page-world.js at document_start
    await page.addInitScript(PAGE_WORLD_SRC);

    await page.goto('https://m.youtube.com/watch?v=startVid000', { waitUntil: 'domcontentloaded' });

    // Wire up mock YouTube #movie_player API & controllable HTML5 <video> properties
    await page.evaluate(() => {
      const video = document.getElementById('main-video');
      window.__vidState = {
        currentTime: 5,
        duration: 120,
        paused: false,
        ended: false,
        playbackRate: 1.0,
        readyState: 4,
        muted: false,
        playCalls: 0,
        pauseCalls: 0,
      };

      Object.defineProperties(video, {
        currentSrc: { configurable: true, get: () => 'blob:https://m.youtube.com/fake-stream' },
        duration: { configurable: true, get: () => window.__vidState.duration },
        currentTime: {
          configurable: true,
          get: () => window.__vidState.currentTime,
          set: (v) => { window.__vidState.currentTime = v; },
        },
        paused: { configurable: true, get: () => window.__vidState.paused },
        ended: { configurable: true, get: () => window.__vidState.ended },
        readyState: { configurable: true, get: () => window.__vidState.readyState },
        muted: {
          configurable: true,
          get: () => window.__vidState.muted,
          set: (v) => { window.__vidState.muted = Boolean(v); },
        },
        playbackRate: {
          configurable: true,
          get: () => window.__vidState.playbackRate,
          set: (v) => { window.__vidState.playbackRate = v; },
        },
      });
      video.play = () => {
        window.__vidState.playCalls += 1;
        window.__vidState.paused = false;
        video.dispatchEvent(new Event('play'));
        return Promise.resolve();
      };
      video.pause = () => {
        window.__vidState.pauseCalls += 1;
        window.__vidState.paused = true;
        video.dispatchEvent(new Event('pause'));
      };

      const player = document.getElementById('movie_player');
      window.__ytPlayerCalls = [];
      player.loadVideoById = (id) => {
        window.__ytPlayerCalls.push({ fn: 'loadVideoById', id });
        window.__vidState.currentTime = 0;
        window.__vidState.ended = false;
        window.__vidState.paused = false;
      };
      player.playVideo = () => {
        window.__ytPlayerCalls.push({ fn: 'playVideo' });
        window.__vidState.paused = false;
      };
      player.isMuted = () => window.__vidState.muted;
      player.unMute = () => { window.__vidState.muted = false; };
    });

    // Inject REAL media-bridge.js
    await page.addScriptTag({ content: MEDIA_BRIDGE_SRC });
    await page.waitForSelector('.nq-thumb-btn', { timeout: 4000 });

    // 1. Check thumbnail `+` button size (48x48) and that none were injected inside #player-container-id
    const btnMetrics = await page.evaluate(() => {
      const inPlayer = document.querySelectorAll('#player-container-id .nq-thumb-btn').length;
      const btns = Array.from(document.querySelectorAll('.nq-thumb-btn'));
      const rect = btns[0].getBoundingClientRect();
      return { inPlayer, count: btns.length, width: rect.width, height: rect.height };
    });
    assert.equal(btnMetrics.inPlayer, 0, 'No + button inside active player');
    assert.equal(btnMetrics.count, 3, 'All 3 feed thumbnails have + buttons');
    assert.equal(Math.round(btnMetrics.width), 48, '+ button width is 48px');
    assert.equal(Math.round(btnMetrics.height), 48, '+ button height is 48px');

    // 2. Scroll card-1 underneath the fixed 220px sticky player & verify elementFromPoint hits the PLAYER (not +)
    const stackingResult = await page.evaluate(() => {
      const btn = document.querySelector('#card-1 .nq-thumb-btn');
      const initialRect = btn.getBoundingClientRect();
      // Scroll so card-1's `+` button sits right at y = 100 (middle of the 220px sticky player)
      window.scrollTo(0, initialRect.top - 100);
      const afterRect = btn.getBoundingClientRect();
      const cx = afterRect.left + afterRect.width / 2;
      const cy = afterRect.top + afterRect.height / 2;
      const topEl = document.elementFromPoint(cx, cy);
      return {
        scrolledY: Math.round(cy),
        topElementId: topEl?.id || '',
        isInsidePlayer: Boolean(topEl?.closest('#player-container-id')),
        isThumbBtn: Boolean(topEl?.classList?.contains('nq-thumb-btn')),
      };
    });
    assert.equal(stackingResult.isInsidePlayer, true, 'Sticky player stays ABOVE scrolling + button');
    assert.equal(stackingResult.isThumbBtn, false, '+ button does NOT bleed over the playing video');

    // Scroll back to top so cards are clickable
    await page.evaluate(() => window.scrollTo(0, 0));

    // 3. Tap `+` on Card 1 -> added to queue, flips to ✓, toast appears with Play Next
    await page.click('#card-1 .nq-thumb-btn');
    await page.waitForTimeout(150);
    assert.equal(getActivePlaylist(state).items.length, 1);
    assert.equal(getActivePlaylist(state).items[0].url, 'https://m.youtube.com/watch?v=videoOne111');
    const card1Text = await page.textContent('#card-1 .nq-thumb-btn');
    assert.equal(card1Text, '✓');

    // Tap `+` on Card 2, then tap `⏭ Play Next` inside the toast to promote Video 2 ahead of Video 1!
    await page.click('#card-2 .nq-thumb-btn');
    await page.waitForTimeout(150);

    // Closed Shadow DOM: webpage JS cannot access overlay internals via host.shadowRoot
    const toastShadowClosed = await page.evaluate(() => {
      const host = document.getElementById('nextqueue-thumb-toast');
      return Boolean(host) && host.shadowRoot === null;
    });
    assert.equal(toastShadowClosed, true, 'Toast overlay uses closed Shadow DOM');

    // Synthetic (untrusted) .click() inside the shadow root must be ignored
    const itemsBeforeUntrustedToast = getActivePlaylist(state).items.map((i) => i.url);
    await page.evaluate(() => {
      const host = document.getElementById('nextqueue-thumb-toast');
      const root = window.__closedShadowRoots.get(host);
      root.querySelector('button').click();
    });
    await page.waitForTimeout(100);
    assert.deepEqual(
      getActivePlaylist(state).items.map((i) => i.url),
      itemsBeforeUntrustedToast,
      'Synthetic click on toast Play Next is ignored (isTrusted guard)',
    );

    // Real trusted tap via Playwright mouse input
    await clickClosedShadowButton(page, '#nextqueue-thumb-toast', '⏭ Play Next');
    await page.waitForTimeout(150);
    assert.deepEqual(
      getActivePlaylist(state).items.map((i) => i.url),
      ['https://m.youtube.com/watch?v=videoTwo222', 'https://m.youtube.com/watch?v=videoOne111'],
    );

    // 4. DOM recycling test: mutate #link-3 href to a brand-new video and tap its existing `+` button
    await page.evaluate(() => {
      document.getElementById('link-3').setAttribute('href', 'https://m.youtube.com/watch?v=recycled999');
    });
    await page.click('#card-3 .nq-thumb-btn');
    await page.waitForTimeout(150);
    assert.equal(
      getActivePlaylist(state).items[2].url,
      'https://m.youtube.com/watch?v=recycled999',
      'Recycled card queues live href, not stale closure URL',
    );

    // 5. One-Tap 2x Toggle + `+` Faster Stepper (up to 4x) + anti-clamping resistance
    const pillHost = '#nextqueue-floating-pill-host';
    const pillShadowClosed = await page.evaluate(() => {
      const host = document.getElementById('nextqueue-floating-pill-host');
      return Boolean(host) && host.shadowRoot === null;
    });
    assert.equal(pillShadowClosed, true, 'Floating controls use closed Shadow DOM');
    await clickClosedShadowId(page, pillHost, 'nq-dot');

    // Synthetic (untrusted) .click() on the pill must be ignored
    const rateBeforeUntrusted = await page.evaluate(() => window.__vidState.playbackRate);
    await page.evaluate(() => {
      const host = document.getElementById('nextqueue-floating-pill-host');
      const root = window.__closedShadowRoots.get(host);
      const btn = Array.from(root.querySelectorAll('button')).find((b) => b.textContent === '2×');
      btn.click();
    });
    const rateAfterUntrusted = await page.evaluate(() => window.__vidState.playbackRate);
    assert.equal(rateAfterUntrusted, rateBeforeUntrusted, 'Synthetic click on pill is ignored (isTrusted guard)');

    // Real trusted tap on `2×`
    await clickClosedShadowButton(page, pillHost, '2×');
    const after2x = await page.evaluate(() => window.__vidState.playbackRate);

    // Tap `+` 5 times: 2.25 -> 2.5 -> 3 -> 3.5 -> 4
    const stepped = [];
    for (let i = 0; i < 5; i++) {
      await clickClosedShadowButton(page, pillHost, '+');
      stepped.push(await page.evaluate(() => window.__vidState.playbackRate));
    }

    // Simulate YouTube clamping playbackRate back to 1.0
    const afterClampResist = await page.evaluate(() => {
      const video = document.getElementById('main-video');
      video.playbackRate = 1.0;
      video.dispatchEvent(new Event('ratechange'));
      return video.playbackRate;
    });

    // One tap on `4×` resets to 1.0
    await clickClosedShadowButton(page, pillHost, '4×');
    const afterReset = await page.evaluate(() => window.__vidState.playbackRate);

    assert.equal(after2x, 2);
    assert.deepEqual(stepped, [2.25, 2.5, 3, 3.5, 4]);
    assert.equal(afterClampResist, 4, 'Resists YouTube clamping speed > 2x');
    assert.equal(afterReset, 1, 'One tap returns to 1x');

    // 5b. Pill stability: a state sync arriving mid-tap must not replace the Queue button
    const activePlNow = getActivePlaylist(state);
    const tabSyncMsg = {
      type: 'NEXTQUEUE_TAB_SYNC',
      isPlayerTab: true,
      currentItem: activePlNow.items[0],
      nextItem: peekNextItem(state, 'https://m.youtube.com/watch?v=startVid000'),
      queuedCanonicalUrls: activePlNow.items.map((i) => i.canonicalUrl),
      remainingCount: getRemainingCount(state),
      hasPrev: activePlNow.items.length > 1,
      settings: state.settings,
    };
    await page.evaluate((msg) => window.__dispatchBgMessage(msg), tabSyncMsg);
    const queueBtnPoint = await page.evaluate(() => {
      const host = document.getElementById('nextqueue-floating-pill-host');
      const root = window.__closedShadowRoots.get(host);
      const btn = root.getElementById('nq-queue');
      window.__pillQueueBtnBefore = btn;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: btn.textContent };
    });
    assert.match(queueBtnPoint.label, /Up next/);
    await page.mouse.move(queueBtnPoint.x, queueBtnPoint.y);
    await page.mouse.down();
    // Mid-tap background sync that would have rebuilt the old pill DOM
    await page.evaluate((msg) => window.__dispatchBgMessage(msg), tabSyncMsg);
    await page.mouse.up();
    await page.waitForTimeout(150);
    const queueTapCheck = await page.evaluate(() => {
      const host = document.getElementById('nextqueue-floating-pill-host');
      const root = window.__closedShadowRoots.get(host);
      const btn = root.getElementById('nq-queue');
      return { sameNode: btn === window.__pillQueueBtnBefore, label: btn.textContent };
    });
    assert.equal(queueTapCheck.sameNode, true, 'Pill updates in place; Queue button survives mid-tap sync');
    assert.equal(
      dispatchedMessages.some((m) => m.type === 'OPEN_FULL_PLAYER'),
      true,
      'Queue button still opens the queue when a state sync arrives mid-tap',
    );

    // 5c. Stale/foreign page guard: never autoplay or show "Tap to play" overlay on a mismatched page
    const overlayGuard = await page.evaluate(async (cleanupMsg) => {
      // Context for this check: tab claims to be player, current item matches this page URL
      const origSend = window.browser.runtime.sendMessage;
      window.browser.runtime.sendMessage = async (msg) => {
        if (msg.type === 'GET_TAB_CONTEXT') {
          return {
            ok: true,
            isPlayerTab: true,
            shouldAutoplay: false,
            inQueue: true,
            queueIndex: 0,
            queuedCanonicalUrls: [],
            remainingCount: 1,
            currentItem: { url: 'https://m.youtube.com/watch?v=startVid000', title: 'Start Video' },
            nextItem: null,
            hasNext: false,
            hasPrev: false,
            settings: {
              backgroundPlayFix: true,
              autoAdvance: true,
              showFloatingPill: true,
              showThumbnailButtons: true,
              upNextCountdown: true,
              playbackRate: 1,
              resumePosition: true,
              hijackGuard: true,
              disabledDomains: [],
            },
            playback: null,
            sleepTimer: null,
          };
        }
        return origSend(msg);
      };
      const video = document.getElementById('main-video');
      const origPlay = video.play;
      let attempts = 0;
      window.__vidState.paused = true;
      video.play = () => {
        attempts += 1;
        return Promise.reject(Object.assign(new Error('autoplay blocked'), { name: 'NotAllowedError' }));
      };

      await window.__dispatchBgMessage({
        type: 'NEXTQUEUE_PLAYER_ACTIVATE',
        item: { url: 'https://m.youtube.com/watch?v=otherVid999', title: 'Unrelated Video' },
        settings: { backgroundPlayFix: true, autoAdvance: true, playbackRate: 1 },
        hasNext: false,
        hasPrev: true,
        autoplay: true,
      });
      await new Promise((r) => setTimeout(r, 650));
      const mismatchAttempts = attempts;
      const overlayOnMismatch = Boolean(document.getElementById('nextqueue-tap-overlay'));

      await window.__dispatchBgMessage({
        type: 'NEXTQUEUE_PLAYER_ACTIVATE',
        item: { url: 'https://m.youtube.com/watch?v=startVid000', title: 'Start Video' },
        settings: { backgroundPlayFix: true, autoAdvance: true, playbackRate: 1 },
        hasNext: false,
        hasPrev: true,
        autoplay: true,
      });
      await new Promise((r) => setTimeout(r, 650));
      const overlayOnMatch = Boolean(document.getElementById('nextqueue-tap-overlay'));

      // Cleanup: remove overlay via non-player sync, restore shim + play
      video.play = origPlay;
      window.__vidState.paused = false;
      window.browser.runtime.sendMessage = origSend;
      await window.__dispatchBgMessage(cleanupMsg);
      return {
        mismatchAttempts,
        overlayOnMismatch,
        overlayOnMatch,
        overlayAfterCleanup: Boolean(document.getElementById('nextqueue-tap-overlay')),
      };
    }, {
      type: 'NEXTQUEUE_TAB_SYNC',
      isPlayerTab: false,
      queuedCanonicalUrls: activePlNow.items.map((i) => i.canonicalUrl),
      remainingCount: getRemainingCount(state),
      hasPrev: activePlNow.items.length > 1,
      nextItem: peekNextItem(state, 'https://m.youtube.com/watch?v=startVid000'),
      hasNext: true,
      currentItem: null,
      settings: state.settings,
    });
    assert.equal(overlayGuard.mismatchAttempts, 0, 'Mismatched page does not attempt autoplay');
    assert.equal(overlayGuard.overlayOnMismatch, false, 'Mismatched page never gets SpeedQueue tap-to-play overlay');
    assert.equal(overlayGuard.overlayOnMatch, true, 'Matching player page can still show tap-to-play overlay when blocked');
    assert.equal(overlayGuard.overlayAfterCleanup, false, 'Overlay is removed when tab stops being the player tab');

    // 6. YouTube Ad Guard: `.ad-showing` near end must NEVER show Up Next or fire NEXT_TRACK
    const nextCallsBeforeAd = dispatchedMessages.filter((m) => m.type === 'NEXT_TRACK').length;
    const adCheck = await page.evaluate(() => {
      const player = document.getElementById('movie_player');
      const video = document.getElementById('main-video');
      player.classList.add('ad-showing');
      window.__vidState.duration = 15;
      window.__vidState.currentTime = 14.6;
      video.dispatchEvent(new Event('timeupdate'));
      const countdownShown = Boolean(document.getElementById('nextqueue-upnext-countdown'));
      video.dispatchEvent(new Event('ended'));
      player.classList.remove('ad-showing');
      return { countdownShown };
    });
    await page.waitForTimeout(100);
    assert.equal(adCheck.countdownShown, false, 'No Up Next countdown during YouTube ad');
    assert.equal(
      dispatchedMessages.filter((m) => m.type === 'NEXT_TRACK').length,
      nextCallsBeforeAd,
      'YouTube ad end never triggers queue skip',
    );

    // 7. Real video nearing end -> "UP NEXT IN 5s" banner appears -> hijacks cleanly ONCE without pausing
    const countdownCheck = await page.evaluate(async () => {
      const video = document.getElementById('main-video');
      window.__vidState.duration = 120;
      window.__vidState.currentTime = 113; // asks the background whether the queue may continue
      video.dispatchEvent(new Event('timeupdate'));
      await new Promise((r) => setTimeout(r, 200));
      window.__vidState.currentTime = 115.5; // 4.5s left
      video.dispatchEvent(new Event('timeupdate'));
      const host = document.getElementById('nextqueue-upnext-countdown');
      const root = host ? window.__closedShadowRoots.get(host) : null;
      const text = root?.textContent || '';
      return { visible: Boolean(host), shadowClosed: Boolean(host) && host.shadowRoot === null, text };
    });
    assert.equal(countdownCheck.visible, true, 'Up Next countdown appears in final 6 seconds');
    assert.equal(countdownCheck.shadowClosed, true, 'Up Next countdown uses closed Shadow DOM');
    assert.match(countdownCheck.text, /UP NEXT IN 5s/);
    assert.match(countdownCheck.text, /Second Queued Video/);

    // Now simulate hitting final 0.5s AND immediate ended event -> must fire NEXT_TRACK ONCE and NOT pause!
    const pauseBefore = await page.evaluate(() => window.__vidState.pauseCalls);
    await page.evaluate(() => {
      const video = document.getElementById('main-video');
      window.__vidState.currentTime = 119.5;
      video.dispatchEvent(new Event('timeupdate'));
      window.__vidState.currentTime = 119.7;
      video.dispatchEvent(new Event('timeupdate'));
      window.__vidState.ended = true;
      video.dispatchEvent(new Event('ended'));
    });
    await page.waitForTimeout(150);
    const nextCallsAfterEnd = dispatchedMessages.filter((m) => m.type === 'NEXT_TRACK').length;
    const pauseAfter = await page.evaluate(() => window.__vidState.pauseCalls);
    assert.equal(nextCallsAfterEnd - nextCallsBeforeAd, 1, 'Double-skip lock prevents duplicate NEXT_TRACK');
    assert.equal(pauseAfter, pauseBefore, 'Does NOT call pause() before switching (preserves Android wake-lock)');

    // 8. Screen-OFF test: Page Visibility spoofed + background SPA uses loadVideoById directly!
    const screenOffRes = await page.evaluate(async () => {
      let siteSawVisibilityEvent = false;
      document.addEventListener('visibilitychange', () => {
        siteSawVisibilityEvent = true;
      });

      // Turn Android screen OFF
      window.__simActuallyHidden = true;
      document.dispatchEvent(new Event('visibilitychange'));

      const reportedHidden = document.hidden;
      const reportedVis = document.visibilityState;

      // Trigger SPA navigate while screen is OFF
      window.__ytPlayerCalls = [];
      const spaRes = await window.__dispatchBgMessage({
        type: 'NEXTQUEUE_SPA_NAVIGATE_YT',
        videoId: 'videoTwo222',
        item: { url: 'https://m.youtube.com/watch?v=videoTwo222', title: 'Second Queued Video' },
        settings: { playbackRate: 1.0, backgroundPlayFix: true, autoAdvance: true },
        hasNext: true,
        hasPrev: true,
      });

      return {
        siteSawVisibilityEvent,
        reportedHidden,
        reportedVis,
        spaRes,
        playerCalls: window.__ytPlayerCalls,
        newHref: location.href,
      };
    });

    assert.equal(screenOffRes.siteSawVisibilityEvent, false, 'Site visibilitychange event is blocked');
    assert.equal(screenOffRes.reportedHidden, false, 'document.hidden stays false when screen is off');
    assert.equal(screenOffRes.reportedVis, 'visible', 'document.visibilityState stays visible');
    assert.equal(screenOffRes.spaRes.handled, true, 'SPA navigation succeeded with screen off');
    assert.equal(
      screenOffRes.playerCalls.some((c) => c.fn === 'loadVideoById' && c.id === 'videoTwo222'),
      true,
      'Screen-off transition uses direct movie_player.loadVideoById (bypasses paused rAF)',
    );
    assert.match(screenOffRes.newHref, /videoTwo222/, 'URL updated cleanly to next video');

    // 9. A tab the queue does not play in: the queue button opens the queue, + Queue adds the video
    await page.evaluate(
      (msg) => window.__dispatchBgMessage(msg),
      {
        type: 'NEXTQUEUE_TAB_SYNC',
        isPlayerTab: false,
        queuedCanonicalUrls: [],
        remainingCount: getRemainingCount(state),
        hasPrev: true,
        nextItem: null,
        hasNext: false,
        currentItem: null,
        settings: state.settings,
      },
    );
    const nonPlayerPill = await page.evaluate(() => {
      const host = document.getElementById('nextqueue-floating-pill-host');
      const root = window.__closedShadowRoots.get(host);
      const add = root.getElementById('nq-add');
      const q = root.getElementById('nq-queue');
      return {
        addLabel: add.textContent,
        addShown: add.getClientRects().length > 0,
        queueLabel: q.textContent,
        queueShown: q.getClientRects().length > 0,
      };
    });
    assert.equal(nonPlayerPill.addShown, true, 'Other tabs offer to add the video');
    assert.match(nonPlayerPill.addLabel, /^\+ Queue$/);
    assert.equal(nonPlayerPill.queueShown, true, 'Other tabs still have a way to the queue');
    assert.match(nonPlayerPill.queueLabel, /queue/i);

    const openCallsBefore = dispatchedMessages.filter((m) => m.type === 'OPEN_FULL_PLAYER').length;
    const itemsBeforeQueueClick = getActivePlaylist(state).items.length;
    await clickClosedShadowId(page, '#nextqueue-floating-pill-host', 'nq-queue');
    await page.waitForTimeout(150);
    assert.equal(
      dispatchedMessages.filter((m) => m.type === 'OPEN_FULL_PLAYER').length,
      openCallsBefore + 1,
      'Non-player Queue button opens SpeedQueue',
    );
    assert.equal(
      getActivePlaylist(state).items.length,
      itemsBeforeQueueClick,
      'Clicking the main Queue button does not silently add/modify the queue',
    );

    const addCallsBefore = dispatchedMessages.filter((m) => m.type === 'ADD_TO_QUEUE').length;
    await clickClosedShadowId(page, '#nextqueue-floating-pill-host', 'nq-add');
    await page.waitForTimeout(200);
    assert.equal(
      dispatchedMessages.filter((m) => m.type === 'ADD_TO_QUEUE').length,
      addCallsBefore + 1,
      '+ Queue adds the current video',
    );

    assert.deepEqual(pageErrors, [], 'Zero uncaught page errors');

    await context.close();
  });

  // =========================================================================
  // SUBTEST 2: Mobile Popup UI & Player UI End-to-End Interactive Smoke Test
  // =========================================================================
  await t.test('Popup & Player UIs render cleanly at mobile width (390px) with full interactions', async () => {
    state = createInitialState();
    addToQueue(state, { url: 'https://m.youtube.com/watch?v=alpha111111', title: 'Alpha Video' });
    addToQueue(state, { url: 'https://m.youtube.com/watch?v=beta2222222', title: 'Beta Video' });

    const context = await browser.newContext({ viewport: { width: 390, height: 740 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.exposeFunction('__testSendMessage', (msg) => handleExtensionMessage(msg, 'https://m.youtube.com/watch?v=alpha111111'));
    await page.addInitScript(() => {
      window.browser = {
        runtime: {
          sendMessage: (msg) => window.__testSendMessage(msg),
          onMessage: { addListener: () => {} },
          getURL: (p) => p,
        },
        tabs: { getCurrent: async () => ({ id: 2 }) },
        permissions: {
          contains: async () => true,
          request: async () => true,
        },
      };
    });

    // Test Popup
    await page.goto(`${baseUrl}/src/popup/popup.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.queue-item');
    assert.equal(await page.locator('.queue-item').count(), 2);

    // Move Beta up above Alpha
    await page.click('.queue-item:nth-child(2) button[title="Move Up"]');
    await page.waitForTimeout(100);
    const firstTitle = await page.textContent('.queue-item:nth-child(1) .item-title');
    assert.match(firstTitle, /Beta Video/);

    // Switch to Settings tab and verify new v1.1+ toggles exist and toggle cleanly
    await page.click('button[data-tab="settings"]');
    assert.equal(await page.isChecked('#set-thumb-btns'), true);
    assert.equal(await page.isChecked('#set-upnext-countdown'), true);
    await page.click('#set-thumb-btns');
    await page.waitForTimeout(100);
    assert.equal(state.settings.showThumbnailButtons, false);

    // Add extra items so the queue page is scrollable on a phone viewport
    addToQueue(state, { url: 'https://m.youtube.com/watch?v=gamma3333333', title: 'Gamma Video' });
    addToQueue(state, { url: 'https://m.youtube.com/watch?v=delta4444444', title: 'Delta Video' });
    addToQueue(state, { url: 'https://m.youtube.com/watch?v=epsilon55555', title: 'Epsilon Video' });
    state.playerTabId = 1;

    // Test Player Page (mobile queue management)
    await page.goto(`${baseUrl}/src/player/player.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.queue-item');
    assert.equal(await page.locator('.queue-item').count(), 5);

    const mobileLayout = await page.evaluate(() => {
      const topBtn = document.getElementById('btn-media-tab-top');
      const playRect = document.getElementById('btn-play').getBoundingClientRect();
      const miniRect = document.querySelector('.mini-btn')?.getBoundingClientRect();
      const header = document.querySelector('.header');
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        topVisible: Boolean(topBtn) && topBtn.offsetParent !== null,
        topText: topBtn ? topBtn.textContent : '',
        playHeight: Math.round(playRect.height),
        miniWidth: miniRect ? Math.round(miniRect.width) : 0,
        headerPosition: header ? getComputedStyle(header).position : '',
      };
    });
    assert.ok(mobileLayout.overflow <= 1, 'Player page has no horizontal overflow at 390px');
    assert.equal(mobileLayout.topVisible, true, 'Sticky Media Tab jump button is present');
    assert.match(mobileLayout.topText, /Media Tab/);
    assert.equal(mobileLayout.headerPosition, 'sticky', 'Header stays pinned while scrolling');
    assert.ok(mobileLayout.playHeight >= 58, 'Play button has a large mobile touch target');
    assert.ok(mobileLayout.miniWidth >= 42, 'Queue row action buttons are thumb-friendly');

    const focusBefore = dispatchedMessages.filter((m) => m.type === 'FOCUS_PLAYER_TAB').length;
    await page.click('#btn-media-tab-top');
    await page.waitForTimeout(100);
    assert.equal(
      dispatchedMessages.filter((m) => m.type === 'FOCUS_PLAYER_TAB').length,
      focusBefore + 1,
      'Top Media Tab button switches to the playing media tab',
    );

    // Full queue page has the same Playlists / History / Settings tabs as the popup
    for (const tab of ['playlists', 'history', 'settings']) {
      await page.click(`.nav-btn[data-tab="${tab}"]`);
      assert.equal(
        await page.locator(`#tab-${tab}`).evaluate((node) => node.classList.contains('active')),
        true,
        `Player page ${tab} tab opens`,
      );
      assert.equal(
        await page.locator(`.nav-btn[data-tab="${tab}"]`).evaluate((node) => node.getAttribute('aria-selected')),
        'true',
      );
    }
    assert.equal(await page.isChecked('#set-thumb-btns'), false, 'Player settings reflect current state');
    await page.click('#set-thumb-btns');
    await page.waitForTimeout(100);
    assert.equal(state.settings.showThumbnailButtons, true, 'Player settings toggle updates state');
    await page.click('.nav-btn[data-tab="queue"]');

    await page.click('.queue-item:nth-child(1) .queue-main');
    await page.waitForTimeout(100);
    assert.equal(state.currentIndex, 0, 'Tapping a queue item selects it for playback');
    assert.match(await page.textContent('#toast'), /Playing in Media Tab/);
    assert.match(await page.textContent('#btn-media-tab-top'), /Media Tab/);
    assert.equal(
      await page.locator('.queue-item:nth-child(1) .mini-btn').first().getAttribute('aria-label'),
      'Move Beta Video down',
      'Queue row actions expose semantic aria-labels',
    );

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(120);
    const stickyCheck = await page.evaluate(() => {
      const r = document.getElementById('btn-media-tab-top').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, innerHeight: window.innerHeight, scrollY: window.scrollY };
    });
    assert.ok(stickyCheck.scrollY > 0, 'Player page scrolls with a long queue');
    assert.ok(
      stickyCheck.top >= 0 && stickyCheck.bottom <= stickyCheck.innerHeight,
      'Media Tab jump button stays visible while scrolling the queue',
    );

    assert.deepEqual(errors, [], 'Zero console/page errors in Popup & Player UIs');
    await context.close();
  });
});
