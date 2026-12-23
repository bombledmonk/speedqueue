/**
 * "Does the queue continue when it should, and stay out of the way when it should not?"
 * Real Firefox, real tabs, real media events. See site.js for the stand-in YouTube.
 */

import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EXT_BASE, Firefox, sleep, waitFor } from './harness.js';
import { HOME, HOSTS, SOUND_URL, facebookReel, reel, serve, vid, watch } from './site.js';

let fx;
let remote; // an extension page we use to read state and to press "popup" buttons

const send = (msg) => remote.eval((m) => browser.runtime.sendMessage(m), msg);
const getState = async () => (await send({ type: 'GET_STATE' })).state;
const letterOf = (item) => item?.url.match(/v=(\w)/)?.[1] ?? null;

const open = (url) => fx.openTab(remote, url);

async function queue(...letters) {
  for (const c of letters) {
    const res = await send({ type: 'ADD_TO_QUEUE', item: { url: watch(c), title: `Video ${c}` } });
    assert.ok(res.ok);
  }
}

const nowPlaying = (tab) =>
  tab.eval(() => {
    const v = document.querySelector('video');
    return v && !v.paused && v.currentTime > 0.1 ? `${window.app.kind}:${window.app.id[0]}` : null;
  });

/** Video is really playing in this tab, and the extension has caught up with that. */
async function plays(tab, letter) {
  await waitFor(async () => (await nowPlaying(tab)) === `watch:${letter}`, {
    label: `video ${letter} to play`,
    timeout: 15000,
  });
  await waitFor(
    async () => {
      const s = await getState();
      if (!s.playback.isPlaying) return false;
      const url = s.playback.detour?.url || s.playlists.flatMap((p) => p.items).find((i) => i.id === s.currentItemId)?.url;
      return url?.includes(vid(letter));
    },
    { label: `the queue to notice video ${letter}`, timeout: 8000 },
  );
}

/** Jump close to the end and let the video finish by itself. */
const nearlyFinish = (tab, left = 1.6) =>
  tab.eval((s) => {
    const v = document.querySelector('video');
    v.currentTime = v.duration - s;
  }, left);

const log = (tab) => tab.eval(() => window.app.log);
const pause = (tab) => tab.eval(() => document.querySelector('video').pause());
const tapLink = (tab, letter) => tab.click(`#to-${letter}`);
const activeUrl = () =>
  remote.eval(async () => (await browser.tabs.query({ active: true, currentWindow: true }))[0].url);

before(async () => {
  fx = await Firefox.launch();
  await fx.route(HOSTS, serve);
  remote = await fx.newTab(`${EXT_BASE}src/popup/popup.html`);
});
after(() => fx?.close());

beforeEach(async () => {
  await send({ type: 'IMPORT_STATE', data: {} });
});
afterEach(async () => {
  const known = new Set([remote.context]);
  for (const tab of await fx.tabs()) {
    if (!known.has(tab.context) && tab.currentUrl !== 'about:home') await tab.close().catch(() => {});
  }
  await sleep(200);
});

describe('one tab', () => {
  test('landing on a video that is not queued: the queue starts when it ends', async () => {
    await queue('A', 'B');
    const tab = await open(watch('X'));
    await plays(tab, 'X');
    await nearlyFinish(tab);
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await plays(tab, 'B');
  });

  test('landing on a queued video plays it once and nothing before it is lost', async () => {
    await queue('A', 'B', 'C');
    const tab = await open(watch('B'));
    await plays(tab, 'B');
    await nearlyFinish(tab);
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await plays(tab, 'C');
    assert.deepEqual(
      (await log(tab)).filter((e) => !e.includes(' ')),
      ['B', 'A', 'C'],
    );
  });

  test('tapping videos in the feed', async () => {
    await queue('A', 'B');
    const tab = await open(HOME);
    await tapLink(tab, 'C');
    await plays(tab, 'C');
    await nearlyFinish(tab);
    await plays(tab, 'A');
  });

  test('wandering off to another video mid-queue comes back to the next one', async () => {
    await queue('A', 'B');
    await send({ type: 'SELECT_ITEM', index: 0 });
    const tab = await waitFor(async () => (await fx.tabs()).find((t) => t.currentUrl.includes(vid('A'))), {
      label: 'a tab playing A',
    });
    await plays(tab, 'A');
    await tab.eval((u) => window.app.go(u), `/watch?v=${vid('X')}`);
    await plays(tab, 'X');
    const s = await getState();
    assert.equal(s.playlists[0].items[0].title, 'Video A', 'X must not overwrite the queued title');
    assert.equal(s.playback.detour.title, 'Video X');
    await nearlyFinish(tab);
    await plays(tab, 'B');
  });

  test("YouTube's own autoplay does not beat the queue", async () => {
    await queue('A', 'B');
    const tab = await open(watch('A'));
    await tab.eval(() => {
      window.app.autonav = true;
    });
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await plays(tab, 'B');
    assert.ok(!(await log(tab)).includes('Z'), 'the recommendation never started');
  });

  test('when the queue is finished the site carries on by itself', async () => {
    await queue('A');
    const tab = await open(watch('A'));
    await tab.eval(() => {
      window.app.autonav = true;
    });
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await plays(tab, 'Z');
  });

  test('reloading the page keeps the queue going', async () => {
    await queue('A', 'B');
    const tab = await open(watch('A'));
    await plays(tab, 'A');
    await tab.goto(watch('A'));
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await plays(tab, 'B');
  });

  test('jumping straight to the end still continues', async () => {
    await queue('A', 'B');
    const tab = await open(watch('A'));
    await plays(tab, 'A');
    await nearlyFinish(tab, 0.05);
    await plays(tab, 'B');
  });

  test('removed videos are skipped', async () => {
    await queue('A', 'B', 'C');
    const tab = await open(watch('A'));
    await tab.eval(() => window.app.unavailable.push('B'));
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await plays(tab, 'C');
  });

  test('an ad ending is not the video ending', async () => {
    await queue('A', 'B');
    const tab = await open(watch('A'));
    await plays(tab, 'A');
    await tab.eval(() => document.getElementById('movie_player').classList.add('ad-showing'));
    await nearlyFinish(tab, 0.5);
    await sleep(2500);
    assert.equal(letterOf({ url: await tab.url() }), 'A');
  });
});

describe('listening in one tab, browsing in another', () => {
  test('the queue continues in the background tab and leaves the other one alone', async () => {
    await queue('A', 'B', 'C');
    const player = await open(watch('A'));
    await plays(player, 'A');
    const browsing = await open(HOME); // feed previews play and end here all the time
    await sleep(1500);
    await nearlyFinish(player);
    await plays(player, 'B');
    await nearlyFinish(player);
    await plays(player, 'C');
    assert.equal(await browsing.url(), HOME);
    assert.equal(await activeUrl(), HOME, 'the tab in front stays in front');
  });

  test('a video opened on the side ends without touching the queue', async () => {
    await queue('A', 'B');
    const player = await open(watch('A'));
    await plays(player, 'A');
    const side = await open(watch('X'));
    await waitFor(async () => (await nowPlaying(side)) === 'watch:X', { label: 'side video' });
    await nearlyFinish(side);
    await waitFor(async () => (await log(side)).includes('X ended'), { label: 'side video to end' });
    await sleep(2000);
    assert.equal(letterOf({ url: await side.url() }), 'X');
    await plays(player, 'A');
    await nearlyFinish(player);
    await plays(player, 'B');
  });

  test('after pausing the first tab, the queue follows to the tab being watched', async () => {
    await queue('A', 'B');
    const first = await open(watch('A'));
    await plays(first, 'A');
    await pause(first);
    const second = await open(watch('X'));
    await plays(second, 'X');
    await nearlyFinish(second);
    await plays(second, 'B');
    assert.equal(letterOf({ url: await first.url() }), 'A');
    assert.equal(await nowPlaying(first), null);
  });

  test('both playing, then the first is paused: the queue still follows', async () => {
    await queue('A', 'B');
    const first = await open(watch('A'));
    await plays(first, 'A');
    const second = await open(watch('X'));
    await waitFor(async () => (await nowPlaying(second)) === 'watch:X', { label: 'second video' });
    await pause(first);
    await plays(second, 'X');
    await nearlyFinish(second);
    await plays(second, 'B');
  });

  test('closing the player tab: the next video watched anywhere picks the queue up', async () => {
    await queue('A', 'B');
    const first = await open(watch('A'));
    await plays(first, 'A');
    await first.close();
    await sleep(300);
    const second = await open(watch('X'));
    await plays(second, 'X');
    await nearlyFinish(second);
    await plays(second, 'B');
  });

  test('taking the player tab to an unrelated site lets go of it', async () => {
    await queue('A', 'B');
    const tab = await open(watch('A'));
    await plays(tab, 'A');
    await tab.goto('https://news.example.com/story?none');
    await waitFor(async () => (await getState()).playerTabId === null, { label: 'tab to be released' });
    await send({ type: 'NEXT_TRACK', auto: false });
    await waitFor(async () => (await fx.tabs()).some((t) => t.currentUrl.includes(vid('B'))), {
      label: 'B in a tab of its own',
    });
    assert.match(await tab.url(), /news\.example/);
  });
});

describe('things that must never start the queue', () => {
  const quiet = async (tab, ms = 5000) => {
    const before = await tab.url();
    await sleep(ms);
    assert.equal(await tab.url(), before);
    assert.equal((await getState()).currentItemId, null);
  };

  test('feed previews', async () => {
    await queue('A');
    const tab = await open(HOME);
    await quiet(tab);
    assert.ok((await log(tab)).includes('preview:P ended'), 'a preview really did finish');
  });

  test('Shorts', async () => {
    await queue('A');
    const tab = await open(HOME);
    await tab.eval(() => {
      window.app.shortsNoLoop = true;
      window.app.go('/shorts/SSSSSSSSSSS');
    });
    await quiet(tab);
    assert.ok((await log(tab)).includes('shorts:S ended'));
  });

  test('Instagram reels, even long ones with the sound on', async () => {
    await queue('A');
    const tab = await open('https://www.instagram.com/reels/');
    await tab.eval(() => {
      document.querySelector('video').muted = false;
    });
    await sleep(1200);
    await nearlyFinish(tab);
    await quiet(tab);
    assert.ok((await log(tab)).some((l) => l.endsWith(' ended')));
  });

  test('muted, looping and short clips on other sites', async () => {
    await queue('A');
    for (const q of ['muted&seconds=31', 'loop&seconds=31', 'seconds=4']) {
      const tab = await open(`https://news.example.com/story?${q}`);
      await waitFor(async () => (await log(tab)).includes('played'), { label: 'clip to play' });
      await nearlyFinish(tab, 1);
      await quiet(tab, 2500);
      await tab.close();
    }
  });
});

describe('Videos and Reels are two queues that never mix', () => {
  const saveReels = async (...urls) => {
    for (const url of urls) {
      assert.equal((await send({ type: 'ADD_TO_QUEUE', item: { url } })).lane, 'reels');
    }
  };
  const playReels = () => send({ type: 'NEXT_TRACK', auto: false, lane: 'reels', focusTab: true });
  /** The tab showing this reel, once it plays with sound and the extension has noticed. */
  const playsReel = async (url) => {
    const id = url.match(/reel\/([^/]+)/)[1];
    const tab = await waitFor(async () => (await fx.tabs()).find((t) => t.currentUrl.includes(id)), {
      label: `reel ${id} to open`,
      timeout: 15000,
    });
    await waitFor(
      () => tab.eval(() => { const v = document.querySelector('video'); return !v.paused && !v.muted && v.currentTime > 0.4; }),
      { label: `reel ${id} to play with sound`, timeout: 15000 },
    );
    await waitFor(async () => {
      const s = await getState();
      return s.lane === 'reels' && s.playback.isPlaying && s.playlists[1].items.find((i) => i.id === s.currentItemId)?.canonicalUrl === url;
    }, { label: `the queue to notice reel ${id}` });
    return tab;
  };

  test('a reel leads to the next reel, on either site, and never to a video', async () => {
    await queue('A', 'B');
    await saveReels(reel(1), facebookReel(0), reel(2));
    await playReels();
    const tab = await playsReel(reel(1));
    const count = (await fx.tabs()).length;
    await nearlyFinish(tab);
    await playsReel(facebookReel(0));
    await nearlyFinish(tab);
    await playsReel(reel(2));
    await nearlyFinish(tab);
    await waitFor(async () => (await log(tab)).some((l) => l.endsWith(' ended')), { label: 'the last reel to end' });
    await sleep(3000);
    assert.match(await tab.url(), /instagram\.com/, 'after the last one you are simply on Instagram');
    assert.equal((await fx.tabs()).length, count, 'all in one tab');
    assert.ok(!(await fx.tabs()).some((t) => t.currentUrl.includes('youtube')));
    const videos = await send({ type: 'SHOW_LANE', lane: 'videos' });
    assert.equal(videos.state.currentItemId, null, 'the videos are still waiting');
    assert.equal(videos.state.playlists[0].items.length, 2);
  });

  test('a video never leads to a reel', async () => {
    await queue('A');
    await saveReels(reel(1));
    const tab = await open(watch('A'));
    await tab.eval(() => {
      window.app.autonav = true;
    });
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await plays(tab, 'Z'); // YouTube carries on by itself
    await nearlyFinish(tab);
    await sleep(4000);
    assert.match(await tab.url(), /youtube/);
    assert.ok(!(await fx.tabs()).some((t) => t.currentUrl.includes('instagram')));
  });

  test('Shorts and videos do play into each other, in the order added', async () => {
    await send({ type: 'ADD_TO_QUEUE', item: { url: 'https://www.youtube.com/shorts/SSSSSSSSSSS', title: 'Short' } });
    await queue('A');
    await saveReels(reel(1));
    await send({ type: 'ADD_TO_QUEUE', item: { url: 'https://www.youtube.com/shorts/TTTTTTTTTTT', title: 'Short' } });
    await send({ type: 'SELECT_ITEM', index: 0, focusTab: true });
    const tab = await waitFor(async () => (await fx.tabs()).find((t) => t.currentUrl.includes(vid('S'))), { label: 'the Short' });
    for (const c of ['S', 'A', 'T']) {
      await plays(tab, c);
      if (c !== 'T') await nearlyFinish(tab);
    }
  });

  test('watching reels in between: the video waits where it was, at its own speed', async () => {
    await queue('A', 'B');
    await saveReels(reel(1), reel(2));
    await send({ type: 'SELECT_ITEM', index: 0, focusTab: true });
    const video = await waitFor(async () => (await fx.tabs()).find((t) => t.currentUrl.includes(vid('A'))), { label: 'video tab' });
    await plays(video, 'A');
    await send({ type: 'UPDATE_SETTINGS', patch: { playbackRate: 2 } });
    await video.eval(() => {
      document.querySelector('video').currentTime = 20;
    });

    await playReels();
    const reels = await playsReel(reel(1));
    await waitFor(async () => (await nowPlaying(video)) === null, { label: 'the video to pause' });
    assert.equal(await reels.eval(() => document.querySelector('video').playbackRate), 1, 'reels at normal speed');
    await send({ type: 'UPDATE_SETTINGS', patch: { playbackRate: 1.5 } });
    await waitFor(() => reels.eval(() => document.querySelector('video').playbackRate === 1.5), { label: 'faster reel' });
    await nearlyFinish(reels);
    await playsReel(reel(2));
    assert.equal(await reels.eval(() => document.querySelector('video').playbackRate), 1.5);

    await send({ type: 'PLAYER_CONTROL', action: 'play', lane: 'videos', focusTab: true });
    await waitFor(async () => (await nowPlaying(video)) === 'watch:A', { label: 'the video to go on' });
    const v = await video.eval(() => ({ t: document.querySelector('video').currentTime, rate: document.querySelector('video').playbackRate }));
    assert.ok(v.t > 19 && v.t < 30, `goes on at ${v.t}`);
    assert.equal(v.rate, 2);
    await waitFor(() => reels.eval(() => document.querySelector('video').paused), { label: 'the reel to pause' });
    await nearlyFinish(video);
    await waitFor(async () => (await nowPlaying(video)) === 'watch:B', { label: 'video B', timeout: 15000 });
  });

  test('very short reels that repeat by themselves still move on', async () => {
    await saveReels(reel(3), reel(1));
    await playReels();
    await playsReel(reel(3));
    await playsReel(reel(1));
  });

  test('the queue page: switch, Play reels, and a podcast that plays on meanwhile', async () => {
    await send({ type: 'ADD_TO_QUEUE', item: { url: SOUND_URL, title: 'Episode' } });
    await saveReels(reel(1), reel(2));
    const page = await open(`${EXT_BASE}src/player/player.html`);
    const text = (sel) => page.eval((s) => document.querySelector(s).textContent.trim(), sel);
    const titles = () => page.eval(() => [...document.querySelectorAll('#queue-list .title')].map((e) => e.textContent));
    const shows = (sel) => page.eval((s) => document.querySelector(s).getClientRects().length > 0, sel);
    const episode = () => page.eval(() => { const a = document.getElementById('native-audio'); return !a.paused && a.currentTime > 0.1; });
    await waitFor(async () => (await titles()).length === 1, { label: 'videos' });
    assert.equal(await text('#lane-videos'), 'Videos 1');
    assert.equal(await text('#lane-reels'), 'Reels 2');
    assert.equal(await shows('#btn-play-reels'), false);
    await page.click('.queue-item .queue-main');
    await waitFor(episode, { label: 'episode to play' });

    await page.click('#lane-reels');
    await waitFor(async () => (await titles()).length === 2, { label: 'reels' });
    assert.deepEqual(await titles(), ['Instagram reel', 'Instagram reel']);
    assert.equal(await text('#btn-play-reels'), '▶ Play reels (2)');
    await page.screenshot('test-output/queue-page-reels.png');
    await sleep(700);
    assert.equal(await episode(), true, 'looking at the reels does not stop the podcast');

    await page.click('#btn-play-reels');
    await playsReel(reel(1));
    assert.match(await activeUrl(), /instagram/, 'the reel is in front');
    await waitFor(async () => !(await episode()), { label: 'the podcast to pause' });
    await waitFor(async () => (await text('#btn-play-reels')) === '▶ Play reels (1)', { label: 'count' });

    await page.eval(async () => browser.tabs.update((await browser.tabs.getCurrent()).id, { active: true }).then(() => true));
    await page.click('#lane-videos');
    await waitFor(async () => (await titles())[0] === '▶ Episode', { label: 'videos again' });
    await page.click('#btn-play');
    await waitFor(episode, { label: 'the podcast to go on' });
  });

  test('scrolling the Instagram or Facebook feed never starts anything', async () => {
    await queue('A');
    await saveReels(reel(1));
    for (const url of ['https://www.instagram.com/', 'https://www.facebook.com/']) {
      const tab = await open(url);
      await waitFor(() => tab.eval(() => document.querySelector('video').currentTime > 0.5), { label: 'feed video' });
      await tab.eval(() => window.app.finish());
      await waitFor(async () => (await log(tab)).includes('ended'), { label: 'feed video to end' });
      await sleep(2500);
      assert.equal(await tab.url(), url);
      await tab.close();
    }
  });
});

describe('modes', () => {
  test('a real video on another site continues into the queue', async () => {
    await queue('A');
    const tab = await open('https://news.example.com/story');
    await waitFor(async () => (await log(tab)).includes('played'), { label: 'video to play' });
    await sleep(800);
    await nearlyFinish(tab);
    await waitFor(async () => (await tab.url()).includes(vid('A')), { label: 'the queue to start' });
    await plays(tab, 'A');
  });

  test('stop after this video', async () => {
    await queue('A', 'B');
    const tab = await open(watch('A'));
    await tab.eval(() => {
      window.app.autonav = true;
    });
    await plays(tab, 'A');
    await send({ type: 'SET_SLEEP_TIMER', mode: 'end_of_track' });
    await nearlyFinish(tab);
    await sleep(4000);
    assert.equal(await nowPlaying(tab), null);
    assert.equal(letterOf({ url: await tab.url() }), 'A', "not even YouTube's own autoplay");
    assert.equal((await getState()).sleepTimer.mode, 'off');
  });

  test('repeat one', async () => {
    await queue('A', 'B');
    const tab = await open(watch('A'));
    await plays(tab, 'A');
    await send({ type: 'CYCLE_REPEAT' });
    await send({ type: 'CYCLE_REPEAT' });
    await nearlyFinish(tab);
    await waitFor(
      () => tab.eval(() => { const v = document.querySelector('video'); return !v.paused && v.currentTime > 0.2 && v.currentTime < 10; }),
      { label: 'A to start over' },
    );
    assert.equal(letterOf({ url: await tab.url() }), 'A');
  });

  test('auto-play off means off', async () => {
    await queue('A', 'B');
    await send({ type: 'UPDATE_SETTINGS', patch: { autoAdvance: false } });
    const tab = await open(watch('A'));
    await plays(tab, 'A');
    await nearlyFinish(tab);
    await sleep(3500);
    assert.equal(letterOf({ url: await tab.url() }), 'A');
  });

  test('a podcast file plays in the queue page itself, then hands over to a video', async () => {
    await send({ type: 'ADD_TO_QUEUE', item: { url: SOUND_URL, title: 'Episode' } });
    await queue('A');
    const page = await open(`${EXT_BASE}src/player/player.html`);
    const before = (await fx.tabs()).length;
    await waitFor(() => page.eval(() => document.querySelectorAll('.queue-item').length === 2), { label: 'list' });
    await page.click('.queue-item .queue-main');
    const audio = () =>
      page.eval(() => {
        const a = document.getElementById('native-audio');
        return { playing: !a.paused && a.currentTime > 0.1, duration: a.duration };
      });
    await waitFor(async () => (await audio()).playing, { label: 'episode to play' });
    assert.equal((await fx.tabs()).length, before, 'no second copy of the player');
    await page.eval(() => {
      const a = document.getElementById('native-audio');
      a.currentTime = a.duration - 1;
    });
    await waitFor(async () => (await page.url()).includes(vid('A')), { label: 'hand-over', timeout: 15000 });
    await plays(page, 'A');
  });
});
