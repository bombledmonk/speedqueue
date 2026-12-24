/**
 * Captures clean store/README PNG screenshots of SpeedQueue using Playwright.
 * Outputs:
 *   docs/screenshots/popup-mobile.png
 *   docs/screenshots/overlay-mobile.png
 *   docs/screenshots/player-desktop.png
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

import {
  addToQueue,
  createInitialState,
  getActivePlaylist,
  getCurrentItem,
  getRemainingCount,
  peekNextItem,
  selectItem,
  switchLane,
  updateSettings,
} from '../extension/src/shared/queue-store.js';

const EXT_DIR = path.resolve('extension');
const OUT_DIR = path.resolve('docs', 'screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });

function findBrowser() {
  for (const p of [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No local Chromium/Edge executable found');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const p = path.join(EXT_DIR, decodeURIComponent((req.url || '/').split('?')[0]));
      if (!p.startsWith(EXT_DIR) || !fs.existsSync(p)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
      fs.createReadStream(p).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function makeThumbSvg(bg1, bg2, label) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs>
    <rect width="320" height="180" fill="url(#g)"/>
    <circle cx="160" cy="78" r="24" fill="rgba(0,0,0,0.35)"/>
    <polygon points="153,66 153,90 174,78" fill="#ffffff"/>
    <text x="160" y="142" fill="#f8fafc" font-family="system-ui,sans-serif" font-size="16" font-weight="700" text-anchor="middle">${label}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// The extension only shows https thumbnails, so serve the artwork from a made-up https address.
const artwork = [];
const thumbUrl = (svg) => `https://thumbs.example/${artwork.push(svg) - 1}.svg`;
const serveArtwork = (ctx) =>
  ctx.route('https://thumbs.example/**', (route) => {
    const svg = artwork[Number.parseInt(new URL(route.request().url()).pathname.slice(1), 10)];
    return route.fulfill({ contentType: 'image/svg+xml', body: decodeURIComponent(svg.split(',').slice(1).join(',')) });
  });

const sampleState = createInitialState();
updateSettings(sampleState, { playbackRate: 2.0 });
const t1 = thumbUrl(makeThumbSvg('#4c1d95', '#db2777', 'Deep Dive: Browser Audio'));
const t2 = thumbUrl(makeThumbSvg('#0f766e', '#2563eb', 'Podcast Ep. 48 — Systems'));
const t3 = thumbUrl(makeThumbSvg('#b45309', '#dc2626', 'Live Synth Jam Session'));
const t4 = thumbUrl(makeThumbSvg('#1d4ed8', '#7c3aed', 'Indie Dev Vlog #19'));

addToQueue(sampleState, {
  url: 'https://m.youtube.com/watch?v=demoVid0001',
  title: 'Building Reliable Background Audio on Mobile',
  author: 'Web Engineering Lab',
  thumbnail: t1,
  duration: 842,
});
addToQueue(sampleState, {
  url: 'https://podcasts.example.com/episode-48.mp3',
  title: 'Podcast Ep. 48 — Designing Fast Mobile Tools',
  author: 'Systems & Craft Podcast',
  thumbnail: t2,
  duration: 2640,
});
addToQueue(sampleState, {
  url: 'https://vimeo.com/987654321',
  title: 'Late Night Modular Synth Live Session',
  author: 'Analog Signals',
  thumbnail: t3,
  duration: 1125,
});
addToQueue(sampleState, {
  url: 'https://m.youtube.com/watch?v=demoVid0004',
  title: 'Indie Dev Vlog #19 — Shipping v1.0',
  author: 'Build Log',
  thumbnail: t4,
  duration: 615,
});
// Reels go to their own queue; the switch shows how many are saved.
switchLane(sampleState, 'reels');
addToQueue(sampleState, { url: 'https://www.instagram.com/reel/demoReel001/', title: 'Sourdough in 30 seconds' });
addToQueue(sampleState, { url: 'https://www.facebook.com/reel/1000000000000001/', title: 'Trail run at sunrise' });
switchLane(sampleState, 'videos');
selectItem(sampleState, { index: 0 });
sampleState.playback = { isPlaying: true, currentTime: 318, duration: 842, updatedAt: Date.now() };
sampleState.playerTabId = 1;

const { server, baseUrl } = await startServer();
const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });

try {
  // 1. Mobile Popup Screenshot
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 740 }, deviceScaleFactor: 2 });
    await serveArtwork(ctx);
    const page = await ctx.newPage();
    await page.addInitScript((initState) => {
      window.browser = {
        runtime: {
          sendMessage: async (msg) => {
            if (msg.type === 'GET_STATE') return { ok: true, state: initState };
            if (msg.type === 'GET_ACTIVE_TAB_MEDIA') {
              return {
                ok: true,
                tabId: 2,
                media: {
                  url: 'https://m.youtube.com/watch?v=currentTab9',
                  title: '10 Tips for Faster Web Workflows',
                  author: 'Creator Studio',
                  thumbnail: initState.playlists[0].items[3].thumbnail,
                  duration: 540,
                },
              };
            }
            return { ok: true, state: initState };
          },
          onMessage: { addListener: () => {} },
          getURL: (p) => p,
        },
        permissions: { contains: async () => true, request: async () => true },
      };
    }, sampleState);
    await page.goto(`${baseUrl}/src/popup/popup.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.queue-item');
    await page.screenshot({ path: path.join(OUT_DIR, 'popup-mobile.png') });
    await ctx.close();
  }

  // 2. Mobile On-Page Overlay Screenshot (+ buttons, Up Next 5s banner, 2x/+ Speed Pill)
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await serveArtwork(ctx);
    const page = await ctx.newPage();
    const bridgeSrc = fs.readFileSync(path.join(EXT_DIR, 'src/content/media-bridge.js'), 'utf8');

    const mockHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      body{background:#0f0f14;color:#f8fafc;font-family:system-ui,sans-serif;padding-top:220px}
      #player-container-id{position:fixed;top:0;left:0;right:0;height:220px;background:linear-gradient(135deg,#1e1b4b,#3b0764);z-index:4;display:flex;align-items:center;justify-content:center}
      #movie_player{width:100%;height:100%;position:relative;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px}
      video{position:absolute;inset:0;width:100%;height:100%;opacity:0.01}
      .playing-title{font-weight:800;font-size:16px;text-align:center;padding:0 16px}
      .playing-sub{font-size:12px;color:#c4b5fd}
      .feed{padding:14px;display:flex;flex-direction:column;gap:18px}
      .media-item-thumbnail-container{display:block;width:100%;height:190px;border-radius:12px;overflow:hidden;position:relative;background:#1e1e2e}
      .media-item-thumbnail-container img{width:100%;height:100%;object-fit:cover;display:block}
      h3{font-size:15px;margin-top:8px;font-weight:700}
      .sub{font-size:12px;color:#94a3b8;margin-top:2px}
    </style></head><body>
      <div id="player-container-id"><div id="movie_player">
        <video id="v" playsinline></video>
        <div class="playing-title">Building Reliable Background Audio on Mobile</div>
        <div class="playing-sub">2.0× Speed • Playing from SpeedQueue</div>
      </div></div>
      <ytm-slim-video-metadata-section-renderer style="display:block;padding:12px 14px 0"><h3 style="margin:0">Building Reliable Background Audio on Mobile</h3><div class="sub">Web Engineering Lab</div></ytm-slim-video-metadata-section-renderer>
      <div class="feed">
        <ytm-video-with-context-renderer>
          <a class="media-item-thumbnail-container" href="https://m.youtube.com/watch?v=demoVid0004"><img src="${t4}" alt="Thumb 1"/></a>
          <h3>Indie Dev Vlog #19 — Shipping v1.0</h3><div class="sub">Build Log • 10:15</div>
        </ytm-video-with-context-renderer>
        <ytm-video-with-context-renderer>
          <a class="media-item-thumbnail-container" href="https://vimeo.com/987654321"><img src="${t3}" alt="Thumb 2"/></a>
          <h3>Late Night Modular Synth Live Session</h3><div class="sub">Analog Signals • 18:45</div>
        </ytm-video-with-context-renderer>
        <ytm-video-with-context-renderer>
          <a class="media-item-thumbnail-container" href="https://m.youtube.com/watch?v=freshVideo99"><img src="${t2}" alt="Thumb 3"/></a>
          <h3>Understanding Web MediaSession &amp; Lock Screen APIs</h3><div class="sub">Systems &amp; Craft • 24:10</div>
        </ytm-video-with-context-renderer>
      </div>
    </body></html>`;

    await page.route('https://m.youtube.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: mockHtml }),
    );
    const tabCtx = {
      ok: true,
      isPlayerTab: true,
      inQueue: true,
      queuedCanonicalUrls: getActivePlaylist(sampleState).items.map((i) => i.canonicalUrl),
      remainingCount: getRemainingCount(sampleState),
      currentItem: getCurrentItem(sampleState),
      nextItem: peekNextItem(sampleState),
      hasNext: true,
      hasPrev: true,
      settings: sampleState.settings,
      playback: sampleState.playback,
    };
    await page.addInitScript((ctxData) => {
      window.browser = {
        runtime: {
          sendMessage: async (msg) => (msg.type === 'CAN_ADVANCE' ? { ok: true, allowed: true, nextItem: ctxData.nextItem } : ctxData),
          onMessage: { addListener: () => {} },
          getURL: (p) => p,
        },
      };
    }, tabCtx);
    await page.goto('https://m.youtube.com/watch?v=demoVid0001', { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      const v = document.getElementById('v');
      Object.defineProperties(v, {
        currentSrc: { configurable: true, get: () => 'blob:https://m.youtube.com/demo' },
        duration: { configurable: true, get: () => 842 },
        currentTime: { configurable: true, get: () => 832.8 },
        paused: { configurable: true, get: () => false },
        ended: { configurable: true, get: () => false },
        readyState: { configurable: true, get: () => 4 },
        playbackRate: { configurable: true, value: 2.0, writable: true },
      });
    });
    await page.addScriptTag({ content: bridgeSrc });
    await page.waitForSelector('.nq-thumb-btn');
    // The first event asks whether the queue may continue here, the second shows the countdown.
    for (let i = 0; i < 2; i++) {
      await page.evaluate(() => document.getElementById('v').dispatchEvent(new Event('timeupdate')));
      await page.waitForTimeout(300);
    }
    await page.screenshot({ path: path.join(OUT_DIR, 'overlay-mobile.png') });
    await ctx.close();
  }

  // 3. Desktop Full-Screen Player Screenshot
  {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 660 }, deviceScaleFactor: 2 });
    await serveArtwork(ctx);
    const page = await ctx.newPage();
    await page.addInitScript((initState) => {
      window.browser = {
        runtime: {
          sendMessage: async () => ({ ok: true, state: initState }),
          onMessage: { addListener: () => {} },
          getURL: (p) => p,
        },
        tabs: { getCurrent: async () => ({ id: 2 }) },
      };
    }, sampleState);
    await page.goto(`${baseUrl}/src/player/player.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.queue-item');
    await page.screenshot({ path: path.join(OUT_DIR, 'player-desktop.png') });
    await ctx.close();
  }

  console.log('Generated screenshots in docs/screenshots/');
} finally {
  await browser.close();
  server.close();
}
