import { Firefox, sleep } from '../tests/firefox/harness.js';

const info = () => {
  const p = document.getElementById('movie_player');
  const pathOf = (el) => { const o = []; while (el && el !== document.documentElement) { o.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '')); el = el.parentElement; } return o.join(' < '); };
  const v = document.querySelector('video');
  const r = (s) => { const e = document.querySelector(s); if (!e) return s + ' -'; const q = e.getBoundingClientRect(); return `${s} [${Math.round(q.x)},${Math.round(q.y)} ${Math.round(q.width)}x${Math.round(q.height)}] ${getComputedStyle(e).position} ${pathOf(e)}`; };
  let pr = null; try { pr = p.getPlayerResponse(); } catch (e) { /**/ }
  pr = pr || window.ytInitialPlayerResponse;
  const walk = (n, d) => (d > 4 ? '' : [...n.children].slice(0, 7).map((x) => ' '.repeat(d) + x.tagName.toLowerCase() + (x.id ? '#' + x.id : '') + '.' + String(x.className).slice(0, 70) + ' h=' + Math.round(x.getBoundingClientRect().height) + '\n' + walk(x, d + 1)).join(''));
  const below = document.querySelector('ytm-watch, ytd-watch-flexy');
  return {
    url: location.href, title: document.title, src: v?.currentSrc?.slice(0, 50), paused: v?.paused, t: v?.currentTime, dur: v?.duration, vids: document.querySelectorAll('video').length, vpath: v && pathOf(v), playerClass: p?.className,
    audio: JSON.stringify(pr?.playerConfig?.audioConfig), status: JSON.stringify(pr?.playabilityStatus)?.slice(0, 300), vd: JSON.stringify(p?.getVideoData?.()), vol: v?.volume, yv: p?.getVolume?.(),
    els: ['ytm-watch', 'ytm-single-column-watch-next-results-renderer', 'ytm-slim-video-metadata-section-renderer', '#player-container-id', 'ytm-mobile-topbar-renderer', 'header', '.mobile-topbar-header-content', '.topbar-menu-button-avatar-button', '#above-the-fold', 'ytd-watch-metadata', '#masthead #end', 'ytd-masthead #center'].map(r),
    top: (document.querySelector('ytm-mobile-topbar-renderer, #header-bar, header')?.outerHTML || '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').slice(0, 2600),
    below: below && walk(below, 0),
  };
};
const show = (o) => console.log(Object.entries(o).map(([k, v]) => `${k}: ${Array.isArray(v) ? '\n  ' + v.join('\n  ') : v}`).join('\n'), '\n---------');

for (const mobile of [true, false]) {
  const fx = await Firefox.launch({ extDir: null, mobile });
  try {
    console.log(JSON.stringify((await fx.tabs()).map((x) => x.currentUrl)));
    const t = await fx.newTab().catch(async (e) => { console.log(e.message, fx.log.join('').slice(-1500), JSON.stringify((await fx.tabs()).map((x) => x.currentUrl))); return (await fx.tabs()).at(-1); });
    await t.setViewport(mobile ? 412 : 1280, 860);
    const h = mobile ? 'm' : 'www';
    for (const [n, u] of [['watch', `https://${h}.youtube.com/watch?v=dQw4w9WgXcQ`], ['quiet', `https://${h}.youtube.com/watch?v=jNQXAC9IVRw`], ['search', `https://${h}.youtube.com/results?search_query=lofi`]]) {
      console.log('->', u); await t.goto(u, 'none').catch((e) => console.log('nav', e.message));
      await sleep(9000);
      const o = await t.eval(info);
      if (n !== 'watch') o.below = '';
      show(o);
      await t.screenshot(`test-output/${h}-${n}.png`);
    }
  } catch (e) {
    console.error(e);
  } finally {
    await fx.close();
  }
}
process.exit(0);
