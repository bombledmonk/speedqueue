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
    if (!player || typeof player.loadVideoById !== 'function') return false;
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
    try {
      if (isPlayerTab) {
        origSetActionHandler('nexttrack', hasNext ? () => postMediaAction('next') : null);
        origSetActionHandler('previoustrack', hasPrev ? () => postMediaAction('prev') : null);
      } else {
        if (siteHandlers.has('nexttrack')) {
          origSetActionHandler('nexttrack', siteHandlers.get('nexttrack'));
        }
        if (siteHandlers.has('previoustrack')) {
          origSetActionHandler('previoustrack', siteHandlers.get('previoustrack'));
        }
      }
    } catch {
      // Ignore
    }
  }

  function postMediaAction(action) {
    postToPage({ channel: CHANNEL, from: 'page', type: 'MEDIA_SESSION_ACTION', action });
  }

  if (mediaSession && typeof mediaSession.setActionHandler === 'function') {
    origSetActionHandler = mediaSession.setActionHandler.bind(mediaSession);
    try {
      mediaSession.setActionHandler = function patchedSetActionHandler(action, handler) {
        siteHandlers.set(action, handler);
        if (isPlayerTab && (action === 'nexttrack' || action === 'previoustrack')) {
          applyQueueMediaSessionHandlers();
          return;
        }
        return origSetActionHandler(action, handler);
      };
    } catch {
      // Ignore
    }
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
    } else if (data.type === 'SPA_NAVIGATE_YT') {
      spaNavigateYouTube(data.videoId, data.requestId);
    }
  });
})();
