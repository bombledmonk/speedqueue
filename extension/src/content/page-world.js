/**
 * SpeedQueue MAIN-world script (runs at document_start in page JS context).
 *
 * Responsibilities:
 * 1. Background Play Fix: Prevents media sites (YouTube, Vimeo, SoundCloud, etc.)
 *    from pausing video/audio when switching tabs, switching apps, or locking
 *    the Android screen.
 * 2. MediaSession Bridge: Wires lock-screen / notification / Bluetooth
 *    `nexttrack` & `previoustrack` controls to SpeedQueue.
 * 3. Screen-Off Safe YouTube SPA Navigation (`loadVideoById` / `yt-navigate`) +
 *    Silent Audio Keep-Alive Pulse across track transitions so Firefox Android
 *    never drops the background audio wake-lock between videos.
 * 4. Per-video volume boost: a Web Audio gain on the current video only. It drops back to
 *    normal the instant anything else loads (next video, ad), before that audio is heard.
 * 5. Player info: which video the player is really on, its title, and YouTube's own loudness
 *    measurement for it.
 */

(function initNextQueuePageWorld() {
  if (window.__nextQueuePageWorldInit) return;
  // Never run on XML/SVG/non-HTML documents
  try {
    if (document.contentType && !/^(text\/html|application\/xhtml\+xml)$/i.test(document.contentType)) {
      return;
    }
  } catch {
    // Ignore and continue
  }
  window.__nextQueuePageWorldInit = true;

  const CHANNEL = '__nextqueue_bridge_v1__';
  // Off by default: only enabled by a CONFIG message from the content script when the
  // current page actually has media (or is the active player tab). This prevents the
  // visibility override from ever affecting non-media/banking/SSO pages.
  let backgroundPlayFixEnabled = false;
  let isPlayerTab = false;
  let isBoundTab = false; // the queue plays in this tab, even if it is on another video right now
  let hasNext = false;
  let hasPrev = false;
  let autoUnmuteUntil = 0;
  let userMutedAtTransition = false;

  function postToPage(message) {
    try {
      window.postMessage(message, location.origin);
    } catch {
      // Ignore restricted/opaque origins
    }
  }

  function pageHasMediaElement() {
    try {
      return Boolean(document.querySelector('video, audio'));
    } catch {
      return false;
    }
  }

  function getYouTubePlayer() {
    // Desktop Shorts have a player of their own; the normal one stays in the page, unused.
    if (/^\/shorts\//.test(location.pathname)) {
      const shorts = document.getElementById('shorts-player');
      if (shorts) return shorts;
    }
    return (
      document.getElementById('movie_player') ||
      document.querySelector('.html5-video-player') ||
      null
    );
  }

  // Capture original Page Visibility descriptors before overriding them
  const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
  const origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');

  function isPageActuallyHidden() {
    try {
      if (origHiddenDesc && typeof origHiddenDesc.get === 'function') {
        return Boolean(origHiddenDesc.get.call(document));
      }
      if (origVisDesc && typeof origVisDesc.get === 'function') {
        return origVisDesc.get.call(document) === 'hidden';
      }
    } catch {
      // Ignore
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Silent AudioContext Keep-Alive (bridges the 1-3s gap between tracks
  // when the Android screen is off so OS audio focus / wake-lock stays alive)
  // -------------------------------------------------------------------------
  let keepAliveCtx = null;
  let keepAliveOsc = null;
  let keepAliveTimer = null;

  function stopTransitionKeepAlive() {
    if (keepAliveTimer) {
      clearTimeout(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (keepAliveOsc) {
      try {
        keepAliveOsc.stop();
        keepAliveOsc.disconnect();
      } catch {
        // Ignore
      }
      keepAliveOsc = null;
    }
    if (keepAliveCtx) {
      try {
        keepAliveCtx.close();
      } catch {
        // Ignore
      }
      keepAliveCtx = null;
    }
  }

  function startTransitionKeepAlive(maxMs = 12000) {
    stopTransitionKeepAlive();
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 180;
      gain.gain.value = 0.00001; // Effectively silent, keeps audio pipeline active
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      keepAliveCtx = ctx;
      keepAliveOsc = osc;
      keepAliveTimer = setTimeout(stopTransitionKeepAlive, maxMs);
    } catch {
      // AudioContext may be blocked if no user gesture yet — ignore cleanly
    }
  }

  // -------------------------------------------------------------------------
  // YouTube MAIN-world SPA Navigation & Play Kick
  // -------------------------------------------------------------------------
  function captureMuteStateForTransition() {
    const player = getYouTubePlayer();
    let mutedNow = false;
    try {
      mutedNow = Boolean(player && typeof player.isMuted === 'function' && player.isMuted());
    } catch {
      // Ignore
    }
    if (mutedNow) {
      userMutedAtTransition = true;
      autoUnmuteUntil = 0;
    } else {
      userMutedAtTransition = false;
      autoUnmuteUntil = Date.now() + 6000;
    }
  }

  // Remember when the user intentionally toggles YouTube's mute control so we don't
  // override their preference during later queue transitions.
  document.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (!target.closest('.ytp-mute-button, [class*="mute-button"], button[aria-label*="mute" i]')) return;
      setTimeout(() => {
        try {
          const player = getYouTubePlayer();
          if (player && typeof player.isMuted === 'function') {
            userMutedAtTransition = Boolean(player.isMuted());
            if (userMutedAtTransition) autoUnmuteUntil = 0;
          }
        } catch {
          // Ignore
        }
      }, 300);
    },
    true,
  );

  function kickPlaybackInPageWorld(permitInitialUnmute = false) {
    const player = getYouTubePlayer();
    const video = document.querySelector('video, audio');

    if (player) {
      try {
        const canAutoUnmute =
          !userMutedAtTransition && (permitInitialUnmute || Date.now() < autoUnmuteUntil);
        if (
          canAutoUnmute &&
          typeof player.isMuted === 'function' &&
          player.isMuted() &&
          typeof player.unMute === 'function'
        ) {
          player.unMute();
        }
      } catch {
        // Ignore
      }
      try {
        if (typeof player.playVideo === 'function') {
          player.playVideo();
        }
      } catch {
        // Ignore
      }
    }

    if (video && video.paused) {
      try {
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // Ignore
      }
    }

    if (video && video.paused) {
      const playBtn = document.querySelector(
        '.ytp-large-play-button, button.player-control-play-pause-icon[aria-label*="Play" i], button[aria-label="Play video" i]',
      );
      if (playBtn && playBtn.offsetParent !== null) {
        try {
          playBtn.click();
        } catch {
          // Ignore
        }
      }
    }
  }

  function tryDirectPlayerLoad(videoId, watchUrl) {
    const player = getYouTubePlayer();
    if (!player || player.id === 'shorts-player' || typeof player.loadVideoById !== 'function') return false;
    try {
      captureMuteStateForTransition();
      player.loadVideoById(videoId);
      if (typeof player.playVideo === 'function') player.playVideo();
      try {
        history.replaceState(history.state || {}, '', watchUrl);
      } catch {
        // Ignore history restrictions
      }
      schedulePlayKicks();
      return true;
    } catch {
      return false;
    }
  }

  function schedulePlayKicks() {
    setTimeout(kickPlaybackInPageWorld, 250);
    setTimeout(kickPlaybackInPageWorld, 900);
    setTimeout(kickPlaybackInPageWorld, 1800);
  }

  /**
   * Ask YouTube's own SPA router to navigate by clicking a temporary same-origin
   * watch link. On m.youtube.com (and desktop YouTube) the app intercepts watch
   * anchor clicks and performs a full route transition: URL, watch metadata, and
   * suggested videos all refresh while the live <video> element + audio focus stay
   * alive. (Calling movie_player.loadVideoById alone only swaps the stream and
   * leaves YouTube's page data stale/blank.)
   */
  function navigateViaYouTubeLink(videoId) {
    const link = document.createElement('a');
    link.href = `/watch?v=${encodeURIComponent(videoId)}`;
    link.style.cssText = 'display:none!important';
    link.setAttribute('aria-hidden', 'true');
    link.tabIndex = -1;
    (document.body || document.documentElement).appendChild(link);
    try {
      link.click();
    } catch {
      // Ignore
    } finally {
      setTimeout(() => {
        try {
          link.remove();
        } catch {
          // Ignore
        }
      }, 1500);
    }
  }

  function spaNavigateYouTube(videoId, requestId) {
    const reply = (handled, strategy = 'none') => {
      postToPage({
        channel: CHANNEL,
        from: 'page',
        type: 'SPA_NAVIGATE_RESULT',
        requestId,
        handled,
        strategy,
      });
    };

    if (
      typeof videoId !== 'string' ||
      !/^[a-zA-Z0-9_-]{6,15}$/.test(videoId) ||
      !/(^|\.)youtube\.com$/i.test(location.hostname)
    ) {
      reply(false, 'not-youtube');
      return;
    }

    startTransitionKeepAlive(12000);
    captureMuteStateForTransition();
    const watchUrl = `/watch?v=${encodeURIComponent(videoId)}`;

    // CRITICAL FOR SCREEN-OFF ON ANDROID:
    // When the screen is actually OFF / tab is backgrounded, YouTube's router relies on
    // requestAnimationFrame (which Android pauses!). `player.loadVideoById()` talks
    // directly to the media thread and loads + plays audio even with the screen OFF.
    if (isPageActuallyHidden()) {
      if (tryDirectPlayerLoad(videoId, watchUrl)) {
        reply(true, 'loadVideoById-background');
        return;
      }
    }

    const startHref = location.href;
    const verifySuccess = (strategy) => {
      if (location.href !== startHref && location.href.includes(videoId)) {
        schedulePlayKicks();
        reply(true, strategy);
        return true;
      }
      return false;
    };

    // Screen is ON: let YouTube's own router handle the transition (verified live on
    // m.youtube.com: URL updates within ~30ms; title/related videos refresh ~1s later).
    navigateViaYouTubeLink(videoId);

    setTimeout(() => {
      if (verifySuccess('anchor-click')) return;

      // Fallback for Polymer apps that expose fire('yt-navigate') (e.g. some desktop builds)
      const app = document.querySelector('ytd-app, ytm-app');
      if (app) {
        try {
          const endpoint = {
            commandMetadata: {
              webCommandMetadata: {
                url: watchUrl,
                webPageType: 'WEB_PAGE_TYPE_WATCH',
                rootVe: 3832,
              },
            },
            watchEndpoint: { videoId },
          };
          if (typeof app.fire === 'function') {
            app.fire('yt-navigate', { endpoint });
          } else {
            app.dispatchEvent(
              new CustomEvent('yt-navigate', {
                bubbles: true,
                composed: true,
                detail: { endpoint },
              }),
            );
          }
        } catch {
          // Fall through to direct player load
        }
      }

      setTimeout(() => {
        if (verifySuccess('yt-navigate-event')) return;
        // Last resort: swap the stream directly (metadata may stay stale, but playback continues)
        if (tryDirectPlayerLoad(videoId, watchUrl)) {
          reply(true, 'loadVideoById-fallback');
          return;
        }
        reply(false, 'fallback-tab-update');
      }, 320);
    }, 340);
  }

  // -------------------------------------------------------------------------
  // 1. Background Play Fix (Page Visibility + Pagehide + Freeze suppression)
  // -------------------------------------------------------------------------
  try {
    Object.defineProperty(Document.prototype, 'hidden', {
      configurable: true,
      get() {
        if (backgroundPlayFixEnabled) return false;
        return origHiddenDesc?.get ? origHiddenDesc.get.call(this) : false;
      },
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      configurable: true,
      get() {
        if (backgroundPlayFixEnabled) return 'visible';
        return origVisDesc?.get ? origVisDesc.get.call(this) : 'visible';
      },
    });
  } catch {
    // Fallback to event interception below
  }

  const blockedDocEvents = [
    'visibilitychange',
    'webkitvisibilitychange',
    'mozvisibilitychange',
    'freeze',
  ];
  for (const evtName of blockedDocEvents) {
    document.addEventListener(
      evtName,
      (e) => {
        if (!backgroundPlayFixEnabled) return;
        e.stopImmediatePropagation();
      },
      true,
    );
    window.addEventListener(
      evtName,
      (e) => {
        if (!backgroundPlayFixEnabled) return;
        e.stopImmediatePropagation();
      },
      true,
    );
  }

  window.addEventListener(
    'pagehide',
    (e) => {
      if (!backgroundPlayFixEnabled) return;
      const hasPlayingMedia = Array.from(document.querySelectorAll('video, audio')).some(
        (m) => !m.paused && !m.ended,
      );
      if (hasPlayingMedia || isPlayerTab) {
        e.stopImmediatePropagation();
      }
    },
    true,
  );

  // -------------------------------------------------------------------------
  // 2. MediaSession Lock-Screen & Bluetooth Next/Prev Override
  // -------------------------------------------------------------------------
  const mediaSession = navigator.mediaSession;
  let origSetActionHandler = null;
  const siteHandlers = new Map();

  function applyQueueMediaSessionHandlers() {
    if (!origSetActionHandler) return;
    // The queue owns "next"/"previous" on the lock screen only while it has somewhere to go.
    // Otherwise the site's own buttons keep working.
    const wire = (action, ours) => {
      try {
        if (ours) origSetActionHandler(action, () => postMediaAction(action === 'nexttrack' ? 'next' : 'prev'));
        else if (siteHandlers.has(action)) origSetActionHandler(action, siteHandlers.get(action));
        else origSetActionHandler(action, null);
      } catch {
        // Action not supported here
      }
    };
    wire('nexttrack', isBoundTab && hasNext);
    wire('previoustrack', isBoundTab && hasPrev);
  }

  function postMediaAction(action) {
    postToPage({ channel: CHANNEL, from: 'page', type: 'MEDIA_SESSION_ACTION', action });
  }

  if (mediaSession && typeof mediaSession.setActionHandler === 'function') {
    origSetActionHandler = mediaSession.setActionHandler.bind(mediaSession);
    try {
      mediaSession.setActionHandler = function patchedSetActionHandler(action, handler) {
        siteHandlers.set(action, handler);
        if (isBoundTab && (action === 'nexttrack' || action === 'previoustrack')) {
          applyQueueMediaSessionHandlers();
          return;
        }
        return origSetActionHandler(action, handler);
      };
    } catch {
      // Ignore
    }
  }

  // -------------------------------------------------------------------------
  // 4. Per-video volume boost
  // -------------------------------------------------------------------------
  const MAX_BOOST = 4;
  // Limiter: catches peaks the gain pushes past full scale, so boosted speech gets louder
  // instead of distorting.
  const LIMIT_THRESHOLD = -3;
  const LIMIT_RATIO = 20;
  // DynamicsCompressorNode adds its own make-up gain (spec: (1 / full-range gain) ^ 0.6).
  // Cancel it, or 200% would really be about 240%.
  const MAKEUP_CANCEL = 10 ** ((0.6 * (LIMIT_THRESHOLD - LIMIT_THRESHOLD / LIMIT_RATIO)) / 20);

  let audioCtx = null;
  const boostGraphs = new WeakMap(); // <video> -> { gain, limiter, trim }
  const watchedMedia = new WeakSet();
  const audioAccess = new WeakMap(); // reel <video> -> promise of reloadWithAudioAccess()
  let sourceLoads = 0; // counts new sources, to notice a switch while a boost is starting up
  let boost = { el: null, key: '', gain: 1 };
  let lastBoostRequest = 0;

  function isYouTubePage() {
    return /(^|\.)youtube(-nocookie)?\.com$/i.test(location.hostname);
  }

  function getVideoIdFromLocation() {
    const v = new URLSearchParams(location.search).get('v');
    if (location.pathname === '/watch' && v) return v;
    const m = location.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{6,15})/);
    return m ? m[1] : '';
  }

  function getYouTubeInfo() {
    const player = getYouTubePlayer();
    if (!player) return null;
    try {
      const data = typeof player.getVideoData === 'function' ? player.getVideoData() : null;
      const response = typeof player.getPlayerResponse === 'function' ? player.getPlayerResponse() : null;
      const audio = response?.playerConfig?.audioConfig;
      const videoId = data?.video_id || '';
      const sameVideo = !response?.videoDetails?.videoId || response.videoDetails.videoId === videoId;
      return {
        videoId,
        title: data?.title || '',
        author: data?.author || '',
        // How far below (-) or above (+) YouTube's normal level this video was mastered. YouTube
        // turns loud ones down but never turns quiet ones up.
        loudnessDb: sameVideo && Number.isFinite(audio?.loudnessDb) ? audio.loudnessDb : null,
        playability: response?.playabilityStatus?.status || '',
      };
    } catch {
      return null;
    }
  }

  function isAdShowing() {
    const player = isYouTubePage() ? getYouTubePlayer() : null;
    return Boolean(
      player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')),
    );
  }

  /** Identity of what an element is playing. A boost only ever applies to the key it was set on. */
  function getMediaKey(el) {
    if (isYouTubePage()) {
      const inUrl = getVideoIdFromLocation();
      const inPlayer = getYouTubeInfo()?.videoId || '';
      if (inUrl && inPlayer && inUrl !== inPlayer) return ''; // mid-transition
      if (inUrl || inPlayer) return `yt:${inUrl || inPlayer}`;
    }
    // The address changes on its own schedule while swiping, so go by the file alone.
    if (isReelsPage()) return `reel:${el.currentSrc || ''}`;
    return `${location.origin}${location.pathname}${location.search}|${el.currentSrc || ''}`;
  }

  function findBoostTarget() {
    const ytVideo = isYouTubePage() ? getYouTubePlayer()?.querySelector('video') : null;
    if (ytVideo) return ytVideo;
    if (isReelsPage()) return findReelOnScreen();
    const all = Array.from(document.querySelectorAll('video, audio')).filter((m) => m.currentSrc);
    const area = (m) => m.clientWidth * m.clientHeight;
    return all.sort((a, b) => a.paused - b.paused || a.muted - b.muted || area(b) - area(a))[0] || null;
  }

  // Instagram and Facebook reels: every reel in the feed is a <video> of its own.
  function isReelsPage() {
    return (
      /(^|\.)(instagram|facebook)\.com$/i.test(location.hostname) &&
      /^\/(?:[\w.]+\/)?reels?(\/|$)/.test(location.pathname)
    );
  }

  function findReelOnScreen() {
    const middle = window.innerHeight / 2;
    return (
      Array.from(document.querySelectorAll('video')).find((v) => {
        const r = v.getBoundingClientRect();
        return r.width >= 150 && r.top < middle && r.bottom > middle && v.currentSrc;
      }) || null
    );
  }

  /**
   * Mobile Instagram plays reels straight from its file servers, and the browser mutes such
   * streams in Web Audio unless they were requested with permission (CORS). The servers do grant
   * it, so ask for the same file again that way and carry on from the same spot.
   */
  async function reloadWithAudioAccess(el) {
    const src = el.currentSrc;
    try {
      const probe = await fetch(src, { headers: { range: 'bytes=0-1' }, credentials: 'omit' });
      if (!probe.ok || el.currentSrc !== src) return false;
    } catch {
      return false;
    }
    const at = el.currentTime;
    const wasPlaying = !el.paused;
    const rate = el.playbackRate;
    const load = () =>
      new Promise((resolve) => {
        const done = (ok) => () => {
          clearTimeout(timer);
          el.removeEventListener('loadedmetadata', good);
          el.removeEventListener('error', bad);
          resolve(ok);
        };
        const good = done(true);
        const bad = done(false);
        const timer = setTimeout(bad, 5000);
        el.addEventListener('loadedmetadata', good);
        el.addEventListener('error', bad);
        el.load();
      });
    el.crossOrigin = 'anonymous';
    const ok = await load();
    if (!ok) {
      el.removeAttribute('crossorigin');
      await load();
    }
    el.currentTime = at;
    el.playbackRate = rate;
    if (wasPlaying && findReelOnScreen() === el) el.play().catch(() => {});
    return ok;
  }

  /** Routing a protected or cross-site stream through Web Audio would silence it. Never risk it. */
  function whyNotBoostable(el) {
    if (!el) return 'no-media';
    if (boostGraphs.has(el)) return '';
    if (el.mediaKeys || el.srcObject) return 'protected';
    const src = el.currentSrc || '';
    if (!src) return 'no-media';
    if (/^(blob|data):/i.test(src)) return '';
    try {
      if (new URL(src, location.href).origin === location.origin) return '';
    } catch {
      return 'protected';
    }
    return el.crossOrigin !== null ? '' : 'protected';
  }

  async function ensureBoostGraph(el) {
    const existing = boostGraphs.get(el);
    if (existing) return existing;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!audioCtx || audioCtx.state === 'closed') audioCtx = new AudioCtx();
    // Once connected, the video is only audible through this context, so make sure it really
    // runs before handing the sound over. Usually instant, but right when a video starts the
    // phone may still be waking its speaker or a Bluetooth headset, which can take seconds.
    await Promise.race([
      audioCtx.resume().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 8000)),
    ]);
    if (audioCtx.state !== 'running') return null;
    if (boostGraphs.has(el)) return boostGraphs.get(el);
    try {
      const source = audioCtx.createMediaElementSource(el);
      const gain = audioCtx.createGain();
      const limiter = audioCtx.createDynamicsCompressor();
      const trim = audioCtx.createGain();
      limiter.knee.value = 0;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.2;
      source.connect(gain).connect(limiter).connect(trim).connect(audioCtx.destination);
      const graph = { gain, limiter, trim, applied: 0 };
      boostGraphs.set(el, graph);
      return graph;
    } catch {
      return null; // The site already routes this element through its own audio graph
    }
  }

  function setGraphGain(graph, value, { instant = false } = {}) {
    if (graph.applied === value) return;
    graph.applied = value;
    const now = audioCtx.currentTime;
    const boosted = value > 1;
    graph.limiter.threshold.value = boosted ? LIMIT_THRESHOLD : 0;
    graph.limiter.ratio.value = boosted ? LIMIT_RATIO : 1;
    graph.trim.gain.value = boosted ? MAKEUP_CANCEL : 1;
    graph.gain.gain.cancelScheduledValues(now);
    if (instant) graph.gain.gain.setValueAtTime(value, now);
    else graph.gain.gain.setTargetAtTime(value, now, 0.04);
  }

  /** Re-check that the boost still belongs to what is playing; drop it if not. */
  function syncBoost(el) {
    const graph = boostGraphs.get(el);
    if (!graph) return;
    const active = boost.el === el && boost.gain > 1;
    if (active && isAdShowing()) {
      setGraphGain(graph, 1, { instant: true }); // ads stay at normal volume; boost resumes after
      return;
    }
    if (active && getMediaKey(el) !== boost.key) {
      clearBoost();
      return;
    }
    setGraphGain(graph, active ? boost.gain : 1);
  }

  function clearBoost() {
    const { el, gain } = boost;
    boost = { el: null, key: '', gain: 1 };
    const graph = el && boostGraphs.get(el);
    if (graph) setGraphGain(graph, 1, { instant: true });
    if (gain > 1) postBoostState();
  }

  function watchMedia(el) {
    if (watchedMedia.has(el)) return;
    watchedMedia.add(el);
    // New source loading into this element: back to normal volume before any of it is heard.
    const onNewSource = () => {
      sourceLoads += 1;
      const graph = boostGraphs.get(el);
      if (graph) setGraphGain(graph, 1, { instant: true });
    };
    el.addEventListener('emptied', onNewSource, true);
    el.addEventListener('loadstart', onNewSource, true);
    const resync = () => {
      if (audioCtx && audioCtx.state !== 'running' && boostGraphs.has(el)) audioCtx.resume().catch(() => {});
      syncBoost(el);
    };
    for (const name of ['play', 'playing', 'timeupdate']) el.addEventListener(name, resync, true);
    const player = isYouTubePage() ? getYouTubePlayer() : null;
    if (player) {
      new MutationObserver(() => syncBoost(el)).observe(player, {
        attributes: true,
        attributeFilter: ['class'],
      });
    }
  }

  async function requestBoost(rawGain) {
    const gain = Math.min(MAX_BOOST, Math.max(1, Number(rawGain) || 1));
    const el = findBoostTarget();
    if (gain <= 1) {
      lastBoostRequest += 1;
      clearBoost();
      postBoostState();
      return;
    }
    const request = (lastBoostRequest += 1);
    let reason = whyNotBoostable(el);
    if (reason === 'protected' && isReelsPage() && !el.mediaKeys && !el.srcObject && !audioAccess.has(el)) {
      audioAccess.set(el, reloadWithAudioAccess(el));
    }
    if (el && audioAccess.has(el)) {
      // Dragging the slider asks many times; all of them wait for the same reload.
      const ok = await audioAccess.get(el);
      if (request !== lastBoostRequest) return;
      if (!ok) audioAccess.delete(el);
      reason = ok ? whyNotBoostable(el) : 'protected';
    }
    if (reason) {
      postBoostState(reason);
      return;
    }
    watchMedia(el);
    const key = getMediaKey(el);
    const loadsBefore = sourceLoads;
    const graph = key ? await ensureBoostGraph(el) : null;
    if (request !== lastBoostRequest) return; // the slider moved on
    if (!graph) {
      postBoostState('unavailable');
      return;
    }
    if (getMediaKey(el) !== key || sourceLoads !== loadsBefore) {
      postBoostState(); // another video started while we were setting up
      return;
    }
    boost = { el, key, gain };
    syncBoost(el);
    postBoostState();
  }

  function postBoostState(error = '') {
    postToPage({ channel: CHANNEL, from: 'page', type: 'BOOST_STATE', gain: boost.gain, error });
  }

  // -------------------------------------------------------------------------
  // 5. Player info for the content script
  // -------------------------------------------------------------------------
  function postPlayerInfo() {
    const info = isYouTubePage() ? getYouTubeInfo() : null;
    postToPage({ channel: CHANNEL, from: 'page', type: 'PLAYER_INFO', info });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.from !== 'content') return;

    if (data.type === 'CONFIG') {
      if (typeof data.isPlayerTab === 'boolean') {
        isPlayerTab = data.isPlayerTab;
      }
      isBoundTab = Boolean(data.isBoundTab);
      if (typeof data.hasNext === 'boolean') {
        hasNext = data.hasNext;
      }
      if (typeof data.hasPrev === 'boolean') {
        hasPrev = data.hasPrev;
      }
      if (typeof data.backgroundPlayFix === 'boolean') {
        // Only allow visibility suppression on the player tab or pages that actually have media.
        backgroundPlayFixEnabled = data.backgroundPlayFix && (isPlayerTab || pageHasMediaElement());
      }
      applyQueueMediaSessionHandlers();
    } else if (data.type === 'KICK_PLAY') {
      kickPlaybackInPageWorld(true);
    } else if (data.type === 'START_KEEPALIVE') {
      startTransitionKeepAlive(12000);
    } else if (data.type === 'STOP_KEEPALIVE') {
      stopTransitionKeepAlive();
    } else if (data.type === 'BOOST_SET') {
      requestBoost(data.gain);
    } else if (data.type === 'BOOST_CHECK') {
      if (boost.el && isReelsPage() && boost.el !== findReelOnScreen()) clearBoost();
      if (boost.el) syncBoost(boost.el);
      postBoostState();
    } else if (data.type === 'GET_INFO') {
      postPlayerInfo();
    } else if (data.type === 'SPA_NAVIGATE_YT') {
      spaNavigateYouTube(data.videoId, data.requestId);
    }
  });
})();
