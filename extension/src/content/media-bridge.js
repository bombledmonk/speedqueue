/**
 * SpeedQueue Isolated-World Content Script Bridge.
 *
 * Features:
 * 1. (1B) Tiny `+` quick-queue button on video thumbnails (YouTube mobile/desktop, Vimeo, etc.)
 *    - 1 tap adds to Queue (with inline "Play Next" toast action); long-press queues Play Next.
 * 2. (2A) In-Tab Auto-Adopt + YouTube-style "Up Next in 5s" countdown banner
 *    - Automatically advances to your next queued video in the same tab before site autoplay hijacks.
 * 3. (3A) One-Tap `2×` speed toggle + `+` faster stepper (2×, 2.25×, 2.5×, 3×, 3.5×, 4×)
 *    - Enforced against site resets and synced across queued videos.
 * 4. Background Play Fix coordination + Lock-Screen MediaSession Next/Prev relay.
 */

(function initNextQueueMediaBridge() {
  if (window.__nextQueueBridgeInit) return;
  // Never run on XML/SVG/non-HTML documents
  try {
    if (document.contentType && !/^(text\/html|application\/xhtml\+xml)$/i.test(document.contentType)) {
      return;
    }
  } catch {
    // Ignore and continue
  }
  window.__nextQueueBridgeInit = true;

  const CHANNEL = '__nextqueue_bridge_v1__';
  const DIRECT_MEDIA_RE = /\.(mp3|m4a|ogg|oga|opus|wav|flac|aac|weba|mp4|m4v|webm|ogv|mov|mkv)(\?|#|$)/i;
  const KNOWN_MEDIA_HOST_RE = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|soundcloud\.com|bandcamp\.com|dailymotion\.com|twitch\.tv|mixcloud\.com|rumble\.com|odysee\.com|tiktok\.com|archive\.org)$/i;
  const FAST_SPEEDS = [2.0, 2.25, 2.5, 3.0, 3.5, 4.0];

  function isHostOrSubdomain(host, domain) {
    const h = String(host || '').toLowerCase();
    const d = String(domain || '').toLowerCase();
    return h === d || (h.length > d.length && h.endsWith(`.${d}`));
  }

  function isYouTubeHost(host) {
    return (
      isHostOrSubdomain(host, 'youtube.com') ||
      isHostOrSubdomain(host, 'youtube-nocookie.com') ||
      host === 'youtu.be'
    );
  }

  function postToPage(message) {
    try {
      window.postMessage(message, location.origin);
    } catch {
      // Ignore restricted origins
    }
  }

  let isPlayerTab = false;
  let currentItem = null;
  let nextItem = null;
  let remainingCount = 0;
  let hasNext = false;
  let hasPrev = false;
  let inQueue = false;
  let queuedCanonicalUrls = new Set();
  let settings = {
    backgroundPlayFix: true,
    autoAdvance: true,
    showFloatingPill: true,
    showThumbnailButtons: true,
    upNextCountdown: true,
    playbackRate: 1.0,
    resumePosition: true,
    hijackGuard: true,
    disabledDomains: [],
  };

  let primaryMedia = null;
  let desiredRate = 1.0;
  let trackedUrl = location.href;
  let endedFiredForUrl = '';
  let countdownCancelledForUrl = '';
  let appliedResumeForUrl = '';
  let transitionLockUntil = 0;
  let autoplayDeadline = 0;
  let autoplayRetryTimer = null;
  let autoplayStartedForUrl = '';
  let progressInterval = null;
  const pendingSpaRequests = new Map();
  let pillDismissedForUrl = '';
  let pillCollapsed = false;

  let pillHost = null;
  let pillShadow = null;
  let countdownHost = null;
  let countdownShadow = null;
  let countdownVisible = false;
  let tapToPlayOverlay = null;
  let thumbToastHost = null;
  let thumbToastShadow = null;
  let thumbToastTimer = null;
  let pillToastTimer = null;
  let thumbScanTimer = null;

  // -------------------------------------------------------------------------
  // URL & Media Utilities
  // -------------------------------------------------------------------------
  function getDomain() {
    return location.hostname.replace(/^(www\.|m\.)/i, '').toLowerCase();
  }

  function extractYouTubeId(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      const host = u.hostname.toLowerCase();
      if (host === 'youtu.be') {
        const id = u.pathname.replace(/^\/+/, '').split('/')[0];
        return id && /^[a-zA-Z0-9_-]{6,15}$/.test(id) ? id : null;
      }
      if (isHostOrSubdomain(host, 'youtube.com') || isHostOrSubdomain(host, 'youtube-nocookie.com')) {
        if (u.pathname === '/watch') {
          const v = u.searchParams.get('v');
          return v && /^[a-zA-Z0-9_-]{6,15}$/.test(v) ? v : null;
        }
        const m = u.pathname.match(/^\/(shorts|embed|live)\/([a-zA-Z0-9_-]{6,15})/);
        if (m) return m[2];
      }
    } catch {
      return null;
    }
    return null;
  }

  function canonicalizeLocalUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return rawUrl;
      const ytId = extractYouTubeId(u.toString());
      if (ytId) {
        const clean = new URL('https://m.youtube.com/watch');
        clean.searchParams.set('v', ytId);
        return clean.toString();
      }
      u.hash = '';
      return u.toString();
    } catch {
      return rawUrl;
    }
  }

  function isQueueableVideoLink(href) {
    if (!href) return false;
    try {
      const u = new URL(href, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      if (extractYouTubeId(u.toString())) return true;
      if (DIRECT_MEDIA_RE.test(u.pathname)) return true;
      const host = u.hostname.toLowerCase();
      if (isHostOrSubdomain(host, 'vimeo.com') && /^\/\d{5,}/.test(u.pathname)) return true;
      if (isHostOrSubdomain(host, 'dailymotion.com') && /^\/video\//.test(u.pathname)) return true;
      if (isHostOrSubdomain(host, 'twitch.tv') && /^\/videos\/\d+/.test(u.pathname)) return true;
      if (isHostOrSubdomain(host, 'rumble.com') && /^\/v[a-z0-9]+/i.test(u.pathname)) return true;
      if (isHostOrSubdomain(host, 'soundcloud.com') && u.pathname.split('/').filter(Boolean).length === 2) return true;
      return false;
    } catch {
      return false;
    }
  }

  function formatRateLabel(rate) {
    const rounded = Math.round(rate * 100) / 100;
    return `${Number.isInteger(rounded) ? rounded : rounded}×`;
  }

  /**
   * Does the current page URL correspond to the queued item this tab should play?
   * Prevents stale player-tab bindings from autoplaying/overlaying unrelated pages.
   */
  function pageMatchesCurrentItem() {
    if (!currentItem || typeof currentItem.url !== 'string' || !currentItem.url) return true;
    const currentYt = extractYouTubeId(currentItem.url);
    const pageYt = extractYouTubeId(location.href);
    if (currentYt || pageYt) return Boolean(currentYt && pageYt && currentYt === pageYt);
    try {
      const cur = new URL(currentItem.url);
      const page = new URL(location.href);
      return cur.origin === page.origin && cur.pathname === page.pathname;
    } catch {
      return false;
    }
  }

  function findPrimaryMediaElement() {
    const candidates = Array.from(document.querySelectorAll('video, audio')).filter((el) => {
      if (el.tagName === 'AUDIO') return Boolean(el.currentSrc || el.src || el.querySelector('source'));
      const rect = el.getBoundingClientRect();
      const hasSrc = Boolean(el.currentSrc || el.src || el.querySelector('source') || el.readyState > 0);
      return hasSrc && (rect.width >= 80 || rect.height >= 60 || !el.paused);
    });
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      if (!a.paused && b.paused) return -1;
      if (a.paused && !b.paused) return 1;
      const aDur = Number.isFinite(a.duration) ? a.duration : 0;
      const bDur = Number.isFinite(b.duration) ? b.duration : 0;
      if (aDur !== bDur) return bDur - aDur;
      const aRect = a.getBoundingClientRect();
      const bRect = b.getBoundingClientRect();
      return bRect.width * bRect.height - aRect.width * aRect.height;
    });
    return candidates[0];
  }

  function getMetaContent(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const val = el.getAttribute('content') || el.textContent || '';
      if (val.trim()) return val.trim();
    }
    return '';
  }

  function extractPageMediaMetadata() {
    const mediaEl = findPrimaryMediaElement();
    const msMeta = navigator.mediaSession?.metadata;
    const ytId = extractYouTubeId(location.href);

    let title =
      msMeta?.title ||
      getMetaContent([
        'meta[property="og:title"]',
        'meta[name="twitter:title"]',
        'h1.slim-video-information-title',
        'ytd-watch-metadata h1',
      ]) ||
      document.title;

    title = title
      .replace(/^\(\d+\+?\)\s+/, '')
      .replace(/\s*[-|–—]\s*(YouTube|YouTube Music|Vimeo|SoundCloud|Dailymotion|Twitch)$/i, '')
      .trim();

    const author =
      msMeta?.artist ||
      getMetaContent([
        'meta[name="author"]',
        'link[itemprop="name"]',
        '.slim-owner-channel-name',
        'ytd-channel-name a',
      ]) ||
      getDomain();

    let thumbnail =
      (Array.isArray(msMeta?.artwork) && msMeta.artwork.length > 0
        ? msMeta.artwork[msMeta.artwork.length - 1]?.src
        : '') ||
      getMetaContent(['meta[property="og:image"]', 'meta[name="twitter:image"]']) ||
      (mediaEl?.tagName === 'VIDEO' ? mediaEl.poster : '') ||
      (ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : '');

    if (thumbnail && !/^https?:\/\//i.test(thumbnail)) {
      try {
        thumbnail = new URL(thumbnail, location.href).toString();
      } catch {
        thumbnail = '';
      }
    }

    const rawSrc = mediaEl?.currentSrc || mediaEl?.src || '';
    const directMediaUrl =
      rawSrc && /^https?:\/\//i.test(rawSrc) && DIRECT_MEDIA_RE.test(rawSrc) ? rawSrc : '';

    const duration =
      mediaEl && Number.isFinite(mediaEl.duration) && mediaEl.duration > 0
        ? Math.floor(mediaEl.duration)
        : 0;

    const mediaType = mediaEl
      ? mediaEl.tagName === 'AUDIO'
        ? 'audio'
        : 'video'
      : DIRECT_MEDIA_RE.test(location.href)
        ? 'audio'
        : 'page';

    const hasMediaElement = Boolean(
      mediaEl || ytId || DIRECT_MEDIA_RE.test(location.href) || KNOWN_MEDIA_HOST_RE.test(location.hostname),
    );

    return {
      url: location.href,
      title: title || document.title || getDomain(),
      author,
      thumbnail,
      duration,
      mediaType,
      directMediaUrl,
      hasMediaElement,
    };
  }

  function syncPageWorldConfig() {
    const hasMediaNow = Boolean(primaryMedia || findPrimaryMediaElement());
    postToPage({
      channel: CHANNEL,
      from: 'content',
      type: 'CONFIG',
      // Scoped to pages that actually contain media (or the active player tab)
      backgroundPlayFix: Boolean(settings.backgroundPlayFix && (isPlayerTab || hasMediaNow)),
      isPlayerTab,
      hasNext: Boolean(nextItem),
      hasPrev,
    });
  }

  // -------------------------------------------------------------------------
  // (3A) One-Tap 2× Speed Toggle & Faster Stepper (up to 4×)
  // -------------------------------------------------------------------------
  function applySpeedToMedia(mediaEl, rate, { persist = false } = {}) {
    const clamped = Math.min(4.0, Math.max(0.5, Math.round(rate * 100) / 100));
    desiredRate = clamped;
    settings.playbackRate = clamped;

    const target = mediaEl || findPrimaryMediaElement() || primaryMedia;
    if (target) {
      try {
        target.playbackRate = clamped;
      } catch {
        // Ignore if stream temporarily locks playbackRate
      }
    }

    if (persist) {
      browser.runtime
        .sendMessage({ type: 'SET_PLAYBACK_RATE', rate: clamped })
        .catch(() => {});
    }
    renderFloatingPill();
  }

  function toggleTwoXSpeed() {
    const cur = primaryMedia ? primaryMedia.playbackRate : desiredRate;
    const next = cur >= 1.95 ? 1.0 : 2.0;
    applySpeedToMedia(primaryMedia, next, { persist: true });
    showPillToast(next === 2.0 ? '2× Speed' : '1× Normal');
  }

  function stepFasterSpeed() {
    const cur = primaryMedia ? primaryMedia.playbackRate : desiredRate;
    const next = FAST_SPEEDS.find((s) => s > cur + 0.05);
    if (!next) {
      applySpeedToMedia(primaryMedia, 4.0, { persist: true });
      showPillToast('Max 4× Speed');
      return;
    }
    applySpeedToMedia(primaryMedia, next, { persist: true });
    showPillToast(`${formatRateLabel(next)} Speed`);
  }

  // -------------------------------------------------------------------------
  // (2A) YouTube-Style "Up Next in 5s" Countdown & Auto-Adopt Advance
  // -------------------------------------------------------------------------
  function isYouTubeAdPlaying() {
    if (!/(^|\.)youtube\.com$/i.test(location.hostname)) return false;
    const player = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
    if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
      return true;
    }
    return Boolean(
      document.querySelector(
        '.ytp-ad-player-overlay, .ytp-ad-player-overlay-layout, .ytp-ad-module .ytp-ad-text, .ytp-ad-preview-container',
      ),
    );
  }

  function canAutoAdvanceHere() {
    if (!settings.autoAdvance) return false;
    if (!nextItem) return false;
    if (countdownCancelledForUrl === location.href) return false;
    if (Date.now() < transitionLockUntil) return false;
    if (isYouTubeAdPlaying()) return false;
    return true;
  }

  function triggerAdvanceToQueue(auto = true) {
    if (auto && (endedFiredForUrl === location.href || Date.now() < transitionLockUntil)) return;
    if (auto && isYouTubeAdPlaying()) return;
    endedFiredForUrl = location.href;
    transitionLockUntil = Date.now() + 4500;
    hideUpNextCountdown();
    // Keep background audio wake-lock alive across the transition gap when Android screen is off!
    postToPage({ channel: CHANNEL, from: 'content', type: 'START_KEEPALIVE' });
    browser.runtime
      .sendMessage({
        type: 'NEXT_TRACK',
        auto,
        adoptSenderTab: true,
        currentUrl: location.href,
      })
      .catch(() => {});
  }

  function ensureCountdownHost() {
    if (countdownHost && document.documentElement.contains(countdownHost)) return;
    countdownHost = document.createElement('div');
    countdownHost.id = 'nextqueue-upnext-countdown';
    countdownHost.style.cssText =
      'position:fixed;left:12px;right:12px;bottom:calc(74px + env(safe-area-inset-bottom, 0px));z-index:2147483647;display:flex;justify-content:center;pointer-events:none;';
    countdownShadow = countdownHost.attachShadow({ mode: 'closed' });
    document.documentElement.appendChild(countdownHost);
  }

  function hideUpNextCountdown() {
    countdownVisible = false;
    if (countdownHost) {
      countdownHost.remove();
      countdownHost = null;
      countdownShadow = null;
    }
  }

  function showOrUpdateUpNextCountdown(secondsLeft) {
    if (!nextItem || !settings.upNextCountdown) return;
    const secs = Math.max(1, Math.ceil(secondsLeft));
    const pct = Math.min(100, Math.max(0, ((6 - secondsLeft) / 6) * 100));

    if (countdownVisible && countdownShadow) {
      const label = countdownShadow.getElementById('nq-upnext-secs');
      const bar = countdownShadow.getElementById('nq-upnext-bar');
      if (label) label.textContent = `UP NEXT IN ${secs}s`;
      if (bar) bar.style.width = `${pct.toFixed(1)}%`;
      return;
    }

    ensureCountdownHost();
    countdownVisible = true;
    countdownShadow.textContent = '';

    const style = document.createElement('style');
    style.textContent = `
      .card {
        pointer-events: auto;
        width: 100%; max-width: 420px;
        background: rgba(16, 16, 28, 0.96);
        backdrop-filter: blur(14px);
        border: 1.5px solid rgba(167, 139, 250, 0.65);
        border-radius: 16px;
        padding: 12px;
        color: #f8fafc;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
      }
      .top {
        display: flex; align-items: center; gap: 10px;
      }
      .thumb {
        width: 64px; height: 42px; border-radius: 8px;
        object-fit: cover; background: #1e1e34; flex-shrink: 0;
      }
      .meta { flex: 1; min-width: 0; }
      .eyebrow {
        font-size: 11px; font-weight: 800; letter-spacing: 0.06em;
        color: #f472b6;
      }
      .title {
        font-size: 13.5px; font-weight: 700; margin-top: 2px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .track {
        height: 4px; border-radius: 999px;
        background: rgba(255, 255, 255, 0.12);
        margin: 10px 0; overflow: hidden;
      }
      .fill {
        height: 100%;
        background: linear-gradient(90deg, #7c3aed, #ec4899);
        transition: width 0.2s linear;
      }
      .btns { display: flex; gap: 8px; }
      button {
        flex: 1; height: 36px; border-radius: 10px; border: none;
        font-family: inherit; font-size: 13px; font-weight: 700; cursor: pointer;
      }
      .play { background: linear-gradient(135deg, #7c3aed, #ec4899); color: #fff; }
      .cancel {
        background: rgba(255, 255, 255, 0.1); color: #cbd5e1;
        border: 1px solid rgba(255, 255, 255, 0.12);
      }
    `;

    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');

    const top = document.createElement('div');
    top.className = 'top';
    if (nextItem.thumbnail && /^https:\/\//i.test(nextItem.thumbnail)) {
      const img = document.createElement('img');
      img.className = 'thumb';
      img.src = nextItem.thumbnail;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.loading = 'lazy';
      top.appendChild(img);
    }

    const meta = document.createElement('div');
    meta.className = 'meta';
    const eyebrow = document.createElement('div');
    eyebrow.className = 'eyebrow';
    eyebrow.id = 'nq-upnext-secs';
    eyebrow.textContent = `UP NEXT IN ${secs}s`;
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = nextItem.title || 'Next Queued Video';
    meta.append(eyebrow, title);
    top.appendChild(meta);

    const track = document.createElement('div');
    track.className = 'track';
    const fill = document.createElement('div');
    fill.className = 'fill';
    fill.id = 'nq-upnext-bar';
    fill.style.width = `${pct.toFixed(1)}%`;
    track.appendChild(fill);

    const btns = document.createElement('div');
    btns.className = 'btns';
    const playBtn = document.createElement('button');
    playBtn.className = 'play';
    playBtn.textContent = '⏭ Play Now';
    playBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      if (primaryMedia) primaryMedia.pause();
      triggerAdvanceToQueue(false);
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'cancel';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      countdownCancelledForUrl = location.href;
      hideUpNextCountdown();
    });

    btns.append(playBtn, cancelBtn);
    card.append(top, track, btns);
    countdownShadow.append(style, card);
  }

  // -------------------------------------------------------------------------
  // Player Tab Media Attachment & Autoplay
  // -------------------------------------------------------------------------
  function showTapToPlayOverlay(mediaEl) {
    if (tapToPlayOverlay || !isPlayerTab || !pageMatchesCurrentItem()) return;
    const host = document.createElement('div');
    host.id = 'nextqueue-tap-overlay';
    host.setAttribute('role', 'dialog');
    host.setAttribute('aria-modal', 'true');
    host.setAttribute('aria-label', 'SpeedQueue playback ready');
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(10,10,18,0.62);backdrop-filter:blur(6px);';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .card {
        background: #171726; color: #f8fafc;
        border: 1px solid rgba(167, 139, 250, 0.45);
        border-radius: 20px; padding: 20px 26px;
        font-family: system-ui, -apple-system, sans-serif;
        text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.5); max-width: 82vw;
      }
      .title { font-weight: 700; font-size: 17px; }
      .sub { font-size: 13px; color: #cbd5e1; margin-top: 6px; }
      .btn {
        margin-top: 12px; background: linear-gradient(135deg, #7c3aed, #ec4899);
        color: #fff; border: none; border-radius: 999px;
        padding: 12px 24px; font-size: 16px; font-weight: 700; cursor: pointer;
      }
    `;
    const card = document.createElement('div');
    card.className = 'card';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = 'SpeedQueue Ready';
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = 'Tap to play (tip: allow Autoplay in browser site settings for hands-free start)';
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = '▶ Play Now';
    btn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      const target = findPrimaryMediaElement() || mediaEl;
      if (target) {
        target.muted = false;
        target.play().catch(() => {});
      }
      kickPlayInPageWorld();
      stopAutoplayLoop();
      removeTapToPlayOverlay();
    });
    card.append(title, sub, btn);
    shadow.append(style, card);
    document.documentElement.appendChild(host);
    tapToPlayOverlay = host;
  }

  function removeTapToPlayOverlay() {
    if (tapToPlayOverlay) {
      tapToPlayOverlay.remove();
      tapToPlayOverlay = null;
    }
  }

  function applyMediaPreferences(mediaEl) {
    if (!mediaEl) return;
    if (desiredRate && Math.abs(mediaEl.playbackRate - desiredRate) > 0.02) {
      try {
        mediaEl.playbackRate = desiredRate;
      } catch {
        // Ignore until metadata loads
      }
    }
    if (
      isPlayerTab &&
      settings.resumePosition &&
      currentItem?.resumeTime > 5 &&
      appliedResumeForUrl !== location.href &&
      Number.isFinite(mediaEl.duration) &&
      mediaEl.duration > currentItem.resumeTime + 10
    ) {
      appliedResumeForUrl = location.href;
      try {
        mediaEl.currentTime = currentItem.resumeTime;
      } catch {
        // Ignore
      }
    }
  }

  function kickPlayInPageWorld() {
    postToPage({ channel: CHANNEL, from: 'content', type: 'KICK_PLAY' });
  }

  function stopAutoplayLoop() {
    autoplayDeadline = 0;
    if (autoplayRetryTimer) {
      clearInterval(autoplayRetryTimer);
      autoplayRetryTimer = null;
    }
  }

  function startAutoplayLoop() {
    if (!isPlayerTab || !pageMatchesCurrentItem()) return;
    autoplayDeadline = Date.now() + 10000;
    attemptAutoplay(findPrimaryMediaElement() || primaryMedia);
    if (autoplayRetryTimer) return;
    autoplayRetryTimer = window.setInterval(() => {
      if (!isPlayerTab || !pageMatchesCurrentItem() || Date.now() > autoplayDeadline) {
        stopAutoplayLoop();
        if (!pageMatchesCurrentItem()) removeTapToPlayOverlay();
        return;
      }
      const best = findPrimaryMediaElement() || primaryMedia;
      if (best && best !== primaryMedia) attachToMediaElement(best);
      attemptAutoplay(best);
    }, 500);
  }

  function attemptAutoplay(mediaEl) {
    if (!isPlayerTab || !pageMatchesCurrentItem() || Date.now() > autoplayDeadline) return;
    if (!mediaEl) {
      kickPlayInPageWorld();
      return;
    }

    applyMediaPreferences(mediaEl);

    // Already actively playing with loaded data -> mission accomplished!
    if (!mediaEl.paused && !mediaEl.ended && mediaEl.readyState >= 2) {
      autoplayStartedForUrl = location.href;
      stopAutoplayLoop();
      removeTapToPlayOverlay();
      return;
    }

    // Ask YouTube's MAIN-world movie_player to play + unmute
    kickPlayInPageWorld();

    // Also invoke native HTML5 play() so we can detect Firefox Android's NotAllowedError autoplay block
    if (mediaEl.readyState >= 1) {
      const playPromise = mediaEl.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            autoplayStartedForUrl = location.href;
            stopAutoplayLoop();
            removeTapToPlayOverlay();
          })
          .catch((err) => {
            if (err && err.name === 'NotAllowedError') {
              stopAutoplayLoop();
              showTapToPlayOverlay(mediaEl);
            }
          });
      }
    }
  }

  function attachToMediaElement(mediaEl) {
    if (!mediaEl || mediaEl === primaryMedia) return;
    detachPrimaryMedia();
    primaryMedia = mediaEl;

    const onEnded = () => {
      if (canAutoAdvanceHere()) {
        triggerAdvanceToQueue(true);
      }
    };

    const onPlay = () => {
      autoplayStartedForUrl = location.href;
      stopAutoplayLoop();
      removeTapToPlayOverlay();
      postToPage({ channel: CHANNEL, from: 'content', type: 'STOP_KEEPALIVE' });
      applyMediaPreferences(mediaEl);
      syncPageWorldConfig();
      if (!isPlayerTab && remainingCount > 0 && !nextItem) {
        // Media is now playing on a non-player page: fetch scoped queue context (Up Next)
        refreshTabContext();
      }
      reportProgressNow();
      renderFloatingPill();
    };

    const onPause = () => {
      reportProgressNow();
      renderFloatingPill();
    };

    const onLoadedMetadata = () => {
      applyMediaPreferences(mediaEl);
      if (Date.now() < autoplayDeadline) attemptAutoplay(mediaEl);
      reportProgressNow();
    };

    const onCanPlay = () => {
      applyMediaPreferences(mediaEl);
      if (Date.now() < autoplayDeadline) attemptAutoplay(mediaEl);
    };

    const onRateChange = () => {
      // Keep user's chosen speed (>2x especially) from being clamped back by YouTube
      if (desiredRate > 2.01 && Math.abs(mediaEl.playbackRate - desiredRate) > 0.05) {
        try {
          mediaEl.playbackRate = desiredRate;
        } catch {
          // Ignore
        }
      }
      renderFloatingPill();
    };

    const onTimeUpdate = () => {
      if (isYouTubeAdPlaying()) {
        if (countdownVisible) hideUpNextCountdown();
        return;
      }
      // Once the new video is actively past 0.5s and < 4s, unlock transition guard early
      if (mediaEl.currentTime > 0.5 && mediaEl.currentTime < 4 && !mediaEl.paused) {
        if (transitionLockUntil > Date.now()) transitionLockUntil = 0;
      }
      if (!canAutoAdvanceHere()) {
        if (countdownVisible) hideUpNextCountdown();
        return;
      }
      if (mediaEl.paused || mediaEl.seeking || !Number.isFinite(mediaEl.duration) || mediaEl.duration < 10) {
        return;
      }
      const remaining = mediaEl.duration - mediaEl.currentTime;
      if (remaining <= 6.0 && remaining > 0.65) {
        showOrUpdateUpNextCountdown(remaining);
      } else if (remaining > 6.5 && countdownVisible) {
        hideUpNextCountdown();
      }

      // Hijack Guard: jump to our queue before YouTube's built-in Up Next redirects.
      // IMPORTANT: Do NOT call mediaEl.pause() here — pausing drops Android's screen-off audio wake-lock!
      if (settings.hijackGuard && remaining <= 0.65) {
        triggerAdvanceToQueue(true);
      }
    };

    mediaEl.addEventListener('ended', onEnded);
    mediaEl.addEventListener('play', onPlay);
    mediaEl.addEventListener('pause', onPause);
    mediaEl.addEventListener('loadedmetadata', onLoadedMetadata);
    mediaEl.addEventListener('canplay', onCanPlay);
    mediaEl.addEventListener('ratechange', onRateChange);
    mediaEl.addEventListener('timeupdate', onTimeUpdate);

    mediaEl.__nqCleanup = () => {
      mediaEl.removeEventListener('ended', onEnded);
      mediaEl.removeEventListener('play', onPlay);
      mediaEl.removeEventListener('pause', onPause);
      mediaEl.removeEventListener('loadedmetadata', onLoadedMetadata);
      mediaEl.removeEventListener('canplay', onCanPlay);
      mediaEl.removeEventListener('ratechange', onRateChange);
      mediaEl.removeEventListener('timeupdate', onTimeUpdate);
    };

    applyMediaPreferences(mediaEl);
    syncPageWorldConfig();
    if (isPlayerTab && Date.now() < autoplayDeadline) attemptAutoplay(mediaEl);
    renderFloatingPill();
  }

  function detachPrimaryMedia() {
    if (primaryMedia && typeof primaryMedia.__nqCleanup === 'function') {
      primaryMedia.__nqCleanup();
      delete primaryMedia.__nqCleanup;
    }
    primaryMedia = null;
  }

  function reportProgressNow() {
    if (!isPlayerTab || !primaryMedia || isYouTubeAdPlaying()) return;
    const meta = extractPageMediaMetadata();
    browser.runtime
      .sendMessage({
        type: 'REPORT_PROGRESS',
        progress: {
          currentTime: Number.isFinite(primaryMedia.currentTime) ? primaryMedia.currentTime : 0,
          duration: Number.isFinite(primaryMedia.duration) ? primaryMedia.duration : 0,
          isPlaying: !primaryMedia.paused && !primaryMedia.ended,
          title: meta.title,
          author: meta.author,
          thumbnail: meta.thumbnail,
        },
      })
      .catch(() => {});
  }

  function startProgressTicker() {
    if (progressInterval) return;
    progressInterval = window.setInterval(() => {
      const best = findPrimaryMediaElement();
      if (best && best !== primaryMedia) attachToMediaElement(best);
      if (primaryMedia) {
        // Screen-off fallback: if timeupdate was throttled and media already ended, advance now!
        if (primaryMedia.ended && canAutoAdvanceHere()) {
          triggerAdvanceToQueue(true);
          return;
        }
        if (isPlayerTab) reportProgressNow();
      }
    }, 3000);
  }

  function handlePlayerControl(action, value) {
    const mediaEl = findPrimaryMediaElement() || primaryMedia;
    if (mediaEl && mediaEl !== primaryMedia) attachToMediaElement(mediaEl);
    if (!mediaEl) return;

    switch (action) {
      case 'play':
        mediaEl.play().catch(() => showTapToPlayOverlay(mediaEl));
        break;
      case 'pause':
        mediaEl.pause();
        break;
      case 'toggle':
        if (mediaEl.paused) mediaEl.play().catch(() => showTapToPlayOverlay(mediaEl));
        else mediaEl.pause();
        break;
      case 'restart':
        endedFiredForUrl = '';
        countdownCancelledForUrl = '';
        mediaEl.currentTime = 0;
        mediaEl.play().catch(() => showTapToPlayOverlay(mediaEl));
        break;
      case 'seekTo':
        if (Number.isFinite(value)) mediaEl.currentTime = Math.max(0, value);
        break;
      case 'seekBy':
        if (Number.isFinite(value)) {
          mediaEl.currentTime = Math.max(0, (mediaEl.currentTime || 0) + value);
        }
        break;
      case 'setRate':
        if (Number.isFinite(value)) applySpeedToMedia(mediaEl, value, { persist: false });
        break;
      default:
        break;
    }
    reportProgressNow();
    renderFloatingPill();
  }

  // -------------------------------------------------------------------------
  // (1B) Tiny `+` Quick-Queue Button on Video Thumbnails
  // -------------------------------------------------------------------------
  function ensureThumbStyles() {
    if (document.getElementById('nq-thumb-btn-style')) return;
    const style = document.createElement('style');
    style.id = 'nq-thumb-btn-style';
    style.textContent = `
      .nq-thumb-container {
        isolation: isolate !important;
      }
      .nq-thumb-btn {
        position: absolute !important;
        top: 8px !important;
        right: 8px !important;
        z-index: 2 !important;
        width: 48px !important;
        height: 48px !important;
        border-radius: 999px !important;
        border: 2px solid rgba(255, 255, 255, 0.42) !important;
        background: rgba(15, 15, 26, 0.84) !important;
        color: #ffffff !important;
        font-family: system-ui, -apple-system, sans-serif !important;
        font-size: 28px !important;
        font-weight: 800 !important;
        line-height: 1 !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        padding: 0 !important;
        margin: 0 !important;
        cursor: pointer !important;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.48) !important;
        backdrop-filter: blur(4px) !important;
        -webkit-tap-highlight-color: transparent !important;
        touch-action: manipulation !important;
      }
      .nq-thumb-btn.nq-queued {
        background: linear-gradient(135deg, #7c3aed, #ec4899) !important;
        border-color: rgba(255, 255, 255, 0.72) !important;
        font-size: 22px !important;
      }
      .nq-thumb-btn:active {
        transform: scale(0.92) !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function showThumbnailToast(message, itemForPlayNext = null) {
    if (!thumbToastHost || !document.documentElement.contains(thumbToastHost)) {
      thumbToastHost = document.createElement('div');
      thumbToastHost.id = 'nextqueue-thumb-toast';
      thumbToastHost.style.cssText =
        'position:fixed;left:12px;right:12px;bottom:calc(72px + env(safe-area-inset-bottom, 0px));z-index:2147483647;display:flex;justify-content:center;pointer-events:none;';
      thumbToastShadow = thumbToastHost.attachShadow({ mode: 'closed' });
      document.documentElement.appendChild(thumbToastHost);
    }

    thumbToastShadow.textContent = '';
    const style = document.createElement('style');
    style.textContent = `
      .bar {
        pointer-events: auto;
        display: inline-flex; align-items: center; gap: 10px;
        background: rgba(20, 18, 38, 0.96);
        color: #f8fafc;
        border: 1px solid rgba(167, 139, 250, 0.55);
        border-radius: 999px;
        padding: 8px 14px;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 13px; font-weight: 700;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      }
      button {
        border: none; border-radius: 999px;
        background: linear-gradient(135deg, #7c3aed, #ec4899);
        color: #fff; font-family: inherit; font-size: 12px; font-weight: 800;
        padding: 5px 10px; cursor: pointer;
      }
    `;
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    const txt = document.createElement('span');
    txt.textContent = message;
    bar.appendChild(txt);

    if (itemForPlayNext) {
      const btn = document.createElement('button');
      btn.textContent = '⏭ Play Next';
      btn.addEventListener('click', async (e) => {
        if (!e.isTrusted) return;
        const res = await browser.runtime
          .sendMessage({ type: 'PLAY_NEXT', item: itemForPlayNext })
          .catch(() => null);
        if (res?.ok) {
          showThumbnailToast('Moved to Play Next!');
          refreshTabContext();
        }
      });
      bar.appendChild(btn);
    }

    thumbToastShadow.append(style, bar);
    clearTimeout(thumbToastTimer);
    thumbToastTimer = setTimeout(() => {
      if (thumbToastHost) {
        thumbToastHost.remove();
        thumbToastHost = null;
        thumbToastShadow = null;
      }
    }, 2800);
  }

  function extractCardMetadata(anchor, container) {
    let url;
    try {
      url = new URL(anchor.getAttribute('href'), location.href).toString();
    } catch {
      return null;
    }
    if (!/^https?:\/\//i.test(url)) return null;
    const ytId = extractYouTubeId(url);
    const card =
      anchor.closest(
        'ytm-video-with-context-renderer, ytm-compact-video-renderer, ytm-rich-item-renderer, ytm-reel-item-renderer, ytm-media-item, ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, article, li',
      ) || container;

    const titleSelectors = [
      'h3.media-item-headline',
      'h4.compact-media-item-headline',
      '#video-title',
      'h3',
      'h4',
      '.media-item-headline',
      '.compact-media-item-headline',
      'a[title]:not(.nq-thumb-btn)',
    ];
    let title = '';
    for (const sel of titleSelectors) {
      const el = card?.querySelector(sel);
      if (!el || el.classList.contains('nq-thumb-btn')) continue;
      const candidate = (el.textContent || el.getAttribute('title') || '').trim();
      if (candidate && candidate !== '+' && candidate !== '✓') {
        title = candidate;
        break;
      }
    }
    const img = container.querySelector('img') || anchor.querySelector('img');
    if (!title) {
      title =
        anchor.getAttribute('title') ||
        anchor.getAttribute('aria-label') ||
        img?.getAttribute('alt') ||
        '';
    }

    const authorEl = card?.querySelector(
      '.ytm-badge-and-byline-item-byline, .subhead, ytd-channel-name, #channel-name, .byline',
    );
    const author = (authorEl?.textContent || '').trim().split('•')[0].trim();

    let thumbnail = img?.currentSrc || img?.src || '';
    if ((!thumbnail || thumbnail.startsWith('data:')) && ytId) {
      thumbnail = `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
    }

    return { url, title, author, thumbnail };
  }

  function removeAllThumbnailButtons() {
    document.querySelectorAll('.nq-thumb-btn').forEach((b) => b.remove());
  }

  function scanAndInjectThumbnailButtons() {
    if (!settings.showThumbnailButtons) {
      removeAllThumbnailButtons();
      return;
    }
    const domain = getDomain();
    if (Array.isArray(settings.disabledDomains) && settings.disabledDomains.includes(domain)) {
      removeAllThumbnailButtons();
      return;
    }

    ensureThumbStyles();

    const anchors = document.querySelectorAll('a[href]');
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href');
      if (!isQueueableVideoLink(href)) continue;

      // Must contain an image or be a YouTube thumbnail anchor so we never clutter plain text links
      const img = anchor.querySelector('img');
      if (!img) continue;

      const container =
        anchor.closest(
          '.media-item-thumbnail-container, .video-thumbnail-container-large, .video-thumbnail-container-compact, ytd-thumbnail, .thumbnail',
        ) || anchor;

      // Never inject inside the active video player container
      if (anchor.closest('#player-container-id, .player-container, #movie_player, .html5-video-player')) {
        continue;
      }

      const canonical = canonicalizeLocalUrl(href);
      const existingBtn = container.querySelector(':scope > .nq-thumb-btn');
      if (existingBtn) {
        // Fast path for already-instrumented cards (avoids forced layout on every scan)
        const alreadyQueued = queuedCanonicalUrls.has(canonical);
        existingBtn.classList.toggle('nq-queued', alreadyQueued);
        const label = alreadyQueued ? '✓' : '+';
        if (existingBtn.textContent !== label) existingBtn.textContent = label;
        existingBtn.setAttribute(
          'aria-label',
          alreadyQueued ? 'Video is in SpeedQueue' : 'Add video to SpeedQueue',
        );
        continue;
      }

      // Skip tiny icons/avatars or active main video player container
      const rect = container.getBoundingClientRect();
      if (rect.width < 95 || rect.height < 52) continue;
      if (container.querySelector('video')) continue;

      const computedPos = window.getComputedStyle(container).position;
      if (computedPos === 'static') {
        container.style.position = 'relative';
      }
      container.classList.add('nq-thumb-container');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nq-thumb-btn';
      const alreadyQueued = queuedCanonicalUrls.has(canonical);
      if (alreadyQueued) btn.classList.add('nq-queued');
      btn.textContent = alreadyQueued ? '✓' : '+';
      btn.title = 'Tap: Add to Queue • Hold: Play Next';
      btn.setAttribute('aria-label', 'Add video to SpeedQueue');

      let holdTimer = null;
      let triggeredHold = false;

      const handleQueue = async (mode) => {
        // Always read live href dynamically in case YouTube recycled this DOM card while scrolling!
        const liveHref = anchor.getAttribute('href');
        if (!liveHref) return;
        const liveCanonical = canonicalizeLocalUrl(liveHref);
        const meta = extractCardMetadata(anchor, container);
        if (!meta) return;
        const type = mode === 'next' ? 'PLAY_NEXT' : 'ADD_TO_QUEUE';
        const res = await browser.runtime.sendMessage({ type, item: meta }).catch(() => null);
        if (res?.ok) {
          queuedCanonicalUrls.add(liveCanonical);
          btn.classList.add('nq-queued');
          btn.textContent = '✓';
          if (mode === 'next') {
            showThumbnailToast('Queued to Play Next!');
          } else {
            showThumbnailToast(res.deduplicated ? 'Already in Queue' : 'Added to Queue', meta);
          }
          refreshTabContext();
        }
      };

      btn.addEventListener('pointerdown', (e) => {
        if (!e.isTrusted) return;
        e.stopPropagation();
        triggeredHold = false;
        holdTimer = setTimeout(() => {
          triggeredHold = true;
          handleQueue('next');
        }, 420);
      });

      const cancelHold = () => {
        if (holdTimer) {
          clearTimeout(holdTimer);
          holdTimer = null;
        }
      };

      btn.addEventListener('pointerup', cancelHold);
      btn.addEventListener('pointercancel', cancelHold);
      btn.addEventListener('pointerleave', cancelHold);

      btn.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        cancelHold();
        if (triggeredHold) {
          triggeredHold = false;
          return;
        }
        handleQueue('queue');
      });

      container.appendChild(btn);
    }
  }

  function scheduleThumbnailScan() {
    if (thumbScanTimer || document.hidden) return;
    const run = () => {
      thumbScanTimer = null;
      scanAndInjectThumbnailButtons();
    };
    if (typeof requestIdleCallback === 'function') {
      thumbScanTimer = setTimeout(() => {
        thumbScanTimer = null;
        requestIdleCallback(run, { timeout: 700 });
      }, 400);
    } else {
      thumbScanTimer = setTimeout(run, 450);
    }
  }

  // -------------------------------------------------------------------------
  // Mobile Floating Pill: One-Tap 2× & + Speed (3A) + Quick Queue
  // -------------------------------------------------------------------------
  function shouldShowFloatingPill() {
    if (!settings.showFloatingPill) return false;
    if (pillDismissedForUrl === location.href) return false;
    if (document.fullscreenElement) return false;
    const domain = getDomain();
    if (Array.isArray(settings.disabledDomains) && settings.disabledDomains.includes(domain)) {
      return false;
    }
    if (isPlayerTab) return true;
    const meta = extractPageMediaMetadata();
    return Boolean(meta.hasMediaElement);
  }

  let pillUi = null;

  function ensurePillHost() {
    if (pillHost && pillShadow && pillUi && document.documentElement.contains(pillHost)) return;
    pillHost = document.createElement('div');
    pillHost.id = 'nextqueue-floating-pill-host';
    pillHost.style.cssText =
      'position:fixed;right:10px;bottom:calc(14px + env(safe-area-inset-bottom, 0px));z-index:2147483646;pointer-events:auto;';
    pillShadow = pillHost.attachShadow({ mode: 'closed' });
    document.documentElement.appendChild(pillHost);
    buildPillUi();
  }

  function removePillHost() {
    if (pillHost) {
      pillHost.remove();
      pillHost = null;
      pillShadow = null;
    }
    pillUi = null;
  }

  function showPillToast(text) {
    if (!pillShadow) return;
    const el = pillShadow.getElementById('nq-toast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(pillToastTimer);
    pillToastTimer = setTimeout(() => el.classList.remove('show'), 1700);
  }

  function setShown(el, shown) {
    if (!el) return;
    el.style.display = shown ? '' : 'none';
  }

  /**
   * Build the pill DOM once. Subsequent renders update text/classes/visibility in place,
   * so an incoming state sync can never replace the button between pointerdown and click
   * (which previously made "Queue"/speed taps intermittently do nothing on touch screens).
   */
  function buildPillUi() {
    const style = document.createElement('style');
    style.textContent = `
      .dot {
        width: 44px; height: 44px; border-radius: 999px;
        background: rgba(20, 18, 34, 0.92);
        border: 1.5px solid rgba(139, 92, 246, 0.75);
        color: #fff; font-family: system-ui, -apple-system, sans-serif;
        font-weight: 800; font-size: 12px;
        display: flex; align-items: center; justify-content: center;
        box-shadow: 0 8px 24px rgba(0,0,0,0.45);
        cursor: pointer; position: relative;
      }
      .dot .badge {
        position: absolute; top: -4px; right: -4px;
        min-width: 18px; height: 18px; border-radius: 999px;
        display: flex; align-items: center; justify-content: center; padding: 0 4px;
      }
      .wrap {
        position: relative;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
      }
      .toast {
        position: absolute; bottom: 52px; right: 0;
        background: #1e1b4b; color: #f3e8ff;
        border: 1px solid rgba(167,139,250,0.55);
        padding: 6px 12px; border-radius: 999px;
        font-size: 12px; font-weight: 700; white-space: nowrap;
        opacity: 0; transform: translateY(6px);
        transition: opacity 0.16s ease, transform 0.16s ease;
        pointer-events: none;
      }
      .toast.show { opacity: 1; transform: translateY(0); }
      .pill {
        display: flex; align-items: center; gap: 4px;
        background: rgba(15, 15, 26, 0.92);
        backdrop-filter: blur(12px);
        border: 1px solid rgba(139, 92, 246, 0.48);
        border-radius: 999px;
        padding: 4px 6px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
        color: #f8fafc;
      }
      button {
        appearance: none; border: none; background: transparent; color: #f8fafc;
        font-family: inherit; font-size: 12px; font-weight: 800;
        height: 34px; padding: 0 10px; border-radius: 999px;
        display: inline-flex; align-items: center; gap: 4px; cursor: pointer;
        white-space: nowrap;
      }
      button:active { transform: scale(0.94); }
      .primary {
        background: linear-gradient(135deg, #7c3aed, #ec4899);
        color: #fff;
      }
      .secondary { background: rgba(255, 255, 255, 0.11); }
      .speed-plus {
        width: 30px; padding: 0; justify-content: center;
        background: rgba(255, 255, 255, 0.12); font-size: 15px;
      }
      .divider {
        width: 1px; height: 18px; background: rgba(255, 255, 255, 0.15); margin: 0 1px;
      }
      .close {
        width: 26px; height: 26px; padding: 0; justify-content: center;
        color: #94a3b8; font-size: 14px;
      }
      .badge {
        background: #ec4899; color: #fff; font-size: 10px; font-weight: 800;
        min-width: 17px; height: 17px; border-radius: 999px;
        display: inline-flex; align-items: center; justify-content: center; padding: 0 4px;
      }
    `;

    const dot = document.createElement('button');
    dot.className = 'dot';
    dot.id = 'nq-dot';
    dot.title = 'Expand SpeedQueue bar';
    dot.setAttribute('aria-label', 'Expand SpeedQueue controls');
    const dotLabel = document.createElement('span');
    dotLabel.textContent = 'SQ';
    const dotBadge = document.createElement('span');
    dotBadge.className = 'badge';
    dot.append(dotLabel, dotBadge);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.id = 'nq-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    const pill = document.createElement('div');
    pill.className = 'pill';

    const makeBtn = (id, cls, label) => {
      const b = document.createElement('button');
      b.id = id;
      b.className = cls;
      if (label !== undefined) b.textContent = label;
      return b;
    };

    const speedBtn = makeBtn('nq-speed', 'secondary', '2×');
    speedBtn.setAttribute('aria-label', 'Toggle 2× playback speed');
    const speedPlusBtn = makeBtn('nq-speed-plus', 'speed-plus', '+');
    speedPlusBtn.title = 'Faster (2.25×, 2.5×, 3×, 3.5×, 4×)';
    speedPlusBtn.setAttribute('aria-label', 'Increase playback speed');
    const speedDivider = document.createElement('span');
    speedDivider.className = 'divider';

    const nextBtn = makeBtn('nq-next', 'secondary', '⏭');
    nextBtn.title = 'Skip to next video in SpeedQueue';
    nextBtn.setAttribute('aria-label', 'Skip to next item in queue');

    // Separate quick-add control for the current page (non-player tabs only).
    const addBtn = makeBtn('nq-add', 'secondary', '+ Page');
    addBtn.title = 'Add current page to Queue';
    addBtn.setAttribute('aria-label', 'Add current page to queue');

    // Main Queue button is always present and always opens the SpeedQueue page.
    const queueBtn = makeBtn('nq-queue', 'primary');
    queueBtn.title = 'Open SpeedQueue';
    queueBtn.setAttribute('aria-label', 'Open SpeedQueue');
    const queueLabel = document.createElement('span');
    queueLabel.textContent = 'Queue';
    const queueBadge = document.createElement('span');
    queueBadge.className = 'badge';
    queueBtn.append(queueLabel, queueBadge);

    const collapseBtn = makeBtn('nq-collapse', 'close', '−');
    collapseBtn.title = 'Minimize bar';
    collapseBtn.setAttribute('aria-label', 'Minimize SpeedQueue controls');

    pill.append(speedBtn, speedPlusBtn, speedDivider, nextBtn, addBtn, queueBtn, collapseBtn);
    wrap.append(toast, pill);
    pillShadow.append(style, dot, wrap);

    pillUi = {
      dot,
      dotLabel,
      dotBadge,
      wrap,
      toast,
      speedBtn,
      speedPlusBtn,
      speedDivider,
      nextBtn,
      addBtn,
      queueBtn,
      queueLabel,
      queueBadge,
      collapseBtn,
    };

    dot.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      pillCollapsed = false;
      renderFloatingPill();
    });

    speedBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      toggleTwoXSpeed();
    });

    speedPlusBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      stepFasterSpeed();
    });

    nextBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      if (primaryMedia) primaryMedia.pause();
      triggerAdvanceToQueue(false);
    });

    addBtn.addEventListener('click', async (e) => {
      if (!e.isTrusted) return;
      if (isPlayerTab) return;
      const media = extractPageMediaMetadata();
      const res = await browser.runtime
        .sendMessage({ type: 'ADD_TO_QUEUE', item: media })
        .catch(() => null);
      if (res?.ok) {
        inQueue = true;
        showPillToast(res.deduplicated ? 'Already in Queue' : 'Added to Queue!');
        setTimeout(() => refreshTabContext(), 300);
      } else {
        showPillToast('Could not add to queue');
      }
    });

    queueBtn.addEventListener('click', async (e) => {
      if (!e.isTrusted) return;
      const res = await browser.runtime
        .sendMessage({ type: 'OPEN_FULL_PLAYER' })
        .catch(() => null);
      if (!res?.ok) showPillToast('Could not open queue');
    });

    collapseBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      pillCollapsed = true;
      renderFloatingPill();
    });
  }

  function renderFloatingPill() {
    if (!shouldShowFloatingPill()) {
      removePillHost();
      return;
    }
    ensurePillHost();
    const refs = pillUi;
    if (!refs) return;

    const activeRate = primaryMedia ? primaryMedia.playbackRate : desiredRate;
    const isFast = activeRate >= 1.95;

    // Collapsed dot vs expanded bar
    setShown(refs.wrap, !pillCollapsed);
    setShown(refs.dot, pillCollapsed);
    refs.dotLabel.textContent = isFast ? formatRateLabel(activeRate) : 'SQ';
    refs.dotBadge.textContent = remainingCount > 0 ? String(remainingCount) : '';
    setShown(refs.dotBadge, remainingCount > 0);

    // (3A) One-Tap 2× Toggle + Faster Stepper (shown whenever a video/audio element exists)
    const showSpeed = Boolean(primaryMedia);
    setShown(refs.speedBtn, showSpeed);
    setShown(refs.speedPlusBtn, showSpeed);
    setShown(refs.speedDivider, showSpeed);
    if (showSpeed) {
      refs.speedBtn.className = isFast ? 'primary' : 'secondary';
      refs.speedBtn.textContent = isFast ? formatRateLabel(activeRate) : '2×';
      refs.speedBtn.title = isFast ? 'Tap to return to 1×' : 'Jump to 2× speed';
      refs.speedBtn.setAttribute(
        'aria-label',
        isFast ? `Playback speed ${formatRateLabel(activeRate)} — return to 1×` : 'Jump to 2× playback speed',
      );
    }

    // Skip button
    setShown(refs.nextBtn, hasNext && (isPlayerTab || remainingCount > 0));

    // Quick-add current page: only on normal (non-player) tabs, as a separate secondary control
    setShown(refs.addBtn, !isPlayerTab);
    if (!isPlayerTab) {
      refs.addBtn.className = 'secondary';
      refs.addBtn.textContent = inQueue ? '✓ Page' : '+ Page';
      refs.addBtn.title = inQueue ? 'Already in Queue — open Queue to manage it' : 'Add current page to Queue';
      refs.addBtn.setAttribute(
        'aria-label',
        inQueue ? 'Current page is already in queue' : 'Add current page to queue',
      );
    }

    // Main Queue button: always opens the full SpeedQueue page (never just silently adds)
    refs.queueBtn.className = 'primary';
    refs.queueLabel.textContent = 'Queue';
    refs.queueBtn.title = remainingCount > 0 ? `Open SpeedQueue — ${remainingCount} up next` : 'Open SpeedQueue';
    refs.queueBtn.setAttribute(
      'aria-label',
      remainingCount > 0 ? `Open SpeedQueue, ${remainingCount} item${remainingCount === 1 ? '' : 's'} up next` : 'Open SpeedQueue',
    );
    refs.queueBadge.textContent = remainingCount > 0 ? String(remainingCount) : '';
    setShown(refs.queueBadge, remainingCount > 0);
  }

  // -------------------------------------------------------------------------
  // Context Sync & Messaging
  // -------------------------------------------------------------------------
  async function refreshTabContext() {
    try {
      const hasMedia = Boolean(findPrimaryMediaElement());
      const res = await browser.runtime.sendMessage({
        type: 'GET_TAB_CONTEXT',
        url: location.href,
        hasMedia,
      });
      if (!res || !res.ok) return;
      isPlayerTab = Boolean(res.isPlayerTab);
      if (!isPlayerTab) {
        stopAutoplayLoop();
        removeTapToPlayOverlay();
      }
      inQueue = Boolean(res.inQueue);
      remainingCount = Number(res.remainingCount) || 0;
      currentItem = res.currentItem || null;
      nextItem = res.nextItem || null;
      hasNext = Boolean(res.hasNext);
      hasPrev = Boolean(res.hasPrev);
      if (Array.isArray(res.queuedCanonicalUrls)) {
        queuedCanonicalUrls = new Set(res.queuedCanonicalUrls);
      }
      if (res.settings) {
        settings = { ...settings, ...res.settings };
        if (Number.isFinite(settings.playbackRate)) {
          desiredRate = settings.playbackRate;
        }
      }

      syncPageWorldConfig();

      const best = findPrimaryMediaElement();
      if (best) {
        attachToMediaElement(best);
        applyMediaPreferences(best);
        startProgressTicker();
      }
      if (isPlayerTab) {
        startProgressTicker();
        if (res.shouldAutoplay && autoplayStartedForUrl !== location.href) {
          startAutoplayLoop();
        }
      }

      renderFloatingPill();
      scheduleThumbnailScan();
    } catch {
      // Background may be waking up
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.from !== 'page') return;
    if (data.type === 'MEDIA_SESSION_ACTION') {
      // Only the active player tab may relay media-session next/prev actions.
      if (!isPlayerTab) return;
      if (data.action === 'next') {
        triggerAdvanceToQueue(false);
      } else if (data.action === 'prev') {
        browser.runtime.sendMessage({ type: 'PREV_TRACK' }).catch(() => {});
      }
    } else if (data.type === 'SPA_NAVIGATE_RESULT' && typeof data.requestId === 'string') {
      const resolver = pendingSpaRequests.get(data.requestId);
      if (resolver) {
        pendingSpaRequests.delete(data.requestId);
        resolver(Boolean(data.handled));
      }
    }
  });

  browser.runtime.onMessage.addListener((message, sender) => {
    if (!message || typeof message.type !== 'string') return undefined;
    const expectedId = browser.runtime.id;
    if (sender && expectedId && sender.id && sender.id !== expectedId) return undefined;

    if (message.type === 'NEXTQUEUE_EXTRACT_MEDIA') {
      return Promise.resolve({ ok: true, media: extractPageMediaMetadata() });
    }

    if (message.type === 'NEXTQUEUE_SPA_NAVIGATE_YT') {
      if (typeof message.videoId !== 'string' || !/^[a-zA-Z0-9_-]{6,15}$/.test(message.videoId)) {
        return Promise.resolve({ ok: false, handled: false });
      }
      isPlayerTab = true;
      currentItem = message.item || currentItem;
      if (message.settings) {
        settings = { ...settings, ...message.settings };
        if (Number.isFinite(settings.playbackRate)) desiredRate = settings.playbackRate;
      }
      hasNext = Boolean(message.hasNext);
      hasPrev = Boolean(message.hasPrev);
      endedFiredForUrl = '';
      countdownCancelledForUrl = '';
      autoplayStartedForUrl = '';
      transitionLockUntil = Date.now() + 4500;
      hideUpNextCountdown();
      syncPageWorldConfig();
      startProgressTicker();

      const requestId = `spa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      return new Promise((resolve) => {
        const timeout = setTimeout(() => {
          pendingSpaRequests.delete(requestId);
          resolve({ ok: true, handled: false });
        }, 1200);

        pendingSpaRequests.set(requestId, (handled) => {
          clearTimeout(timeout);
          if (handled) {
            startAutoplayLoop();
            setTimeout(() => refreshTabContext(), 600);
          }
          resolve({ ok: true, handled });
        });

        postToPage({
          channel: CHANNEL,
          from: 'content',
          type: 'SPA_NAVIGATE_YT',
          videoId: message.videoId,
          requestId,
        });
      });
    }

    if (message.type === 'NEXTQUEUE_PLAYER_ACTIVATE') {
      isPlayerTab = true;
      currentItem = message.item || currentItem;
      if (message.settings) {
        settings = { ...settings, ...message.settings };
        if (Number.isFinite(settings.playbackRate)) desiredRate = settings.playbackRate;
      }
      hasNext = Boolean(message.hasNext);
      hasPrev = Boolean(message.hasPrev);
      endedFiredForUrl = '';
      countdownCancelledForUrl = '';
      autoplayStartedForUrl = '';
      hideUpNextCountdown();
      syncPageWorldConfig();
      startProgressTicker();

      const best = findPrimaryMediaElement();
      if (best) attachToMediaElement(best);
      if (message.autoplay) startAutoplayLoop();
      refreshTabContext();
      return Promise.resolve({ ok: true });
    }

    if (message.type === 'NEXTQUEUE_TAB_SYNC') {
      isPlayerTab = Boolean(message.isPlayerTab);
      if (!isPlayerTab) {
        stopAutoplayLoop();
        removeTapToPlayOverlay();
      }
      // Only update queue context when the background explicitly included it for this tab
      if (Object.prototype.hasOwnProperty.call(message, 'currentItem')) {
        currentItem = message.currentItem || null;
      }
      if (Object.prototype.hasOwnProperty.call(message, 'nextItem')) {
        nextItem = message.nextItem || null;
      }
      if (Object.prototype.hasOwnProperty.call(message, 'hasNext')) {
        hasNext = Boolean(message.hasNext);
      }
      const remainingCountProp = Object.prototype.hasOwnProperty.call(message, 'remainingCount');
      remainingCount = Number(message.remainingCount) || 0;
      hasPrev = Boolean(message.hasPrev);
      const hasNextProp = Object.prototype.hasOwnProperty.call(message, 'hasNext');
      if (remainingCountProp && remainingCount === 0 && !(hasNextProp && message.hasNext)) {
        nextItem = null;
        hasNext = false;
      }
      if (Array.isArray(message.queuedCanonicalUrls)) {
        queuedCanonicalUrls = new Set(message.queuedCanonicalUrls);
      }
      if (message.settings) {
        settings = { ...settings, ...message.settings };
        if (Number.isFinite(settings.playbackRate)) {
          desiredRate = settings.playbackRate;
          if (primaryMedia) applyMediaPreferences(primaryMedia);
        }
      }
      const syncHasQueueContext = Object.prototype.hasOwnProperty.call(message, 'nextItem');
      syncPageWorldConfig();
      renderFloatingPill();
      scheduleThumbnailScan();
      if (!syncHasQueueContext && !isPlayerTab && remainingCount > 0 && findPrimaryMediaElement()) {
        // Non-known-site page with real media: fetch its scoped Up Next context
        refreshTabContext();
      }
      return Promise.resolve({ ok: true });
    }

    if (message.type === 'NEXTQUEUE_CONTROL') {
      handlePlayerControl(message.action, message.value);
      return Promise.resolve({ ok: true });
    }

    return undefined;
  });

  document.addEventListener('fullscreenchange', () => renderFloatingPill());

  const observer = new MutationObserver(() => {
    if (document.hidden) return;
    const best = findPrimaryMediaElement();
    if (best && best !== primaryMedia) {
      attachToMediaElement(best);
      renderFloatingPill();
    }
    scheduleThumbnailScan();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleThumbnailScan();
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  const handlePossibleNavigation = () => {
    if (location.href === trackedUrl) return;
    trackedUrl = location.href;
    endedFiredForUrl = '';
    countdownCancelledForUrl = '';
    appliedResumeForUrl = '';
    autoplayStartedForUrl = '';
    hideUpNextCountdown();
    // Only detach if the underlying <video> element actually changed or left the DOM
    const best = findPrimaryMediaElement();
    if (!best || best !== primaryMedia) {
      detachPrimaryMedia();
    }
    if (isPlayerTab && !pageMatchesCurrentItem()) {
      stopAutoplayLoop();
      removeTapToPlayOverlay();
    }
    setTimeout(() => refreshTabContext(), 350);
  };

  window.addEventListener('yt-navigate-finish', handlePossibleNavigation);
  window.addEventListener('popstate', handlePossibleNavigation);
  window.setInterval(handlePossibleNavigation, 1500);

  refreshTabContext();
})();
