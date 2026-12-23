/**
 * Loads the extension on live YouTube in real Firefox, checks that the built-in controls find
 * their place, and saves screenshots to test-output/. YouTube changes its layout now and then;
 * this is how to notice.
 *
 *   node scripts/live-firefox.js
 */

import { EXT_BASE, Firefox, sleep, waitFor } from '../tests/firefox/harness.js';

const BAR = '#speedqueue-page-controls';
const HEADER = '#speedqueue-header-button';
let failed = false;
const check = (name, ok, detail = '') => {
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${detail}`);
};

for (const { name, mobile, width, height, dark } of [
  { name: 'mobile', mobile: true, width: 360, height: 780, dark: false },
  { name: 'mobile-dark', mobile: true, width: 412, height: 860, dark: true },
  { name: 'desktop', mobile: false, width: 1280, height: 860, dark: false },
]) {
  const fx = await Firefox.launch({ mobile, prefs: { 'ui.systemUsesDarkTheme': dark ? 1 : 0 } });
  try {
    const ctl = await fx.newTab(`${EXT_BASE}src/popup/popup.html`);
    const send = (m) => ctl.eval((x) => browser.runtime.sendMessage(x), m);
    await send({
      type: 'ADD_TO_QUEUE',
      item: { url: 'https://m.youtube.com/watch?v=jNQXAC9IVRw', title: 'Me at the zoo' },
    });
    const tab = await fx.newTab();
    await tab.setViewport(width, height);
    const origin = `https://${mobile ? 'm' : 'www'}.youtube.com`;
    const at = (sel) =>
      tab.eval((s) => {
        const r = document.querySelector(s)?.getBoundingClientRect();
        return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
      }, sel);
    const shot = (n) => tab.screenshot(`test-output/live-${name}-${n}.png`);

    await tab.goto(`${origin}/watch?v=dQw4w9WgXcQ`, 'none').catch(() => {});
    const bar = await waitFor(() => at(BAR), { timeout: 20000, label: 'controls' }).catch(() => null);
    check(`${name}: controls under the video`, bar && bar.h > 40, JSON.stringify(bar));
    await sleep(5000);
    check(`${name}: top bar button`, (await at(HEADER))?.w > 30, JSON.stringify(await at(HEADER)));
    console.log(
      await tab.inShadow(BAR, (r) => r.querySelector('.panel').innerText.replace(/\n/g, ' | ')),
      JSON.stringify(
        await tab.eval(() => ({
          title: document.title,
          wide: document.documentElement.scrollWidth - innerWidth,
          t: document.querySelector('video')?.currentTime,
          status: document.getElementById('movie_player')?.getPlayerResponse?.()?.playabilityStatus?.status,
          loudness: document.getElementById('movie_player')?.getPlayerResponse?.()?.playerConfig?.audioConfig?.loudnessDb,
        })),
      ),
    );
    await shot('watch');
    await tab.clickShadow(BAR, '#nq-boost');
    await sleep(600);
    const slider = await tab.inShadow(BAR, (r) => {
      const b = r.querySelector('#nq-boost-slider').getBoundingClientRect();
      return { x: b.x + b.width * 0.35, y: b.y + b.height / 2 };
    });
    await tab.clickAt(slider.x, slider.y);
    await sleep(1500);
    console.log('boost:', await tab.inShadow(BAR, (r) => r.querySelector('#nq-boost').innerText));
    await shot('boost');

    await tab.goto(`${origin}/results?search_query=lofi`, 'none').catch(() => {});
    await sleep(7000);
    check(`${name}: top bar button on search`, (await at(HEADER))?.w > 30, JSON.stringify(await at(HEADER)));
    check(`${name}: nothing else on search`, !(await at(BAR)) && !(await at('#nextqueue-floating-pill-host')));
    await shot('search');
  } catch (e) {
    failed = true;
    console.error(name, e);
  } finally {
    await fx.close();
  }
}
process.exit(failed ? 1 : 0);
