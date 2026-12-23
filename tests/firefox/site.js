/**
 * A stand-in for the web, served through Firefox's own network stack so the extension sees real
 * youtube.com URLs. It copies the parts of mobile YouTube the extension depends on: one <video>
 * element reused for every video, in-page navigation, feed previews that run in the same player,
 * page metadata that lags behind the video, and autoplay of recommendations.
 */

/** Video ids are one letter repeated, so tests can talk about video "A", "B"... */
export const vid = (letter) => letter.repeat(11);
export const watch = (letter) => `https://m.youtube.com/watch?v=${vid(letter)}`;
export const HOME = 'https://m.youtube.com/';
export const SOUND_URL = 'https://media.example.com/episode.wav';

/** Sine-wave WAV. Runs both here and inside the test pages. */
function makeWav(seconds, amplitude = 0.1, freq = 440) {
  const rate = 8000;
  const n = Math.floor(seconds * rate);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    v.setInt16(44 + i * 2, Math.sin((2 * Math.PI * freq * i) / rate) * amplitude * 32767, true);
  }
  return buf;
}

// Everything that reaches the speakers through Web Audio is also sent to an analyser, so tests
// can measure what the user would actually hear.
function installAudioTap() {
  // Only contexts that carry the video: there is also a silent one that keeps Android awake.
  const carriesVideo = new WeakSet();
  const createSource = AudioContext.prototype.createMediaElementSource;
  AudioContext.prototype.createMediaElementSource = function marked(el) {
    carriesVideo.add(this);
    return createSource.call(this, el);
  };
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function tapped(target, ...rest) {
    if (target instanceof AudioDestinationNode && carriesVideo.has(this.context)) {
      const analyser = this.context.createAnalyser();
      analyser.fftSize = 16384;
      connect.call(this, analyser);
      window.__tap = analyser;
    }
    return connect.call(this, target, ...rest);
  };
  window.__measure = () => {
    if (!window.__tap) return null;
    const a = window.__tap;
    const data = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(data);
    const rms = Math.sqrt(data.reduce((s, x) => s + x * x, 0) / data.length);
    let crossings = 0;
    for (let i = 1; i < data.length; i++) if (data[i - 1] < 0 && data[i] >= 0) crossings += 1;
    return { rms, freq: (crossings * a.context.sampleRate) / data.length };
  };
}

function youTubeApp() {
  const VIDEO_SECONDS = 40;
  const app = (window.app = {
    id: '', // video in the player
    kind: '',
    log: [], // every video that actually started, in order
    autonav: false, // YouTube's own "autoplay next recommendation"
    unavailable: [], // letters that refuse to play
    loudness: { Q: -12 },
    ad: false,
  });
  const urls = new Map();
  const media = (key, seconds, amp) => {
    if (!urls.has(key)) {
      urls.set(key, URL.createObjectURL(new Blob([makeWav(seconds, amp)], { type: 'audio/wav' })));
    }
    return urls.get(key);
  };
  const player = document.getElementById('movie_player');
  const video = player.querySelector('video');
  const page = document.getElementById('page');
  const broken = () => app.unavailable.includes(app.id[0]);

  player.getVideoData = () => ({ video_id: app.id, title: `Video ${app.id[0] || ''}`, author: 'Test Channel' });
  player.getPlayerResponse = () => ({
    videoDetails: { videoId: app.id },
    playabilityStatus: { status: broken() ? 'ERROR' : 'OK' },
    playerConfig: { audioConfig: { loudnessDb: app.loudness[app.id[0]] ?? 0 } },
  });
  player.isMuted = () => video.muted;
  player.unMute = () => {
    video.muted = false;
  };
  player.playVideo = () => {
    if (!broken() && app.kind) video.play().catch(() => {});
  };
  player.loadVideoById = (id) => load(id, 'watch');

  function load(id, kind) {
    app.id = id;
    app.kind = kind;
    video.pause();
    video.muted = kind === 'preview';
    video.loop = kind === 'shorts' && !app.shortsNoLoop;
    if (broken()) {
      video.removeAttribute('src');
      video.load();
      return;
    }
    video.src = kind === 'watch' ? media('watch', VIDEO_SECONDS) : media('clip', 3);
    video.play().catch(() => {});
  }
  video.addEventListener('playing', () => {
    const entry = `${app.kind === 'watch' ? '' : `${app.kind}:`}${app.id[0]}`;
    if (app.log.at(-1) !== entry) app.log.push(entry);
  });
  video.addEventListener('ended', () => {
    app.log.push(`${app.kind === 'watch' ? '' : `${app.kind}:`}${app.id[0]} ended`);
    if (app.kind === 'watch' && app.autonav) go('/watch?v=ZZZZZZZZZZZ');
  });

  function render() {
    const u = new URL(location.href);
    const v = u.searchParams.get('v');
    const short = u.pathname.match(/^\/shorts\/(\w+)/);
    document.querySelector('ytm-mobile-topbar-renderer').dataset.mode = v ? 'watch' : 'browse';
    document.getElementById('player-container-id').hidden = !v && !short;
    document.body.classList.toggle('page-shorts', Boolean(short));
    if (v) {
      load(v, 'watch');
      page.innerHTML = `<ytm-single-column-watch-next-results-renderer>
        <ytm-slim-video-metadata-section-renderer><h2>Video ${v[0]}</h2><p>1M views</p>
        </ytm-slim-video-metadata-section-renderer></ytm-single-column-watch-next-results-renderer>`;
      setTimeout(() => {
        if (app.id === v) document.title = `Video ${v[0]} - YouTube`;
      }, 400);
    } else {
      load(short ? short[1] : 'PPPPPPPPPPP', short ? 'shorts' : 'preview');
      document.title = short ? 'Short - YouTube' : 'YouTube';
      if (short) {
        page.innerHTML = `<div class="rail">${['Like', 'Comment', 'Share']
          .map((n) => `<button aria-label="${n}"><svg width="24" height="24"></svg></button>`)
          .join('')}</div>`;
        return;
      }
      page.innerHTML = 'ABCDX'
        .split('')
        .map((c) => `<ytm-video-with-context-renderer><a id="to-${c}" href="/watch?v=${c.repeat(11)}"><img alt="" width="380" height="120"><h3>Video ${c}</h3></a></ytm-video-with-context-renderer>`)
        .join('');
    }
  }
  function go(url) {
    history.pushState({}, '', url);
    render();
    window.dispatchEvent(new Event('state-navigateend'));
  }
  app.go = go;
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    go(a.getAttribute('href'));
  });
  window.addEventListener('popstate', render);
  render();
}

const YOUTUBE = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>YouTube</title>
<style>
  body { margin: 0; padding-top: 48px; font-family: sans-serif; background: #fff; }
  header { position: fixed; top: 0; left: 0; right: 0; height: 48px; display: flex; align-items: center; background: #fff; }
  ytm-mobile-topbar-renderer[data-mode="watch"] header { background: #000; }
  .mobile-topbar-header-content { margin-left: auto; }
  #movie_player { height: 232px; background: #222; } video { width: 100%; height: 100%; }
  ytm-slim-video-metadata-section-renderer, ytm-video-with-context-renderer { display: block; padding: 12px; }
  ytm-video-with-context-renderer a { display: block; width: 330px; } h3 { margin: 4px 0; }
  .page-shorts #movie_player { position: fixed; inset: 0; height: auto; }
  .page-shorts header { background: none; z-index: 1; }
  .rail { position: fixed; right: 16px; bottom: 120px; display: flex; flex-direction: column; gap: 28px; }
  .rail button { width: 32px; height: 32px; padding: 0; border: 0; background: none; color: #fff; }
</style></head><body><ytm-app>
<ytm-mobile-topbar-renderer id="header-bar"><header class="mobile-topbar-header">
<ytm-home-logo>YouTube</ytm-home-logo><div class="mobile-topbar-header-content">Search</div>
</header></ytm-mobile-topbar-renderer>
<div id="player-container-id"><div id="movie_player" class="html5-video-player"><video playsinline></video></div></div>
<div id="page"></div></ytm-app>
<script>${makeWav};(${installAudioTap})();(${youTubeApp})();</script></body></html>`;

/**
 * Mobile Instagram: a column of reels, each its own muted <video> playing straight from a file
 * server on another domain, while the address bar stays on the first one. Real ids, so that the
 * conversion to the public address is checked too.
 */
const REELS = [
  { id: '4054978819499649998', code: 'DhGLcCMAmvO', author: 'anna.b', caption: 'Dancing at home' },
  { id: '4057684228199593981', code: 'DhPyk6Yirf9', author: 'zoo', caption: 'Baby giraffe hangs on' },
  { id: '4057684228199593982', code: 'DhPyk6Yirf-', author: 'plain', caption: '' },
];
export const reel = (n) => `https://www.instagram.com/reel/${REELS[n].code}/`;

function instagramApp(reels) {
  const first = reels.findIndex((r) => location.pathname.includes(r.code));
  const order = first > 0 ? [reels[first], ...reels.filter((_, i) => i !== first)] : reels;
  window.app = { log: [], sound: false };
  const feed = document.getElementById('feed');
  feed.innerHTML = order
    .map((r) => `<div class="reel"><div><video playsinline src="https://scontent.cdninstagram.com/${r.code}.mp4"></video></div>
      <div id="clipsoverlayPOLARIS_${r.id}" role="button" tabindex="0">
        <div class="rail">${['551K', '21.4K', ''].map((n) => `<div role="button"><svg width="24" height="24"></svg><span dir="auto">${n}</span></div>`).join('')}</div>
        <a href="/${r.author}/reels/"><span dir="auto">${r.author}</span></a><div><span dir="auto">${r.caption}</span></div>
      </div></div>`)
    .join('');
  document.querySelectorAll('video').forEach((v, i) => {
    v.muted = true;
    v.addEventListener('playing', () => app.log.at(-1) !== order[i].code && app.log.push(order[i].code));
    v.addEventListener('ended', () => {
      app.log.push(`${order[i].code} ended`);
      setTimeout(() => v.isConnected && v.play(), 50); // reels repeat
    });
    new IntersectionObserver(
      ([e]) => {
        if (e.intersectionRatio < 0.6) return v.pause();
        v.muted = !app.sound && v.muted;
        return v.play().catch(() => {});
      },
      { threshold: [0, 0.6, 1] },
    ).observe(v);
  });
  history.replaceState({}, '', `/reels/${order[0].code}/`);
  app.swipe = () => feed.scrollBy({ top: feed.clientHeight, behavior: 'smooth' });
  app.dialog = (on) => {
    document.getElementById('dialog').hidden = !on;
  };
}

const INSTAGRAM = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Instagram</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>
  body { margin: 0; background: #000; color: #fff; font-family: sans-serif; }
  #feed { height: calc(100vh - 44px); overflow-y: scroll; scroll-snap-type: y mandatory; }
  .reel { position: relative; height: 100%; scroll-snap-align: start; }
  .reel > div:first-child, video { width: 100%; height: 100%; background: #345; }
  .reel > [role=button] { position: absolute; inset: 0; } a { position: absolute; left: 16px; bottom: 50px; color: #fff; }
  .rail { position: absolute; right: 8px; bottom: 60px; display: flex; flex-direction: column; gap: 12px; }
  .rail div { width: 36px; height: 48px; text-align: center; font-size: 12px; } svg { display: block; margin: auto; background: #fff; }
  #dialog { position: fixed; inset: 0; z-index: 9; background: rgba(0, 0, 0, .7); }
</style></head><body><div id="feed"></div><div id="dialog" hidden>Log in</div>
<script>(${installAudioTap})();(${instagramApp})(${JSON.stringify(REELS)});</script></body></html>`;

/** An ordinary site. ?muted, ?loop, ?seconds=N, ?none pick the kind of media on it. */
const OTHER = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Some article</title></head>
<body style="margin:0;height:900px"><video width="400" height="200"></video>
<script>${makeWav};(${installAudioTap})();
const q = new URLSearchParams(location.search);
const video = document.querySelector('video');
window.app = { log: [] };
if (q.has('none')) video.remove();
else {
  video.muted = q.has('muted');
  video.loop = q.has('loop');
  video.src = URL.createObjectURL(new Blob([makeWav(Number(q.get('seconds')) || 40)], { type: 'audio/wav' }));
  video.addEventListener('playing', () => app.log.push('played'));
  video.addEventListener('ended', () => app.log.push('ended'));
  video.play().catch(() => {});
}
</script></body></html>`;

export const HOSTS = [
  'm.youtube.com',
  'www.youtube.com',
  'i.ytimg.com',
  'news.example.com',
  'media.example.com',
  'www.instagram.com',
  'scontent.cdninstagram.com',
];

export function serve(url) {
  if (url.hostname.endsWith('youtube.com')) {
    return /^\/(|watch|shorts\/.*|results)$/.test(url.pathname) ? { body: YOUTUBE } : { status: 404 };
  }
  if (url.hostname === 'www.instagram.com') {
    return url.pathname.startsWith('/reels/') ? { body: INSTAGRAM } : { status: 404 };
  }
  if (url.hostname === 'scontent.cdninstagram.com') {
    return {
      type: 'audio/wav',
      base64: Buffer.from(makeWav(35)).toString('base64'),
      headers: { 'access-control-allow-origin': '*' },
    };
  }
  if (url.hostname === 'news.example.com') return url.pathname === '/story' ? { body: OTHER } : { status: 404 };
  if (url.href === SOUND_URL) {
    return { type: 'audio/wav', base64: Buffer.from(makeWav(40)).toString('base64') };
  }
  return { status: 404 };
}
