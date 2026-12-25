/**
 * On-page controls and the per-video volume boost, in real Firefox.
 */

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EXT_BASE, Firefox, sleep, waitFor } from './harness.js';
import { HOME, HOSTS, facebookReel, reel, serve, vid, watch } from './site.js';

const BAR = '#speedqueue-page-controls';
const HEADER = '#speedqueue-header-button';
const FLOAT = '#nextqueue-floating-pill-host';
const SHORT = '#speedqueue-short-button';

let fx;
let remote;
let tab;

const send = (msg) => remote.eval((m) => browser.runtime.sendMessage(m), msg);
const getState = async () => (await send({ type: 'GET_STATE' })).state;
const has = (sel) => tab.eval((s) => Boolean(document.querySelector(s)), sel);
const label = (host, sel) => tab.inShadow(host, (r, s) => r.querySelector(s)?.textContent ?? null, sel);
const visible = (host, sel) =>
  tab.inShadow(host, (r, s) => (r.querySelector(s)?.getClientRects().length ?? 0) > 0, sel);
const isPlaying = (letter) =>
  waitFor(
    () =>
      tab.eval((id) => {
        const v = document.querySelector('video');
        return window.app.id === id && !v.paused && v.currentTime > 0.1;
      }, vid(letter)),
    { label: `video ${letter} to play` },
  );

async function land(letter) {
  await tab.goto(watch(letter));
  await isPlaying(letter);
  await waitFor(() => has(BAR), { label: 'controls' });
}

/** Loudness and pitch of what reaches the speakers, once it has settled. */
async function heard() {
  // Sound hardware can be slow to wake up (as on the CI machine)
  await waitFor(() => tab.eval(() => Boolean(window.__tap)), { label: 'the boost to take hold' });
  await sleep(900);
  return tab.eval(() => window.__measure());
}

async function setBoost(percent) {
  if (!(await visible(BAR, '#nq-boost-slider'))) await tab.clickShadow(BAR, '#nq-boost');
  await waitFor(() => visible(BAR, '#nq-boost-slider'), { label: 'volume panel' });
  const r = await tab.inShadow(BAR, (root) => {
    const b = root.querySelector('#nq-boost-slider').getBoundingClientRect();
    return { x: b.left, y: b.top + b.height / 2, w: b.width };
  });
  // The middle of the thumb travels from half a thumb inside one end to half inside the other.
  await tab.clickAt(r.x + 8 + ((r.w - 16) * (percent - 100)) / 300, r.y);
}

before(async () => {
  fx = await Firefox.launch();
  await fx.route(HOSTS, serve);
  remote = await fx.newTab(`${EXT_BASE}src/popup/popup.html`);
  tab = await fx.newTab();
  await tab.setViewport(360, 740);
});
after(() => fx?.close());
beforeEach(() => send({ type: 'IMPORT_STATE', data: {} }));

describe('controls', () => {
  test('sit between the video and its title, and survive in-page navigation', async () => {
    await send({ type: 'ADD_TO_QUEUE', item: { url: watch('B'), title: 'Video B' } });
    await land('A');
    const order = () =>
      tab.eval((s) => document.querySelector(s)?.nextElementSibling?.localName ?? null, BAR);
    assert.equal(await order(), 'ytm-slim-video-metadata-section-renderer');
    assert.equal(await has(FLOAT), false, 'nothing floats over the page');
    assert.equal(await tab.eval(() => document.documentElement.scrollWidth <= innerWidth), true);
    await waitFor(async () => (await label(BAR, '#nq-queue .title')) === 'Video B', { label: 'up next' });
    assert.equal(await label(HEADER, '.badge'), '1');
    await tab.screenshot('test-output/mock-watch.png');

    await tab.eval(() => window.app.go('/watch?v=CCCCCCCCCCC'));
    await waitFor(async () => (await order()) === 'ytm-slim-video-metadata-section-renderer', { label: 'controls after navigation' });
    await tab.eval(() => window.app.go('/'));
    await waitFor(async () => !(await has(BAR)), { label: 'controls to leave with the video' });
    assert.equal(await has(HEADER), true);
    assert.equal(await has(FLOAT), false);
  });

  test('add to queue, speed, and skip', async () => {
    await land('A');
    await tab.clickShadow(BAR, '#nq-add');
    await waitFor(async () => (await label(BAR, '#nq-add')) === '✓ Queued', { label: 'queued mark' });
    assert.equal((await getState()).playlists[0].items[0].title, 'Video A');
    await tab.clickShadow(BAR, '#nq-speed');
    await waitFor(() => tab.eval(() => document.querySelector('video').playbackRate === 2), { label: '2x' });
    await tab.clickShadow(BAR, '#nq-speed-plus');
    await waitFor(async () => (await label(BAR, '#nq-speed')) === '2.25×', { label: '2.25x' });
    await send({ type: 'ADD_TO_QUEUE', item: { url: watch('B'), title: 'Video B' } });
    await waitFor(() => visible(BAR, '#nq-next'), { label: 'skip button' });
    await tab.clickShadow(BAR, '#nq-next');
    await isPlaying('B');
    assert.equal(await tab.eval(() => document.querySelector('video').playbackRate), 2.25);
  });

  test('the top bar button opens the queue', async () => {
    await tab.goto(HOME);
    await waitFor(() => has(HEADER), { label: 'header button' });
    await tab.clickShadow(HEADER, '#nq-header-queue');
    const page = await waitFor(
      async () => (await fx.tabs()).find((t) => t.currentUrl.includes('player.html')),
      { label: 'queue page' },
    );
    await page.close();
    await tab.activate();
  });

  test('other sites, and YouTube when asked, get the small floating button', async () => {
    await tab.goto('https://news.example.com/story');
    await waitFor(() => visible(FLOAT, '#nq-dot'), { label: 'floating button' });
    assert.equal(await visible(FLOAT, '.panel'), false, 'closed until tapped');
    await tab.clickShadow(FLOAT, '#nq-dot');
    assert.equal(await visible(FLOAT, '#nq-boost'), true);
    await tab.screenshot('test-output/mock-floating.png');

    await tab.goto('https://news.example.com/story?none');
    await sleep(1200);
    assert.equal(await has(FLOAT), false, 'nothing on pages without media');

    await tab.goto('https://news.example.com/story?paused');
    await waitFor(() => has(FLOAT), { label: 'floating button on a video not started yet' });

    await send({ type: 'UPDATE_SETTINGS', patch: { controlsPlacement: 'floating' } });
    await tab.goto(watch('A'));
    await waitFor(() => has(FLOAT), { label: 'floating button on YouTube' });
    assert.equal(await has(BAR), false);
    assert.equal(await has(HEADER), false);
  });

  test('search results and pages with clips nobody chose stay clean', async () => {
    await send({ type: 'UPDATE_SETTINGS', patch: { playbackRate: 2 } });
    const rate = () => tab.eval(() => document.querySelector('video').playbackRate);
    for (const query of ['q=x', 'q=x&muted', 'q=x&hidden&paused']) {
      await tab.goto(`https://www.google.com/search?${query}`);
      await sleep(1500);
      assert.equal(await has(FLOAT), false, `Google: ${query}`);
      assert.equal(await rate(), 1, 'and previews play at their own speed');
    }
    for (const query of ['muted', 'muted&loop', 'seconds=8', 'hidden&paused']) {
      await tab.goto(`https://news.example.com/story?${query}`);
      await sleep(1500);
      assert.equal(await has(FLOAT), false, query);
    }
    // Turning the sound on says "I am watching this", and muting it again does not take that back.
    await tab.goto('https://news.example.com/story?muted');
    await sleep(1000);
    await tab.eval(() => { document.querySelector('video').muted = false; });
    await waitFor(() => has(FLOAT), { label: 'floating button after unmuting' });
    await tab.eval(() => { document.querySelector('video').muted = true; });
    await sleep(700);
    assert.equal(await has(FLOAT), true);
  });
});

describe('Shorts and reels', () => {
  const normal = 0.1 / Math.SQRT2;
  const swipe = async (n) => {
    await tab.eval(() => window.app.swipe());
    await waitFor(
      () => tab.eval((i) => { const v = document.querySelectorAll('video')[i]; return !v.paused && v.currentTime > 0.2; }, n),
      { label: `reel ${n}` },
    );
    await sleep(1200);
  };
  const isShown = () => tab.eval((s) => document.querySelector(s)?.style.visibility === 'visible', SHORT);
  const openPanel = async () => {
    await waitFor(isShown, { label: 'button' });
    await tab.clickShadow(SHORT, '#nq-short');
    await waitFor(() => visible(SHORT, '#nq-add'), { label: 'panel' });
  };
  const drag = async (percent) => {
    const r = await tab.inShadow(SHORT, (root) => {
      const b = root.querySelector('#nq-boost-slider').getBoundingClientRect();
      return { x: b.left, y: b.top + b.height / 2, w: b.width };
    });
    await tab.clickAt(r.x + 8 + ((r.w - 16) * (percent - 100)) / 300, r.y);
  };
  /** Our button and the site's first one: same line, ours directly above. */
  const checkPlace = async (first) => {
    const [ours, like] = await tab.eval(
      (a, b) => [a, b].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + r.width / 2, top: r.top, bottom: r.bottom }; }),
      SHORT,
      first,
    );
    assert.ok(Math.abs(ours.x - like.x) <= 1, `aligned: ${ours.x} and ${like.x}`);
    assert.ok(ours.bottom <= like.top + 4 && like.top - ours.bottom < 30, `above: ${ours.bottom} and ${like.top}`);
  };

  test('YouTube Shorts: one button above Like holds everything', async () => {
    await tab.goto('https://m.youtube.com/shorts/SSSSSSSSSSS');
    await waitFor(isShown, { label: 'button' });
    assert.equal(await has(FLOAT), false);
    assert.equal(await visible(SHORT, '.panel'), false, 'closed until tapped');
    await checkPlace('.rail button');
    await openPanel();
    await tab.clickShadow(SHORT, '#nq-add');
    await waitFor(async () => (await label(SHORT, '#nq-add')) === '✓ Queued', { label: 'queued mark' });
    assert.equal((await getState()).playlists[0].items[0].url, watch('S'));
    await tab.clickShadow(SHORT, '#nq-speed');
    await waitFor(async () => (await label(SHORT, '#nq-short')) === '2×', { label: 'speed on the button' });
    await drag(200);
    assert.ok((await heard()).rms > normal * 1.6);
    await tab.screenshot('test-output/mock-shorts.png');

    await tab.eval(() => window.app.go('/shorts/TTTTTTTTTTT'));
    await waitFor(async () => !(await visible(SHORT, '.panel')), { label: 'panel to close' });
    assert.ok((await heard()).rms < normal * 1.1, 'the next Short is at normal volume');
    assert.equal(await label(SHORT, '#nq-short'), '2×', 'speed stays');
  });

  test('Instagram: queues the reel on screen, not the one in the address bar', async () => {
    await tab.goto('https://www.instagram.com/reels/');
    await openPanel();
    await checkPlace('.rail [role=button] svg');
    await tab.eval(() => window.app.swipe());
    await waitFor(async () => !(await visible(SHORT, '.panel')), { label: 'panel to close' });
    await sleep(1200);
    await openPanel();
    await tab.clickShadow(SHORT, '#nq-add');
    await waitFor(async () => (await label(SHORT, '#nq-add')) === '✓ Queued', { label: 'queued mark' });
    await tab.screenshot('test-output/mock-reels.png');
    await swipe(2);
    await openPanel();
    assert.equal(await label(SHORT, '#nq-add'), '+ Queue');
    await tab.clickShadow(SHORT, '#nq-add');
    const items = await waitFor(async () => {
      const list = (await getState()).playlists[1].items;
      return list.length === 2 && list;
    }, { label: 'both reels' });
    assert.deepEqual(items.map((i) => i.canonicalUrl), [reel(1), reel(2)]);
    assert.deepEqual(items.map((i) => i.title), ['Baby giraffe hangs on', 'Reel by plain']);
    assert.deepEqual(items.map((i) => i.directMediaUrl), ['', ''], 'file links expire');
  });

  test('Instagram: boost works on its files and ends with the reel', async () => {
    await tab.goto('https://www.instagram.com/reels/');
    await tab.eval(() => { window.app.sound = true; document.querySelectorAll('video').forEach((v) => { v.muted = false; }); });
    await openPanel();
    const before = await tab.eval(() => document.querySelector('video').currentTime);
    await drag(300);
    await waitFor(async () => /%/.test(await label(SHORT, '#nq-short')), { label: 'boost on' });
    assert.ok((await heard()).rms > normal * 2.4);
    assert.ok((await tab.eval(() => document.querySelector('video').currentTime)) > before, 'carries on from the same spot');
    await swipe(1);
    assert.equal(await label(SHORT, '#nq-short'), '1×');
    await openPanel();
    await drag(200);
    const second = await heard();
    assert.ok(second.rms > normal * 1.6 && second.rms < normal * 2.4, `${second.rms / normal}`);
  });

  test('gets out of the way of dialogs, and floats when asked to', async () => {
    await tab.goto('https://www.instagram.com/reels/');
    await waitFor(isShown, { label: 'button' });
    await tab.eval(() => { window.app.dialog(true); document.body.append(document.createElement('i')); });
    await waitFor(async () => !(await isShown()), { label: 'button to hide' });
    await send({ type: 'UPDATE_SETTINGS', patch: { controlsPlacement: 'floating' } });
    await waitFor(() => has(FLOAT), { label: 'floating button' });
    assert.equal(await has(SHORT), false);
  });
});

describe('+ in the normal feeds', () => {
  const PLUS = '.nq-feed-btn';
  const mark = (post) => tab.eval((s) => document.querySelector(s)?.textContent ?? null, `${post} ${PLUS}`);
  const saved = async () => (await getState()).playlists[1].items;
  /** Our button sits in the top right corner of the picture. */
  const inCorner = (post) =>
    tab.eval((p, s) => {
      const b = document.querySelector(`${p} ${s}`).getBoundingClientRect();
      const box = document.querySelector(`${p} .box`).getBoundingClientRect();
      return Math.round(b.top - box.top) === 8 && Math.round(box.right - b.right) === 8 && b.width === 48;
    }, post, PLUS);

  test('Instagram: one tap saves the reel of that post, and nothing opens', async () => {
    await tab.goto('https://www.instagram.com/');
    await waitFor(async () => (await mark('#reel')) === '+' && (await mark('#post')) === '+', { label: 'buttons' });
    assert.equal(await inCorner('#reel'), true);
    assert.equal(await mark('#photo'), null, 'photos have none');
    assert.equal(await mark('#unclear'), null, 'none where it is not clear which reel it is');
    await tab.click(`#reel ${PLUS}`);
    await waitFor(async () => (await mark('#reel')) === '✓', { label: 'mark' });
    await tab.screenshot('test-output/mock-feed-instagram.png');
    await tab.click(`#post ${PLUS}`);
    const items = await waitFor(async () => { const l = await saved(); return l.length === 2 && l; }, { label: 'both' });
    assert.deepEqual(items.map((i) => i.canonicalUrl), [reel(0), reel(1)]);
    assert.deepEqual(items.map((i) => i.title), ['Dancing at home', 'Baby giraffe hangs on']);
    assert.deepEqual(items.map((i) => i.author), ['anna.b', 'zoo']);
    assert.deepEqual(await tab.eval(() => window.app.opened), [], 'the site never saw the taps');
    assert.equal(await tab.url(), 'https://www.instagram.com/');
    assert.equal((await getState()).playlists[0].items.length, 0);
  });

  test('Facebook: the same, by the number of the video', async () => {
    await tab.goto('https://www.facebook.com/');
    await waitFor(async () => (await mark('#reel')) === '+' && (await mark('#still')) === '+', { label: 'buttons' });
    assert.equal(await inCorner('#reel'), true);
    assert.equal(await mark('#ad'), null, 'ads carry no number');
    await tab.click(`#reel ${PLUS}`);
    await waitFor(async () => (await mark('#reel')) === '✓', { label: 'mark' });
    await tab.click(`#still ${PLUS}`);
    const items = await waitFor(async () => { const l = await saved(); return l.length === 2 && l; }, { label: 'both' });
    assert.deepEqual(items.map((i) => i.canonicalUrl), [facebookReel(0), facebookReel(1)]);
    assert.deepEqual(items.map((i) => i.title), ['Dancing at home', 'Reel by zoo']);
    assert.deepEqual(await tab.eval(() => window.app.opened), []);
    assert.equal(await has(FLOAT) && (await visible(FLOAT, '#nq-add')), false, 'the feed itself cannot be queued');
  });

  test('a post that turns into another one while scrolling is not mixed up', async () => {
    for (const [url, expected] of [['https://www.instagram.com/', reel(2)], ['https://www.facebook.com/', facebookReel(2)]]) {
      await send({ type: 'IMPORT_STATE', data: {} });
      await tab.goto(url);
      await waitFor(async () => (await mark('#reel')) === '+', { label: 'button' });
      await tab.click(`#reel ${PLUS}`);
      await waitFor(async () => (await mark('#reel')) === '✓', { label: 'mark' });
      await tab.eval(() => window.app.recycle());
      await waitFor(async () => (await mark('#reel')) === '+', { label: 'the mark to go' });
      await tab.click(`#reel ${PLUS}`);
      await waitFor(async () => (await saved()).at(-1)?.canonicalUrl === expected, { label: 'the new one' });
    }
  });

  test('can be turned off, and leaves the page alone when idle', async () => {
    await tab.goto('https://www.instagram.com/');
    await waitFor(async () => (await mark('#reel')) === '+', { label: 'button' });
    await sleep(1500);
    const changes = await tab.eval(async () => {
      let n = 0;
      const o = new MutationObserver((l) => { n += l.length; });
      o.observe(document.body, { childList: true, subtree: true });
      await new Promise((r) => setTimeout(r, 4000));
      o.disconnect();
      return n;
    });
    assert.equal(changes, 0, 'no busy loop between us and the page');
    await send({ type: 'UPDATE_SETTINGS', patch: { showThumbnailButtons: false } });
    await waitFor(async () => (await mark('#reel')) === null, { label: 'button to go' });
  });
});

describe('volume boost', () => {
  test('makes this video louder by the amount shown, without changing pitch', async () => {
    await land('A');
    await setBoost(200);
    const shown = parseInt(await label(BAR, '#nq-boost'), 10);
    assert.ok(shown >= 180 && shown <= 220, `slider landed on ${shown}%`);
    const normal = 0.1 / Math.SQRT2;
    const loud = await heard();
    assert.ok(Math.abs(loud.rms / normal / (shown / 100) - 1) < 0.08, `gain ${loud.rms / normal} for ${shown}%`);
    assert.ok(Math.abs(loud.freq - 440) < 10, `pitch ${loud.freq}`);

    await tab.eval(() => {
      document.querySelector('video').playbackRate = 2;
    });
    const fast = await heard();
    assert.ok(Math.abs(fast.freq - 440) < 25, `pitch at 2x ${fast.freq}`);
    assert.ok(fast.rms > normal * 1.4, `still loud at 2x ${fast.rms / normal}`);
    await tab.screenshot('test-output/mock-boost.png');
  });

  test('never carries over to the next video', async () => {
    await send({ type: 'ADD_TO_QUEUE', item: { url: watch('B'), title: 'Video B' } });
    await land('A');
    await setBoost(390);
    const normal = 0.1 / Math.SQRT2;
    assert.ok((await heard()).rms > normal * 3);

    // Record the loudest moment from here on, including the hand-over itself.
    await tab.eval(() => {
      window.__peakAfter = 0;
      const v = document.querySelector('video');
      const watchId = () => window.app.id[0] === 'B' && v.currentTime > 0.45;
      setInterval(() => {
        if (watchId()) window.__peakAfter = Math.max(window.__peakAfter, window.__measure().rms);
      }, 40);
      v.currentTime = v.duration - 1.6;
    });
    await isPlaying('B');
    await sleep(2500);
    const peak = await tab.eval(() => window.__peakAfter);
    assert.ok(peak > normal * 0.8 && peak < normal * 1.15, `next video plays at ${peak / normal} of normal`);
    await waitFor(async () => (await label(BAR, '#nq-boost')) === 'Boost', { label: 'button to reset' });
    assert.equal(await visible(BAR, '#nq-volume'), false);
  });

  test('going back to the boosted video starts at normal volume too', async () => {
    await land('A');
    await setBoost(300);
    await waitFor(async () => /%/.test(await label(BAR, '#nq-boost')), { label: 'boost on' });
    await tab.eval(() => window.app.go('/watch?v=CCCCCCCCCCC'));
    await isPlaying('C');
    await tab.eval(() => window.app.go('/watch?v=AAAAAAAAAAA'));
    await isPlaying('A');
    const normal = 0.1 / Math.SQRT2;
    const now = await heard();
    assert.ok(now.rms < normal * 1.1, `${now.rms / normal}`);
  });

  test('ads play at normal volume and the boost comes back afterwards', async () => {
    await land('A');
    await setBoost(300);
    const normal = 0.1 / Math.SQRT2;
    assert.ok((await heard()).rms > normal * 2.4);
    const ad = (on) => tab.eval((v) => document.getElementById('movie_player').classList.toggle('ad-showing', v), on);
    await ad(true);
    assert.ok((await heard()).rms < normal * 1.1, 'ad is not boosted');
    await ad(false);
    assert.ok((await heard()).rms > normal * 2.4, 'boost is back');
  });

  test('offers to match normal volume on quiet videos only', async () => {
    await land('Q'); // 12 dB under YouTube's normal level
    await waitFor(() => visible(BAR, '#nq-boost .hint'), { label: 'quiet-video hint' });
    await tab.clickShadow(BAR, '#nq-boost');
    await waitFor(() => visible(BAR, '#nq-boost-match'), { label: 'match button' });
    await tab.clickShadow(BAR, '#nq-boost-match');
    await waitFor(async () => (await label(BAR, '#nq-boost')) === '400%', { label: 'matched' });
    await tab.clickShadow(BAR, '#nq-boost-reset');
    await waitFor(async () => (await label(BAR, '#nq-boost')) === 'Boost', { label: 'reset' });

    await land('A');
    assert.equal(await visible(BAR, '#nq-boost .hint'), false);
    await tab.clickShadow(BAR, '#nq-boost');
    assert.equal(await visible(BAR, '#nq-boost-match'), false);
  });
});

describe('autoplay blocked, as in stock Firefox for Android', () => {
  let strict;
  after(() => strict?.close());

  test('one tap is enough: the rest of the queue follows by itself', async () => {
    strict = await Firefox.launch({ autoplayAllowed: false });
    await strict.route(HOSTS, serve);
    const ctl = await strict.newTab(`${EXT_BASE}src/popup/popup.html`);
    for (const c of ['A', 'B', 'C']) {
      await ctl.eval((m) => browser.runtime.sendMessage(m), {
        type: 'ADD_TO_QUEUE',
        item: { url: watch(c), title: `Video ${c}` },
      });
    }
    const t = await strict.openTab(ctl, HOME);
    const plays = (c) =>
      waitFor(
        () =>
          t.eval((id) => {
            const v = document.querySelector('video');
            return window.app.id === id && !v.paused && !v.muted && v.currentTime > 0.1;
          }, vid(c)),
        { label: `video ${c}`, timeout: 15000 },
      );
    await t.click('#to-A');
    await plays('A');
    // Now away in another tab, as when browsing or with the screen off
    await strict.openTab(ctl, 'https://news.example.com/story?none');
    for (const c of ['B', 'C']) {
      await sleep(1500);
      await t.eval(() => {
        const v = document.querySelector('video');
        v.currentTime = v.duration - 1.6;
      });
      await plays(c);
    }
  });
});
