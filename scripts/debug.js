import { EXT_BASE, Firefox, sleep } from '../tests/firefox/harness.js';
import { HOSTS, serve, watch } from '../tests/firefox/site.js';
const fx = await Firefox.launch();
await fx.route(HOSTS, serve);
const t = await fx.newTab();
await t.setViewport(360, 740);
for (const mode of ['go', 'same-src-only', 'pause-long']) {
await t.goto(watch('A'));
await t.eval(() => {
  window.__g = [];
  const cg = AudioContext.prototype.createGain;
  AudioContext.prototype.createGain = function () { const g = cg.call(this); window.__g.push(g); return g; };
});
await sleep(2500);
await t.clickShadow('#speedqueue-page-controls', '#nq-boost');
await sleep(300);
const r = await t.inShadow('#speedqueue-page-controls', (root) => { const b = root.querySelector('#nq-boost-slider').getBoundingClientRect(); return { x: b.left + b.width * 0.66, y: b.top + 20 }; });
await t.clickAt(r.x, r.y);
await sleep(1000);
const out = await t.eval(async (m) => {
  const log = [];
  const v = document.querySelector('video');
  const t0 = performance.now();
  const snap = (n) => { const x = window.__measure(); log.push([Math.round(performance.now() - t0), n, x && x.rms.toFixed(4), window.__g.map((g) => g.gain.value.toFixed(2)).join('/'), window.__tap?.context.state, v.currentTime.toFixed(2), v.paused ? 'P' : '', app.id[0]].join(' ')); };
  for (const e of ['emptied', 'loadstart', 'play', 'playing', 'pause']) v.addEventListener(e, () => snap(e));
  snap('start');
  if (m === 'go') app.go('/watch?v=CCCCCCCCCCC');
  if (m === 'same-src-only') { const s = v.src; v.src = s; v.play(); }
  if (m === 'pause-long') { v.pause(); setTimeout(() => v.play(), 1500); }
  for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 200)); snap(''); }
  if (m === 'go') { app.go('/watch?v=AAAAAAAAAAA'); for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 200)); snap(''); } }
  return log;
}, mode);
console.log(mode + '\n' + out.join('\n'));
}
await fx.close();
process.exit(0);
