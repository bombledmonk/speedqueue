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
 * 4. Volume boost for the current video only, with YouTube's loudness data for "match normal"
 * 5. Background Play Fix coordination + Lock-Screen MediaSession Next/Prev relay.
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
    controlsPlacement: 'page',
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
  let loadedSinceLock = false; // the next video has replaced the one that just ended
  let autoplayDeadline = 0;
  let autoplayRetryTimer = null;
  let autoplayStartedForUrl = '';
  let progressInterval = null;
  const pendingSpaRequests = new Map();
  let pillCollapsed = true;
  let isBoundTab = false; // the queue plays in this tab, whatever it is showing right now
  let sleepAtEnd = false;
  let urlSince = Date.now(); // when we arrived at the current URL
  let playerInfo = null; // latest { videoId, title, author, loudnessDb, playability } from the player
  let advanceCheck = null; // { url, at, allowed } answer to "may this tab continue the queue?"
  let announcedUrl = ''; // last URL we told the background is playing here

  let countdownHost = null;
  let countdownShadow = null;
  let countdownVisible = false;
  let tapToPlayOverlay = null;
  let thumbToastHost = null;
  let thumbToastShadow = null;
  let thumbToastTimer = null;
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

  /** Same as extractReel() in media-utils.js: { site, id } of an Instagram or Facebook reel. */
  function extractReel(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      if (isHostOrSubdomain(u.hostname, 'instagram.com')) {
        const m = u.pathname.match(/^\/(?:[\w.]+\/)?reels?\/([\w-]{8,40})(?:\/|$)/);
        return m ? { site: 'instagram', id: m[1] } : null;
      }
      if (isHostOrSubdomain(u.hostname, 'facebook.com')) {
        const m = u.pathname.match(/^\/reels?\/(\d{6,25})(?:\/|$)/);
        return m ? { site: 'facebook', id: m[1] } : null;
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
      const reel = extractReel(u.toString());
      if (reel) return `https://www.${reel.site}.com/reel/${reel.id}/`;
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
      if (extractYouTubeId(u.toString()) || extractReel(u.toString())) return true;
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
    if (extractReel(currentItem.url) || isReelsPage()) {
      return canonicalizeLocalUrl(currentItem.url) === canonicalizeLocalUrl(getMediaUrl());
    }
    try {
      const cur = new URL(currentItem.url);
      const page = new URL(location.href);
      return cur.origin === page.origin && cur.pathname === page.pathname;
    } catch {
      return false;
    }
  }

  // ---- Swipe feeds: YouTube Shorts, Instagram and Facebook reels ----
  function isShortsPage() {
    return isYouTubeHost(location.hostname) && /^\/shorts(\/|$)/.test(location.pathname);
  }

  function isReelsPage() {
    return (
      (isHostOrSubdomain(location.hostname, 'instagram.com') ||
        isHostOrSubdomain(location.hostname, 'facebook.com')) &&
      /^\/(?:[\w.]+\/)?reels?(\/|$)/.test(location.pathname)
    );
  }

  function isSwipeFeed() {
    return isShortsPage() || isReelsPage();
  }

  /** Same as laneForUrl() === 'reels' in media-utils.js: this page belongs to the Reels queue. */
  function isReelSite() {
    if (isHostOrSubdomain(location.hostname, 'instagram.com')) return true;
    return (
      isHostOrSubdomain(location.hostname, 'facebook.com') &&
      !/^\/(?:watch|[^/]+\/videos)(?:\/|$)/.test(location.pathname)
    );
  }

  /** The clip being watched: the one across the middle of the screen. The feed preloads others. */
  function findShortOnScreen() {
    const middle = window.innerHeight / 2;
    return (
      Array.from(document.querySelectorAll('video')).find((v) => {
        const r = v.getBoundingClientRect();
        return (
          r.width >= 150 && r.top < middle && r.bottom > middle && r.left < window.innerWidth && r.right > 0 &&
          Boolean(v.currentSrc || v.src || v.readyState > 0)
        );
      }) || null
    );
  }

  /** Instagram's numeric media id written in base 64 is the code in the reel's address. */
  function instagramCode(mediaId) {
    const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let n = BigInt(mediaId);
    let code = '';
    while (n > 0n) {
      code = digits[Number(n % 64n)] + code;
      n /= 64n;
    }
    return code;
  }

  /** Walk up from a clip through the elements that belong to it alone, not to its neighbours. */
  function* clipAncestors(video) {
    for (let n = video?.parentElement; n && n !== document.body; n = n.parentElement) {
      if (n.querySelectorAll('video').length > 1) return;
      yield n;
    }
  }

  /**
   * Address of the reel on screen. Mobile Instagram leaves the first reel's address in the
   * address bar while you swipe, so its own page markup is asked first.
   */
  function getReelUrl() {
    if (isHostOrSubdomain(location.hostname, 'instagram.com')) {
      for (const n of clipAncestors(findShortOnScreen())) {
        const mark = n.querySelector('[id^="clipsoverlayPOLARIS_"], [data-instancekey^="id-vpuid-"]');
        if (!mark) continue;
        const id =
          mark.id.match(/^clipsoverlayPOLARIS_(\d{15,20})$/)?.[1] ||
          mark.dataset.instancekey?.match(/^id-vpuid-(?:POLARIS_)?(\d{15,20})[0-9a-f]{8}-/)?.[1];
        if (id) return `https://www.instagram.com/reel/${instagramCode(id)}/`;
        break;
      }
    }
    return location.href;
  }

  const cleanText = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  /** The longest piece of writing in a post is what its author wrote about it. */
  function findCaption(scope, heading, author) {
    let caption = '';
    for (const el of scope.querySelectorAll('[dir="auto"], h1')) {
      const text = cleanText(el.textContent);
      if (heading?.contains(el) || text === author || text.length <= caption.length) continue;
      if (!/\p{L}{2}/u.test(text)) continue; // like counts, separators
      if (el.querySelector('[aria-hidden="true"]')) continue; // the shortened copy, with "... more"
      caption = text;
    }
    return caption;
  }

  function describeReel(author, caption) {
    const short = caption.length > 120 ? `${caption.slice(0, 117).trimEnd()}…` : caption;
    const site = isHostOrSubdomain(location.hostname, 'instagram.com') ? 'Instagram' : 'Facebook';
    return { title: short || (author ? `Reel by ${author}` : `${site} reel`), author: author || site };
  }

  /** Who posted the reel on screen and what they wrote. Page metadata does not follow swipes. */
  function getReelInfo(video) {
    let author = '';
    let caption = '';
    for (const n of clipAncestors(video)) {
      const link = Array.from(n.querySelectorAll('a[href$="/reels/"]')).find((a) =>
        /^\/[\w.]+\/reels\/$/.test(a.getAttribute('href')),
      );
      const heading = isHostOrSubdomain(location.hostname, 'facebook.com') ? n.querySelector('h2') : null;
      if (!link && !heading) continue;
      author = link
        ? link.getAttribute('href').split('/')[1]
        : cleanText(document.createTreeWalker(heading, NodeFilter.SHOW_TEXT).nextNode()?.data);
      caption = findCaption(n, heading, author);
      break;
    }
    return describeReel(author, caption);
  }

  // ---- Videos inside posts of the normal Instagram and Facebook feeds ----
  const POST_SELECTOR = 'article, [role="article"], [aria-posinset], [data-pagelet^="FeedUnit_"]';

  /** The post around a feed video; without a recognisable one, whatever is clearly its own. */
  function findPost(clip) {
    const post = clip.closest(POST_SELECTOR);
    if (post) return post;
    const limit = clip.getBoundingClientRect().height + 420;
    let own = null;
    for (const n of clipAncestors(clip)) {
      if (n.getBoundingClientRect().height > limit) break;
      own = n;
    }
    return own;
  }

  /**
   * Address of the reel in a feed post, or null when in doubt: a missing button is better than
   * one that saves somebody else's reel. (Comments and suggestions can link to other ones.)
   */
  function getFeedReelUrl(clip) {
    const post = findPost(clip);
    if (!post) return null;
    const around = clip.closest('a[href]')?.href;
    if (extractReel(around)) return canonicalizeLocalUrl(around); // the picture itself is the link
    const onInstagram = isHostOrSubdomain(location.hostname, 'instagram.com');

    if (!onInstagram) {
      // Facebook writes the video's number on an element around it. The links in a post are
      // placeholders until you point at them.
      for (let n = clip; n; n = n === post ? null : n.parentElement) {
        const id = n.dataset?.videoId;
        if (/^\d{6,25}$/.test(id || '')) return `https://www.facebook.com/reel/${id}/`;
      }
    }

    const idIn = (a) => {
      try {
        const u = new URL(a.getAttribute('href'), location.href);
        if (u.searchParams.has('comment_id')) return null;
        if (onInstagram) {
          if (!isHostOrSubdomain(u.hostname, 'instagram.com')) return null;
          // A post and a reel with the same code are the same thing.
          return u.pathname.match(/^\/(?:[\w.]+\/)?(?:p|reels?)\/([\w-]{8,40})(?:\/|$)/)?.[1] || null;
        }
        if (!isHostOrSubdomain(u.hostname, 'facebook.com')) return null;
        return (
          u.pathname.match(/^\/(?:reels?|[^/]+\/videos(?:\/[^/]+)?)\/(\d{6,25})(?:\/|$)/)?.[1] ||
          (/^\/watch\/?$/.test(u.pathname) && u.searchParams.get('v')?.match(/^\d{6,25}$/)?.[0]) ||
          null
        );
      } catch {
        return null;
      }
    };
    const links = Array.from(post.querySelectorAll('a[href]')).filter(idIn);
    const dated = links.find((a) => a.querySelector('time')); // the post's own link carries its date
    const ids = new Set(links.map(idIn));
    const id = dated ? idIn(dated) : ids.size === 1 ? [...ids][0] : null;
    if (id) return `https://www.${onInstagram ? 'instagram' : 'facebook'}.com/reel/${id}/`;
    if (ids.size > 1) return null;

    if (onInstagram) {
      const here = location.pathname.match(/^\/(?:[\w.]+\/)?p\/([\w-]{8,40})(?:\/|$)/)?.[1];
      if (here && document.querySelectorAll('video').length === 1) return `https://www.instagram.com/reel/${here}/`;
      const mark = post.querySelector('[data-instancekey^="id-vpuid-"]')?.dataset.instancekey;
      const mediaId = mark?.match(/^id-vpuid-(?:POLARIS_)?(\d{15,20})[0-9a-f]{8}-/)?.[1];
      if (mediaId) return `https://www.instagram.com/reel/${instagramCode(mediaId)}/`;
    }
    return null;
  }

  function getFeedReelInfo(clip) {
    const post = findPost(clip);
    const heading = post.querySelector('h2, h3, h4');
    let author = '';
    if (isHostOrSubdomain(location.hostname, 'instagram.com')) {
      const profile = Array.from(post.querySelectorAll('a[href]')).find(
        (a) => /^\/[\w.]+\/$/.test(a.getAttribute('href')) && cleanText(a.textContent),
      );
      author = profile ? profile.getAttribute('href').split('/')[1] : '';
    } else if (heading) {
      author = cleanText(document.createTreeWalker(heading, NodeFilter.SHOW_TEXT).nextNode()?.data);
    }
    const picture = Array.from(post.querySelectorAll('img')).find(
      (i) => i.getBoundingClientRect().width >= 150 && /^https:/.test(i.currentSrc || i.src),
    );
    return {
      ...describeReel(author, findCaption(post, heading, author)),
      thumbnail: /^https:/.test(clip.poster || '') ? clip.poster : picture?.currentSrc || picture?.src || '',
      duration: Number.isFinite(clip.duration) ? Math.floor(clip.duration) : 0,
      mediaType: 'video',
    };
  }

  function isMiniplayerOpen() {
    return Boolean(document.querySelector('ytd-app[miniplayer-is-active], ytd-miniplayer[active]'));
  }

  /**
   * URL of the media this tab is on. Same as the address bar, except in YouTube's desktop
   * miniplayer, where a video keeps playing while you browse other pages.
   */
  function getMediaUrl() {
    if (isReelsPage()) return getReelUrl();
    if (isYouTubeHost(location.hostname) && !extractYouTubeId(location.href) && isMiniplayerOpen()) {
      if (playerInfo?.videoId) return `https://m.youtube.com/watch?v=${playerInfo.videoId}`;
    }
    return location.href;
  }

  /**
   * Is this something the user chose to watch, so that the queue should continue after it?
   *
   * Everything else must never start the queue: muted previews that play while scrolling a feed
   * (on mobile YouTube those run in the very same player as real videos), Shorts and reels, posts
   * in the Instagram and Facebook feeds, looping background clips, and short muted ads on news sites.
   */
  function isDeliberateMedia(mediaEl) {
    if (!mediaEl) return false;
    if (isPlayerTab) return true;
    if (isSwipeFeed() || isReelSite()) return false;
    if (isYouTubeHost(location.hostname)) return Boolean(extractYouTubeId(getMediaUrl()));
    if (mediaEl.loop || mediaEl.muted || mediaEl.volume === 0) return false;
    return Number.isFinite(mediaEl.duration) && mediaEl.duration >= 30;
  }

  /** A page of search results. Whatever plays there is a preview or a word being pronounced. */
  function isSearchPage() {
    const host = location.hostname.replace(/^(www|m)\./, '');
    if (/^google\.(com?\.)?[a-z]{2,3}$/.test(host)) return true; // not photos.google.com and the like
    if (host === 'bing.com') return /^\/(search|images|videos\/search|$)/.test(location.pathname);
    return /^(duckduckgo\.com|search\.brave\.com|([a-z]{2}\.)?search\.yahoo\.com|ecosia\.org|startpage\.com|yandex\.(com|ru))$/.test(host);
  }

  /** Is this worth a floating button over someone else's page? Most sites carry clips nobody chose. */
  const watchedMedia = new WeakMap();
  function isWorthControls(mediaEl) {
    if (!mediaEl?.isConnected) return false;
    const src = mediaEl.currentSrc || mediaEl.src;
    if (watchedMedia.has(mediaEl) && watchedMedia.get(mediaEl) === src) return true; // even if muted since
    if (mediaEl.muted || mediaEl.volume === 0 || mediaEl.duration < 30) return false;
    if (!mediaEl.paused && mediaEl.readyState >= 1) {
      watchedMedia.set(mediaEl, src);
      return true;
    }
    // Not started yet: only a player you can see (hidden ones are for sound effects and the like)
    const rect = mediaEl.getBoundingClientRect();
    if (mediaEl.tagName === 'AUDIO') return mediaEl.controls && rect.width > 0;
    return rect.width >= 200 && rect.height >= 110;
  }

  function findPrimaryMediaElement() {
    if (isSearchPage()) return null;
    if (isSwipeFeed()) return findShortOnScreen();
    if (isYouTubeHost(location.hostname)) {
      // Off a video page, whatever is playing is a feed preview. Leave it alone entirely.
      if (!extractYouTubeId(location.href) && !isMiniplayerOpen()) return null;
      const main = document.querySelector('#movie_player video, .html5-video-player video');
      if (main && (main.currentSrc || main.src || main.readyState > 0)) return main;
    }
    const candidates = Array.from(document.querySelectorAll('video, audio')).filter((el) => {
      if (el.tagName === 'AUDIO') return Boolean(el.currentSrc || el.src || el.querySelector('source'));
      const rect = el.getBoundingClientRect();
      const hasSrc = Boolean(el.currentSrc || el.src || el.querySelector('source') || el.readyState > 0);
      return hasSrc && (rect.width >= 80 || rect.height >= 60 || !el.paused);
    });
    if (candidates.length === 0) return null;

    const isBackdrop = (el) => el.loop && el.muted;
    candidates.sort((a, b) => {
      if (isBackdrop(a) !== isBackdrop(b)) return isBackdrop(a) ? 1 : -1;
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
    const url = getMediaUrl();
    if (isReelsPage()) {
      return {
        url,
        ...getReelInfo(mediaEl),
        thumbnail: /^https:/.test(mediaEl?.poster || '') ? mediaEl.poster : '',
        duration: Number.isFinite(mediaEl?.duration) ? Math.floor(mediaEl.duration) : 0,
        mediaType: 'video',
        directMediaUrl: '', // the file's own address expires; the reel's page does not
        hasMediaElement: Boolean(mediaEl),
      };
    }
    const ytId = extractYouTubeId(url);
    // After an in-page switch, YouTube's page metadata lags behind the video for a while (and
    // og: tags never update at all). Only the player itself says reliably what is on, so for
    // YouTube nothing else is trusted until the page has settled.
    const info = getCurrentPlayerInfo();
    const isYouTube = isYouTubeHost(location.hostname);
    const settled = !isYouTube || Boolean(info) || Date.now() - urlSince > 4000;
    const msMeta = isYouTube ? null : navigator.mediaSession?.metadata;

    let title = isYouTube ? info?.title || (settled ? document.title : '') :
      msMeta?.title ||
      getMetaContent([
        'meta[property="og:title"]',
        'meta[name="twitter:title"]',
      ]) ||
      document.title;

    title = title
      .replace(/^\(\d+\+?\)\s+/, '')
      .replace(/\s*[-|–—]\s*(YouTube|YouTube Music|Vimeo|SoundCloud|Dailymotion|Twitch)$/i, '')
      .trim();
    if (isYouTube && /^YouTube( Music)?$/i.test(title)) title = ''; // page not filled in yet

    const author = isYouTube
      ? info?.author || ''
      : msMeta?.artist || getMetaContent(['meta[name="author"]', 'link[itemprop="name"]']) || getDomain();

    let thumbnail = ytId
      ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`
      : (Array.isArray(msMeta?.artwork) && msMeta.artwork.length > 0
          ? msMeta.artwork[msMeta.artwork.length - 1]?.src
          : '') ||
        getMetaContent(['meta[property="og:image"]', 'meta[name="twitter:image"]']) ||
        (mediaEl?.tagName === 'VIDEO' ? mediaEl.poster : '');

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

    const hasMediaElement = Boolean(mediaEl || ytId || DIRECT_MEDIA_RE.test(location.href));

    return {
      url,
      title: title || (isYouTube ? '' : document.title || getDomain()),
      author,
      thumbnail,
      duration,
      mediaType,
      directMediaUrl,
      hasMediaElement,
    };
  }

  function requestPlayerInfo() {
    if (isYouTubeHost(location.hostname)) postToPage({ channel: CHANNEL, from: 'content', type: 'GET_INFO' });
  }

  /** What the player says about the current video, or null if it is still on a different one. */
  function getCurrentPlayerInfo() {
    const id = extractYouTubeId(location.href);
    if (!playerInfo?.videoId) return null;
    return !id || playerInfo.videoId === id ? playerInfo : null;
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
      isBoundTab,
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
    renderControls();
  }

  function toggleTwoXSpeed() {
    const cur = primaryMedia ? primaryMedia.playbackRate : desiredRate;
    const next = cur >= 1.95 ? 1.0 : 2.0;
    applySpeedToMedia(primaryMedia, next, { persist: true });
  }

  function stepFasterSpeed() {
    const cur = primaryMedia ? primaryMedia.playbackRate : desiredRate;
    const next = FAST_SPEEDS.find((s) => s > cur + 0.05) || 4.0;
    applySpeedToMedia(primaryMedia, next, { persist: true });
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
    // Leftover (hidden) ad markup stays in the page after an ad; counting it used to block
    // auto-advance for the rest of the video.
    const overlay = document.querySelector('.ytp-ad-player-overlay, .ytp-ad-player-overlay-layout, .ytp-ad-preview-container');
    return Boolean(overlay && overlay.getClientRects().length > 0);
  }

  function canAutoAdvanceHere() {
    if (!settings.autoAdvance && !sleepAtEnd) return false;
    if (!nextItem && !sleepAtEnd) return false;
    if (!isDeliberateMedia(primaryMedia)) return false;
    if (countdownCancelledForUrl === location.href) return false;
    if (Date.now() < transitionLockUntil) return false;
    if (isYouTubeAdPlaying()) return false;
    if (advanceCheck?.url === location.href && !advanceCheck.allowed) return false;
    return true;
  }

  /**
   * Near the end of a video, ask the background whether this tab should continue the queue. It
   * checks whether another tab is playing right now, and gives a fresh answer for what is next.
   */
  async function refreshAdvanceCheck() {
    const url = location.href;
    if (advanceCheck?.url === url && Date.now() - advanceCheck.at < 4000) return;
    advanceCheck = { url, at: Date.now(), allowed: advanceCheck?.url === url ? advanceCheck.allowed : false };
    const res = await browser.runtime
      .sendMessage({ type: 'CAN_ADVANCE', url: getMediaUrl() })
      .catch(() => null);
    if (location.href !== url) return;
    // No answer at all (background still waking up): fall back to what we already know. The
    // background decides again when the video ends anyway.
    advanceCheck = { url, at: Date.now(), allowed: res?.ok ? Boolean(res.allowed || res.sleepAtEnd) : true };
    if (res?.ok && res.allowed) {
      nextItem = res.nextItem || null;
      hasNext = Boolean(nextItem);
      sleepAtEnd = Boolean(res.sleepAtEnd);
      renderControls();
    }
    // Very short video, or the user jumped to the end: it finished while we were asking.
    if (primaryMedia?.ended && canAutoAdvanceHere()) triggerAdvanceToQueue(true);
  }

  async function triggerAdvanceToQueue(auto = true) {
    if (auto && (endedFiredForUrl === location.href || Date.now() < transitionLockUntil)) return;
    if (auto && isYouTubeAdPlaying()) return;
    const fromUrl = location.href;
    endedFiredForUrl = fromUrl;
    transitionLockUntil = Date.now() + 4500;
    loadedSinceLock = false;
    hideUpNextCountdown();
    if (auto && sleepAtEnd) {
      // "Stop after this one": hold the site's own autoplay back too.
      primaryMedia?.pause();
    } else {
      // Keep background audio wake-lock alive across the transition gap when Android screen is off!
      postToPage({ channel: CHANNEL, from: 'content', type: 'START_KEEPALIVE' });
    }
    const res = await browser.runtime
      .sendMessage({ type: 'NEXT_TRACK', auto, currentUrl: getMediaUrl() })
      .catch(() => null);
    if (location.href !== fromUrl) return;
    if (!res?.ok) {
      // Background was not reachable; let the 'ended' event or the ticker try again.
      endedFiredForUrl = '';
      transitionLockUntil = 0;
    } else if (res.ignored) {
      advanceCheck = { url: fromUrl, at: Date.now(), allowed: false };
      transitionLockUntil = 0;
      postToPage({ channel: CHANNEL, from: 'content', type: 'STOP_KEEPALIVE' });
    }
  }

  /** Tell the background what the user started here, so the queue can follow them to this tab. */
  function announcePlaying() {
    if (!primaryMedia || primaryMedia.paused || isYouTubeAdPlaying()) return;
    if (!isDeliberateMedia(primaryMedia) || announcedUrl === location.href) return;
    if (isYouTubeHost(location.hostname) && !getCurrentPlayerInfo() && Date.now() - urlSince < 4000) {
      requestPlayerInfo(); // its answer calls us again
      return;
    }
    const url = location.href;
    announcedUrl = url;
    browser.runtime
      .sendMessage({ type: 'MEDIA_PLAYING', media: extractPageMediaMetadata() })
      .then((res) => {
        if (location.href !== url) return;
        if (res?.ignored) announcedUrl = ''; // another tab was playing; try again on the next play
        else refreshTabContext();
      })
      .catch(() => {
        announcedUrl = '';
      });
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
        pointer-events: auto; box-sizing: border-box;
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

    // Reels start muted. From the queue they should be heard, wherever Firefox allows it.
    if (mediaEl.muted && isReelsPage() && navigator.getAutoplayPolicy?.(mediaEl) === 'allowed') {
      mediaEl.muted = false;
    }

    // Already actively playing with loaded data -> mission accomplished!
    if (!mediaEl.paused && !mediaEl.ended && mediaEl.readyState >= 2) {
      if (mediaEl.muted && isReelsPage()) showThumbnailToast('Firefox started this reel muted. Tap it for sound');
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
      handlePossibleNavigation();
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
      requestPlayerInfo();
      announcePlaying();
      reportProgressNow();
      renderControls();
    };

    const onVolumeChange = () => {
      announcePlaying(); // unmuting makes it deliberate
      renderControls();
    };

    const onPause = () => {
      reportProgressNow();
      renderControls();
    };

    const onLoadedMetadata = () => {
      applyMediaPreferences(mediaEl);
      if (Date.now() < autoplayDeadline) attemptAutoplay(mediaEl);
      reportProgressNow();
      renderControls(); // now we know how long it is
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
      renderControls();
    };

    const onTimeUpdate = () => {
      if (isYouTubeAdPlaying()) {
        if (countdownVisible) hideUpNextCountdown();
        return;
      }
      // Once the new video is really playing, unlock the transition guard early. (Otherwise jumping
      // straight to its end was ignored, and it started over instead of moving on.)
      if (mediaEl.currentTime > 0.5 && (mediaEl.currentTime < 4 || loadedSinceLock) && !mediaEl.paused) {
        if (transitionLockUntil > Date.now()) transitionLockUntil = 0;
      }
      // (Reels can be very short, and may repeat without ever reporting an end.)
      const shortest = isReelSite() ? 1.5 : 10;
      if (mediaEl.paused || mediaEl.seeking || !(mediaEl.duration >= shortest && mediaEl.duration < Infinity)) {
        return;
      }
      // Wall-clock seconds left: at 2× the last 6 seconds of video pass in 3.
      const remaining = (mediaEl.duration - mediaEl.currentTime) / Math.max(1, mediaEl.playbackRate || 1);
      if (remaining <= 10 && isDeliberateMedia(mediaEl)) refreshAdvanceCheck();
      if (!canAutoAdvanceHere()) {
        if (countdownVisible) hideUpNextCountdown();
        return;
      }
      if (remaining <= 6.0 && remaining > 0.65 && !sleepAtEnd) {
        showOrUpdateUpNextCountdown(remaining);
      } else if (remaining > 6.5 && countdownVisible) {
        hideUpNextCountdown();
      }

      // Hijack Guard: jump to our queue before YouTube's built-in Up Next redirects.
      // IMPORTANT: Do NOT call mediaEl.pause() here — pausing drops Android's screen-off audio wake-lock!
      if ((settings.hijackGuard || sleepAtEnd || mediaEl.loop) && remaining <= 0.65) {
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
    mediaEl.addEventListener('playing', onPlay);
    mediaEl.addEventListener('volumechange', onVolumeChange);
    // The same element moved on to another video
    const onLoadStart = () => {
      loadedSinceLock = true;
      handlePossibleNavigation();
    };
    mediaEl.addEventListener('loadstart', onLoadStart);

    mediaEl.__nqCleanup = () => {
      mediaEl.removeEventListener('ended', onEnded);
      mediaEl.removeEventListener('play', onPlay);
      mediaEl.removeEventListener('pause', onPause);
      mediaEl.removeEventListener('loadedmetadata', onLoadedMetadata);
      mediaEl.removeEventListener('canplay', onCanPlay);
      mediaEl.removeEventListener('ratechange', onRateChange);
      mediaEl.removeEventListener('timeupdate', onTimeUpdate);
      mediaEl.removeEventListener('playing', onPlay);
      mediaEl.removeEventListener('volumechange', onVolumeChange);
      mediaEl.removeEventListener('loadstart', onLoadStart);
    };

    if (isReelsPage()) recheckBoost(); // each reel is a separate element
    applyMediaPreferences(mediaEl);
    syncPageWorldConfig();
    if (isPlayerTab && Date.now() < autoplayDeadline) attemptAutoplay(mediaEl);
    // It may have started before we got here
    announcePlaying();
    renderControls();
  }

  function detachPrimaryMedia() {
    if (primaryMedia && typeof primaryMedia.__nqCleanup === 'function') {
      primaryMedia.__nqCleanup();
      delete primaryMedia.__nqCleanup;
    }
    primaryMedia = null;
  }

  function reportProgressNow() {
    if (!isBoundTab || !primaryMedia || isYouTubeAdPlaying()) return;
    const meta = extractPageMediaMetadata();
    browser.runtime
      .sendMessage({
        type: 'REPORT_PROGRESS',
        progress: {
          url: meta.url,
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
      if (isPlayerTab) skipIfUnavailable();
      if (primaryMedia) {
        // Screen-off fallback: if timeupdate was throttled and media already ended, advance now!
        if (primaryMedia.ended && canAutoAdvanceHere()) {
          triggerAdvanceToQueue(true);
          return;
        }
        if (isBoundTab) reportProgressNow();
        announcePlaying();
      }
    }, 3000);
  }

  /** A queued video that was removed or blocked would otherwise stall the queue forever. */
  function skipIfUnavailable() {
    const status = getCurrentPlayerInfo()?.playability;
    if (!/^(ERROR|UNPLAYABLE)$/.test(status || '')) {
      requestPlayerInfo();
      return;
    }
    if (!settings.autoAdvance || !nextItem || Date.now() - urlSince < 5000) return;
    // (an element without any video in it still counts as "not paused" once play() was called)
    if (primaryMedia && !primaryMedia.paused && primaryMedia.readyState >= 2) return;
    showThumbnailToast('Skipped a video that is not available');
    triggerAdvanceToQueue(true);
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
    renderControls();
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
      /* On feed videos: above the layers these sites put over the picture to catch taps */
      .nq-feed-btn {
        top: var(--nq-top, 8px) !important;
        right: var(--nq-right, 8px) !important;
        z-index: 2147483000 !important;
        pointer-events: auto !important;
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

    // Sit above the floating controls when they are open, not on top of them.
    const panel = ui?.placement === 'floating' && !pillCollapsed ? ui.host.getBoundingClientRect() : null;
    thumbToastHost.style.bottom = panel?.height
      ? `${Math.round(window.innerHeight - panel.top + 10)}px`
      : 'calc(72px + env(safe-area-inset-bottom, 0px))';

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
        max-width: 100%; box-sizing: border-box;
      }
      .msg {
        min-width: 0; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
      }
      button {
        border: none; border-radius: 999px;
        background: linear-gradient(135deg, #7c3aed, #ec4899);
        color: #fff; font-family: inherit; font-size: 12px; font-weight: 800;
        min-height: 36px; padding: 5px 12px; cursor: pointer; white-space: nowrap; flex: none;
      }
    `;
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    const txt = document.createElement('span');
    txt.className = 'msg';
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

  /** "Added to Reels: Dancing at home" */
  function describeAdded(res, mode) {
    const name = res.item?.title || 'video';
    if (mode === 'next') return `Plays next: ${name}`;
    const where = res.lane === 'reels' ? 'Reels' : '';
    if (res.deduplicated) return `${where ? 'Already in Reels' : 'Already queued'}: ${name}`;
    return `Added${where ? ' to Reels' : ''}: ${name}`;
  }

  /**
   * The round + button. getItem() is asked at the moment of the tap, because these sites reuse the
   * same elements for other videos while you scroll.
   * Returns { btn, handle }; pass pointer and click events on btn to handle.
   */
  function createPlusButton(getItem, what) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nq-thumb-btn';
    btn.title = 'Tap: Add to Queue • Hold: Play Next';
    let holdTimer = null;
    let triggeredHold = false;
    const cancelHold = () => {
      clearTimeout(holdTimer);
      holdTimer = null;
    };

    const add = async (mode) => {
      const item = getItem();
      if (!item) return;
      const type = mode === 'next' ? 'PLAY_NEXT' : 'ADD_TO_QUEUE';
      const res = await browser.runtime.sendMessage({ type, item }).catch(() => null);
      if (!res?.ok) {
        showThumbnailToast('Could not add to queue');
        return;
      }
      queuedCanonicalUrls.add(canonicalizeLocalUrl(item.url));
      markPlusButton(btn, true, what);
      showThumbnailToast(describeAdded(res, mode), mode === 'next' ? null : item);
      refreshTabContext();
    };

    const handle = (e) => {
      if (!e.isTrusted) return;
      if (e.type === 'pointerdown') {
        e.stopPropagation();
        triggeredHold = false;
        cancelHold();
        holdTimer = setTimeout(() => {
          triggeredHold = true;
          add('next');
        }, 420);
      } else if (e.type === 'click') {
        e.preventDefault();
        e.stopPropagation();
        cancelHold();
        if (!triggeredHold) add('queue');
        triggeredHold = false;
      } else if (/^pointer(up|cancel|leave)$/.test(e.type)) {
        cancelHold();
      }
    };
    return { btn, handle };
  }

  function markPlusButton(btn, queued, what) {
    btn.classList.toggle('nq-queued', queued);
    const label = queued ? '✓' : '+';
    if (btn.textContent !== label) btn.textContent = label;
    const Name = what[0].toUpperCase() + what.slice(1);
    btn.setAttribute('aria-label', queued ? `${Name} is in SpeedQueue` : `Add ${what} to SpeedQueue`);
  }

  // ---- + on reels in the normal Instagram and Facebook feeds ----
  const feedButtons = new Map(); // clip -> { btn, handle }

  // These sites listen for taps high up in the page. Ours are taken out before they get there, or
  // a tap on + would also open the reel or pause it.
  for (const type of [
    'pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click', 'dblclick',
  ]) {
    window.addEventListener(
      type,
      (e) => {
        const btn = e.target?.closest?.('.nq-feed-btn');
        if (!btn) return;
        e.stopImmediatePropagation();
        for (const b of feedButtons.values()) if (b.btn === btn) b.handle(e);
      },
      { capture: true, passive: false },
    );
  }

  /**
   * Top right corner of the picture, on the innermost element where the post's own layers do not
   * cover it. Returns true once that is settled, false to look again when it is on screen.
   */
  function placeFeedButton(clip, btn) {
    const post = findPost(clip);
    const box = clip.getBoundingClientRect();
    const putOn = (host) => {
      const outer = host.getBoundingClientRect();
      btn.style.setProperty('--nq-top', `${Math.round(box.top - outer.top + 8)}px`);
      btn.style.setProperty('--nq-right', `${Math.round(outer.right - box.right + 8)}px`);
      if (btn.parentElement !== host) host.appendChild(btn); // (moving it again would wake our observer)
    };
    let host = btn.isConnected ? btn.parentElement : clip.tagName === 'VIDEO' ? clip.parentElement : clip;
    for (;;) {
      const wasStatic = getComputedStyle(host).position === 'static';
      if (wasStatic) host.style.position = 'relative';
      putOn(host);
      const r = btn.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight) return false;
      const onTop = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (onTop === btn) return true;
      if (!post.contains(onTop)) return false; // a dialog, or the site's top bar: it will go away
      if (host === post || !post.contains(host.parentElement)) return true; // as good as it gets
      if (wasStatic) host.style.position = '';
      host = host.parentElement;
    }
  }

  function scanFeedReels() {
    const wanted = isReelSite() && !isSwipeFeed();
    const clips = new Set();
    if (wanted) {
      for (const clip of document.querySelectorAll('video, [data-video-id]')) {
        // Facebook shows a still in a [data-video-id] box until the video is near.
        if (clip.tagName !== 'VIDEO' && clip.querySelector('video')) continue;
        const r = clip.getBoundingClientRect();
        if (r.width < 150 || r.height < 150) continue; // (music on a photo is a video 0 pixels high)
        clips.add(clip);
      }
    }
    for (const [clip, { btn }] of feedButtons) {
      if (clips.has(clip) && btn.isConnected && findPost(clip)?.contains(btn)) continue;
      btn.remove();
      feedButtons.delete(clip);
    }
    for (const clip of clips) {
      const url = getFeedReelUrl(clip);
      let entry = feedButtons.get(clip);
      if (!url) {
        entry?.btn.remove();
        feedButtons.delete(clip);
        continue;
      }
      if (!entry) {
        entry = createPlusButton(() => {
          const live = getFeedReelUrl(clip);
          return live && { url: live, ...getFeedReelInfo(clip) };
        }, 'reel');
        entry.btn.classList.add('nq-feed-btn');
        feedButtons.set(clip, entry);
      }
      if (!entry.placed) entry.placed = placeFeedButton(clip, entry.btn);
      markPlusButton(entry.btn, queuedCanonicalUrls.has(canonicalizeLocalUrl(url)), 'reel');
    }
  }

  function removeAllThumbnailButtons() {
    feedButtons.clear();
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
    scanFeedReels();

    const anchors = document.querySelectorAll('a[href]');
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href');
      if (!isQueueableVideoLink(href)) continue;

      // Must contain an image or be a YouTube thumbnail anchor so we never clutter plain text links
      const img = anchor.querySelector('img');
      const isReelTile = isReelSite() && Boolean(extractReel(href)); // picture may be a background
      if (!img && !isReelTile) continue;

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
        markPlusButton(existingBtn, queuedCanonicalUrls.has(canonical), 'video');
        continue;
      }

      // Skip tiny icons/avatars or active main video player container
      const rect = container.getBoundingClientRect();
      if (rect.width < 95 || rect.height < (img ? 52 : 120)) continue;
      if (container.querySelector('video')) continue;

      const computedPos = window.getComputedStyle(container).position;
      if (computedPos === 'static') {
        container.style.position = 'relative';
      }
      container.classList.add('nq-thumb-container');

      const { btn, handle } = createPlusButton(() => extractCardMetadata(anchor, container), 'video');
      markPlusButton(btn, queuedCanonicalUrls.has(canonical), 'video');
      for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'pointerleave', 'click']) {
        btn.addEventListener(type, handle);
      }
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
  // On-Page Controls: speed, volume boost, quick add, up next
  //
  // On YouTube these are part of the page: a slim row between the video and its title, plus a
  // small Queue button in the top bar. In swipe feeds (Shorts, reels) they are one more button on
  // top of the Like / Comment / Share column. Anywhere we do not know the layout (or if YouTube changes
  // it), the same controls fall back to a small floating dot that opens on tap.
  // -------------------------------------------------------------------------
  const FLOATING_HOST_ID = 'nextqueue-floating-pill-host';
  const PAGE_HOST_ID = 'speedqueue-page-controls';
  const HEADER_HOST_ID = 'speedqueue-header-button';
  const SHORT_HOST_ID = 'speedqueue-short-button';

  function isSiteDisabled() {
    return Array.isArray(settings.disabledDomains) && settings.disabledDomains.includes(getDomain());
  }

  function wantsPageControls() {
    return isYouTubeHost(location.hostname) && settings.controlsPlacement !== 'floating';
  }

  function isVisible(el) {
    return Boolean(el) && el.isConnected && el.getClientRects().length > 0;
  }

  /** The element our control row sits directly in front of on a watch page. */
  function findPageAnchor() {
    if (!extractYouTubeId(location.href) || isShortsPage()) return null;
    const selectors = [
      'ytm-slim-video-metadata-section-renderer', // mobile
      '#below ytd-watch-metadata', // desktop
    ];
    for (const sel of selectors) {
      const el = Array.from(document.querySelectorAll(sel)).find(isVisible);
      if (el) return el;
    }
    return null;
  }

  /** Where the Queue button goes in the top bar: { parent, before }. */
  function findHeaderSlot() {
    // (YouTube is trying out a rebuilt bar on mobile Shorts: yt-top-bar-view-model)
    const mobile = Array.from(
      document.querySelectorAll('header.mobile-topbar-header, ytm-app > yt-top-bar-view-model'),
    ).find(isVisible);
    if (mobile) {
      const logo = mobile.querySelector(':scope > ytm-home-logo');
      return { parent: mobile, before: logo ? logo.nextSibling : null };
    }
    const desktop = document.querySelector('ytd-masthead #end');
    if (isVisible(desktop)) return { parent: desktop, before: desktop.firstChild };
    return null;
  }

  /** 'page' | 'short' | 'floating' | 'waiting' | null (nothing to show here) */
  function decidePlacement() {
    if (!settings.showFloatingPill || isSiteDisabled()) return null;
    if (wantsPageControls() && findPageAnchor()) return 'page';
    if (document.fullscreenElement) return null;
    if (settings.controlsPlacement !== 'floating' && isSwipeFeed()) {
      // Once there, stay (hidden if need be) while one clip slides out and the next one in.
      return ui?.placement === 'short' || findShortOnScreen() ? 'short' : null;
    }
    if (wantsPageControls()) {
      if (extractYouTubeId(location.href)) {
        // YouTube builds the page in stages; give the real spot a moment before falling back.
        return Date.now() - urlSince < 6000 ? 'waiting' : 'floating';
      }
      return findHeaderSlot() ? null : 'floating';
    }
    if (isPlayerTab || isYouTubeHost(location.hostname)) return 'floating';
    if (isReelSite()) return primaryMedia || isQueueablePage() ? 'floating' : null;
    return isQueueableVideoLink(location.href) || isWorthControls(primaryMedia) ? 'floating' : null;
  }

  /** Is this page itself something that can go in the queue (not just a home or search page)? */
  function isQueueablePage() {
    if (isYouTubeHost(location.hostname)) return Boolean(extractYouTubeId(location.href));
    // (On the Instagram and Facebook feeds each post has its own + instead.)
    if (isReelSite()) return Boolean(extractReel(getMediaUrl()));
    return Boolean(findPrimaryMediaElement()) || isQueueableVideoLink(location.href);
  }

  function svgIcon(paths, size = 18) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', 'currentColor');
      p.setAttribute('stroke-width', '2');
      p.setAttribute('stroke-linecap', 'round');
      p.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(p);
    }
    return svg;
  }
  const ICON_QUEUE = ['M4 6h16', 'M4 12h9', 'M4 18h7', 'M16 12.5v7l5.5-3.5z'];
  const ICON_VOLUME = ['M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z', 'M15.5 9a4 4 0 0 1 0 6', 'M18.3 6.3a8 8 0 0 1 0 11.4'];
  const ICON_TUNE = ['M4 7h9', 'M19 7h1', 'M16 4.5v5', 'M4 17h1', 'M11 17h9', 'M8 14.5v5'];
  const ICON_SKIP = ['M6 5.5v13l9.5-6.5z', 'M18.5 5.5v13'];

  /** Match the page: YouTube flips between light and dark independently of the system. */
  function isPageDark() {
    if (isYouTubeHost(location.hostname)) {
      const root = document.documentElement;
      if (root.hasAttribute('dark')) return true;
    }
    for (const el of [document.querySelector('ytm-app, ytd-app'), document.body, document.documentElement]) {
      const m = el && getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
      if (!m || (m.length === 4 && Number(m[3]) < 0.5)) continue;
      return 0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2] < 128;
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  }

  const CONTROLS_CSS = `
    :host { all: initial; }
    .root {
      --text: #0f0f0f; --muted: #606060; --chip: rgba(0, 0, 0, 0.06); --line: rgba(0, 0, 0, 0.1);
      --accent: #6d28d9; --on-accent: #fff; --surface: #fff;
      font-family: Roboto, system-ui, -apple-system, sans-serif; font-size: 14px; line-height: 1.3;
      color: var(--text); -webkit-tap-highlight-color: transparent;
    }
    .root.dark {
      --text: #f1f1f1; --muted: #aaa; --chip: rgba(255, 255, 255, 0.12); --line: rgba(255, 255, 255, 0.16);
      --accent: #a78bfa; --on-accent: #17102b; --surface: #212121;
    }
    [hidden] { display: none !important; }
    button {
      appearance: none; border: 0; margin: 0; font: inherit; font-weight: 500; color: inherit;
      background: var(--chip); height: 40px; padding: 0 14px; border-radius: 999px;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      white-space: nowrap; cursor: pointer; touch-action: manipulation;
    }
    button:active { opacity: 0.65; }
    button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    button.on { background: var(--accent); color: var(--on-accent); }
    svg { flex: none; }
    .row { display: flex; align-items: center; gap: 8px; }
    .spacer { flex: 1; min-width: 0; }
    .group { display: inline-flex; background: var(--chip); border-radius: 999px; }
    .group button { background: transparent; }
    .group button.on { background: var(--accent); }
    #nq-speed { min-width: 52px; }
    #nq-speed-plus { width: 42px; padding: 0; font-size: 18px; }
    #nq-boost { position: relative; }
    #nq-boost .hint {
      position: absolute; top: 5px; right: 8px; width: 7px; height: 7px; border-radius: 50%;
      background: var(--accent);
    }

    .next {
      margin-top: 8px; padding-left: 14px; background: var(--chip); border-radius: 12px;
      min-height: 44px; overflow: hidden;
    }
    .next button { background: transparent; border-radius: 0; height: 44px; }
    #nq-queue {
      flex: 1; min-width: 0; padding: 0; justify-content: flex-start; gap: 8px; font-weight: 400;
    }
    #nq-queue .label { color: var(--muted); flex: none; }
    #nq-queue .title { overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
    #nq-next { padding: 0 16px; }

    .volume { margin-top: 8px; padding: 10px 14px 12px; background: var(--chip); border-radius: 12px; }
    .volume .value { font-weight: 500; min-width: 46px; text-align: right; font-variant-numeric: tabular-nums; }
    .volume input {
      flex: 1; min-width: 0; height: 40px; margin: 0; accent-color: var(--accent); cursor: pointer;
      touch-action: none;
    }
    .volume .note { color: var(--muted); font-size: 13px; }
    .volume button { height: 36px; padding: 0 12px; }

    .root.page { padding: 10px 12px 4px; }
    .root.page.desktop { padding: 0 0 10px; }

    .root.floating .panel {
      width: min(372px, calc(100vw - 24px)); box-sizing: border-box; padding: 10px;
      background: var(--surface); border: 1px solid var(--line); border-radius: 18px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
    }
    .next #nq-collapse { width: 48px; padding: 0; font-size: 20px; }
    #nq-dot {
      position: relative; width: 46px; height: 46px; padding: 0; background: var(--surface);
      border: 1px solid var(--line); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
    }
    .badge {
      background: var(--accent); color: var(--on-accent); font-size: 11px; font-weight: 700;
      min-width: 18px; height: 18px; padding: 0 5px; box-sizing: border-box; border-radius: 999px;
      display: inline-flex; align-items: center; justify-content: center;
    }
    #nq-dot .badge { position: absolute; top: -5px; right: -5px; }

    #nq-short {
      position: relative; width: 48px; height: 56px; padding: 0; gap: 2px; flex-direction: column;
      justify-content: flex-start; background: transparent; border-radius: 12px;
      font-size: 12px; line-height: 16px; font-weight: 500;
    }
    #nq-short .icon {
      width: 36px; height: 36px; border-radius: 50%; display: flex; flex: none; align-items: center;
      justify-content: center;
    }
    .root.chip #nq-short .icon { background: var(--chip); }
    .root.over #nq-short { color: #fff; text-shadow: 0 0 3px rgba(0, 0, 0, 0.55); }
    .root.over #nq-short svg { filter: drop-shadow(0 0 2px rgba(0, 0, 0, 0.5)); }
    .root #nq-short.on { background: transparent; color: inherit; }
    .root.over #nq-short.on { color: #fff; }
    .root #nq-short.on .icon { background: var(--accent); color: var(--on-accent); }
    #nq-short .hint {
      position: absolute; top: 3px; right: 8px; width: 8px; height: 8px; border-radius: 50%;
      background: var(--accent);
    }
    .root.short .panel {
      position: absolute; right: 52px; bottom: 0; width: 264px; box-sizing: border-box; padding: 10px;
      background: var(--surface); border: 1px solid var(--line); border-radius: 18px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.4);
    }
    .root.short .panel.right { right: auto; left: 52px; }
    .root.short .panel.down { bottom: auto; top: 0; }
    .root.short .volume .row + .row { flex-wrap: wrap; }
    .root.short .note { white-space: nowrap; }

    .root.header { display: flex; align-items: center; height: 100%; }
    .root.header button { position: relative; height: 40px; width: 40px; padding: 0; background: transparent; }
    .root.header .badge {
      position: absolute; top: 2px; right: 0; font-size: 10px; min-width: 16px; height: 16px; padding: 0 4px;
    }
  `;

  let ui = null; // { placement, host, shadow, root, refs }
  let headerUi = null;
  let boostGain = 1;
  let boostPanelOpen = false;
  let shortPanelOpen = false;
  let placementTimer = null;

  function makeHost(id, css) {
    const host = document.createElement('div');
    host.id = id;
    host.style.cssText = css;
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CONTROLS_CSS;
    const root = document.createElement('div');
    root.className = 'root';
    shadow.append(style, root);
    // Taps and keys in our controls are ours: YouTube seeks on arrow keys and opens the
    // description on taps near the title.
    for (const type of ['click', 'pointerdown', 'pointerup', 'touchstart', 'touchmove', 'touchend', 'mousedown', 'mouseup', 'keydown', 'keyup']) {
      host.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
    }
    return { host, shadow, root };
  }

  function makeButton(id, label, ...children) {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = id;
    b.setAttribute('aria-label', label);
    b.title = label;
    b.append(...children);
    return b;
  }

  function onTap(el, fn) {
    // Page scripts cannot fake these taps.
    el.addEventListener('click', (e) => {
      if (e.isTrusted) fn(e);
    });
  }

  async function openQueuePage() {
    const res = await browser.runtime.sendMessage({ type: 'OPEN_FULL_PLAYER' }).catch(() => null);
    if (!res?.ok) showThumbnailToast('Could not open queue');
  }

  async function addCurrentPage() {
    const media = extractPageMediaMetadata();
    const res = await browser.runtime
      .sendMessage({ type: 'ADD_TO_QUEUE', item: media })
      .catch(() => null);
    if (res?.ok) {
      inQueue = true;
      queuedCanonicalUrls.add(canonicalizeLocalUrl(media.url));
      showThumbnailToast(describeAdded(res));
      renderControls();
      setTimeout(() => refreshTabContext(), 300);
    } else {
      showThumbnailToast('Could not add to queue');
    }
  }

  function buildControls(placement) {
    const id = { page: PAGE_HOST_ID, short: SHORT_HOST_ID }[placement] || FLOATING_HOST_ID;
    const css =
      placement === 'page'
        ? 'display:block;'
        : placement === 'short'
          ? 'position:fixed;width:48px;height:56px;visibility:hidden;z-index:2147483646;'
          : 'position:fixed;right:12px;bottom:calc(14px + env(safe-area-inset-bottom, 0px));z-index:2147483646;';
    const { host, shadow, root } = makeHost(id, css);
    root.classList.add(placement);
    if (location.hostname === 'www.youtube.com') root.classList.add('desktop');

    const refs = { panel: document.createElement('div') };
    refs.panel.className = 'panel';

    // Row 1: speed, volume, add
    const row = document.createElement('div');
    row.className = 'row';
    refs.speedGroup = document.createElement('span');
    refs.speedGroup.className = 'group';
    refs.speed = makeButton('nq-speed', 'Jump to 2× speed', '2×');
    refs.speedPlus = makeButton('nq-speed-plus', 'Faster', '+');
    refs.speedGroup.append(refs.speed, refs.speedPlus);
    refs.boostLabel = document.createElement('span');
    refs.boostHint = document.createElement('span');
    refs.boostHint.className = 'hint';
    refs.boost = makeButton('nq-boost', 'Boost volume', svgIcon(ICON_VOLUME), refs.boostLabel, refs.boostHint);
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    refs.add = makeButton('nq-add', 'Add this video to the queue');
    row.append(refs.speedGroup, refs.boost, spacer, refs.add);

    // Row 2 (on demand): volume for this video
    refs.volume = document.createElement('div');
    refs.volume.className = 'volume';
    refs.volume.id = 'nq-volume';
    const sliderRow = document.createElement('div');
    sliderRow.className = 'row';
    refs.slider = document.createElement('input');
    refs.slider.id = 'nq-boost-slider';
    refs.slider.type = 'range';
    refs.slider.min = '100';
    refs.slider.max = '400';
    refs.slider.step = '10';
    refs.slider.setAttribute('aria-label', 'Volume for this video');
    refs.value = document.createElement('span');
    refs.value.className = 'value';
    sliderRow.append(refs.slider, refs.value);
    const noteRow = document.createElement('div');
    noteRow.className = 'row';
    refs.note = document.createElement('span');
    refs.note.className = 'note spacer';
    refs.match = makeButton('nq-boost-match', 'Raise this quiet video to normal volume');
    refs.reset = makeButton('nq-boost-reset', 'Back to normal volume', 'Reset');
    noteRow.append(refs.note, refs.match, refs.reset);
    refs.volume.append(sliderRow, noteRow);

    // Row 3 (when something is queued): what plays next. Tap for the queue.
    refs.next = document.createElement('div');
    refs.next.className = 'row next';
    refs.queue = makeButton('nq-queue', 'Open queue');
    refs.nextLabel = document.createElement('span');
    refs.nextLabel.className = 'label';
    refs.nextTitle = document.createElement('span');
    refs.nextTitle.className = 'title';
    refs.queue.append(refs.nextLabel, refs.nextTitle);
    refs.skip = makeButton('nq-next', 'Play next in queue now', svgIcon(ICON_SKIP, 20));
    refs.next.append(refs.queue, refs.skip);

    refs.panel.append(row, refs.volume, refs.next);

    if (placement === 'floating') {
      refs.dotBadge = document.createElement('span');
      refs.dotBadge.className = 'badge';
      refs.dot = makeButton('nq-dot', 'Open SpeedQueue controls', svgIcon(ICON_QUEUE, 22), refs.dotBadge);
      refs.collapse = makeButton('nq-collapse', 'Minimize SpeedQueue controls', '−');
      refs.next.append(refs.collapse);
      root.append(refs.dot);
      onTap(refs.dot, () => {
        pillCollapsed = false;
        thumbToastHost?.remove(); // it would cover the panel
        renderControls();
      });
      onTap(refs.collapse, () => {
        pillCollapsed = true;
        renderControls();
      });
    }
    if (placement === 'short') {
      refs.shortLabel = document.createElement('span');
      refs.shortHint = document.createElement('span');
      refs.shortHint.className = 'hint';
      const icon = document.createElement('span');
      icon.className = 'icon';
      icon.append(svgIcon(ICON_TUNE, 26));
      refs.short = makeButton('nq-short', 'Speed, volume and queue', icon, refs.shortLabel, refs.shortHint);
      sliderRow.prepend(svgIcon(ICON_VOLUME, 20));
      root.append(refs.short);
      onTap(refs.short, () => {
        shortPanelOpen = !shortPanelOpen;
        requestPlayerInfo();
        renderControls();
      });
      root.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !shortPanelOpen) return;
        shortPanelOpen = false;
        renderControls();
        refs.short.focus();
      });
    }
    root.append(refs.panel);

    onTap(refs.speed, toggleTwoXSpeed);
    onTap(refs.speedPlus, stepFasterSpeed);
    onTap(refs.boost, () => {
      boostPanelOpen = !boostPanelOpen;
      requestPlayerInfo();
      renderControls();
    });
    refs.slider.addEventListener('input', (e) => {
      if (e.isTrusted) setBoost(Number(refs.slider.value) / 100);
    });
    onTap(refs.match, () => setBoost(getMatchGain()));
    onTap(refs.reset, () => setBoost(1));
    onTap(refs.add, addCurrentPage);
    onTap(refs.queue, openQueuePage);
    onTap(refs.skip, () => {
      if (primaryMedia) primaryMedia.pause();
      triggerAdvanceToQueue(false);
    });

    return { placement, host, shadow, root, refs };
  }

  function removeControls() {
    ui?.host.remove();
    ui = null;
  }

  // ---- Volume boost (this video only; page-world.js does the audio work) ----
  function setBoost(gain) {
    boostGain = Math.min(4, Math.max(1, Math.round(gain * 100) / 100));
    postToPage({ channel: CHANNEL, from: 'content', type: 'BOOST_SET', gain: boostGain });
    renderControls();
  }

  /** Gain that brings a quiet video up to YouTube's normal level (1 if it is not quiet). */
  function getMatchGain() {
    const db = getCurrentPlayerInfo()?.loudnessDb;
    if (!Number.isFinite(db) || db > -2) return 1;
    return Math.min(4, Math.round(10 ** (-db / 20) * 10) / 10);
  }

  /** The page script decides whether this is really a new video, and answers with BOOST_STATE. */
  function recheckBoost() {
    boostPanelOpen = false;
    shortPanelOpen = false;
    postToPage({ channel: CHANNEL, from: 'content', type: 'BOOST_CHECK' });
  }

  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  const setLabel = (el, text) => {
    if (el.getAttribute('aria-label') !== text) {
      el.setAttribute('aria-label', text);
      el.title = text;
    }
  };

  /** Put a host where it belongs without disturbing it if it is already there. */
  function mount(host, parent, before) {
    if (before === host) return;
    if (host.parentNode === parent && (host.nextSibling === before || before === undefined)) return;
    parent.insertBefore(host, before || null);
  }

  /**
   * The Like / Comment / Share column of the clip on screen, found by shape rather than by name so
   * that it works on every site and in every language: small buttons stacked along the right edge
   * of the video, or just outside it on wide screens. Returns the icons from the top down.
   */
  function findActionColumn(video) {
    const box = video.getBoundingClientRect();
    const right = Math.min(box.right, window.innerWidth);
    const columns = [];
    for (const el of document.querySelectorAll('button, [role="button"], a[href]')) {
      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.width > 84 || r.height < 16 || r.height > 90) continue;
      const icon = Array.from(el.querySelectorAll('svg, img')).find((i) => i.getClientRects().length > 0);
      const i = icon ? icon.getBoundingClientRect() : r;
      const x = i.left + i.width / 2;
      const y = i.top + i.height / 2;
      if (x < right - 84 || x > right + 110) continue;
      if (y < box.top + box.height * 0.25 || y > Math.min(box.bottom, window.innerHeight)) continue;
      const column = columns.find((c) => Math.abs(c[0].x - x) < 14);
      if (column) column.push({ el, x, y });
      else columns.push([{ el, x, y }]);
    }
    let best = [];
    for (const column of columns) {
      column.sort((a, b) => b.y - a.y);
      // From the bottom up, without the button inside a button, until there is a real gap.
      const run = [column[0]];
      for (const item of column.slice(1)) {
        const gap = run.at(-1).y - item.y;
        if (gap > 130) break;
        if (gap > 24) run.push(item);
      }
      if (run.length > best.length) best = run;
    }
    return best.length >= 2 ? best.reverse() : null;
  }

  /** Put our button one step above that column, and hide it while a dialog covers the clip. */
  function placeShortButton() {
    const { host, root, refs } = ui;
    const video = findShortOnScreen();
    if (!video) {
      host.style.visibility = 'hidden';
      return;
    }
    const box = video.getBoundingClientRect();
    const isResting = Math.abs(box.top + box.height / 2 - window.innerHeight / 2) < window.innerHeight * 0.12;
    if (!isResting && host.style.top) return; // mid-swipe: stay put until the next clip settles

    const column = findActionColumn(video);
    const right = Math.min(box.right, window.innerWidth);
    let x = right - 30;
    let y = Math.max(box.top, 0) + box.height * 0.45;
    let covered = false;
    if (column) {
      const step = Math.min(84, Math.max(58, column[1].y - column[0].y));
      x = column[0].x;
      y = column[0].y - step;
      const onTop = document.elementFromPoint(column[0].x, column[0].y);
      covered = Boolean(onTop) && onTop !== host && !column[0].el.contains(onTop) && !onTop.contains(column[0].el);
      root.classList.toggle('chip', !/^(transparent|rgba\(.*, 0\))$/.test(getComputedStyle(column[0].el).backgroundColor));
    }
    const left = Math.min(window.innerWidth - 48, Math.max(0, x - 24));
    const top = Math.max(56, y - 18);
    host.style.left = `${Math.round(left)}px`;
    host.style.top = `${Math.round(top)}px`;
    host.style.visibility = covered ? 'hidden' : 'visible';
    const over = x < right;
    root.classList.toggle('over', over);
    // Facebook's reel viewer is black even when the rest of the site is light.
    const onBlack = isHostOrSubdomain(location.hostname, 'facebook.com');
    root.classList.toggle('dark', over || onBlack || isPageDark());
    refs.panel.classList.toggle('right', window.innerWidth - left - 48 > 290);
    refs.panel.classList.toggle('down', top < 230);
  }

  function mobileHeaderIcon() {
    return Array.from(
      document.querySelectorAll(
        'header.mobile-topbar-header .mobile-topbar-header-content button, .ytTopBarViewModelTrailingButtons button',
      ),
    ).find(isVisible);
  }

  function renderHeaderButton() {
    const slot =
      settings.showFloatingPill && wantsPageControls() && !isSiteDisabled() ? findHeaderSlot() : null;
    if (!slot) {
      headerUi?.host.remove();
      headerUi = null;
      return;
    }
    if (!headerUi) {
      const { host, shadow, root } = makeHost(HEADER_HOST_ID, 'display:block;flex:none;align-self:center;');
      root.classList.add('header');
      const badge = document.createElement('span');
      badge.className = 'badge';
      const button = makeButton('nq-header-queue', 'Open queue', svgIcon(ICON_QUEUE, 24), badge);
      onTap(button, openQueuePage);
      root.append(button);
      headerUi = { host, shadow, root, button, badge };
    }
    if (headerUi.host.parentNode !== slot.parent) slot.parent.insertBefore(headerUi.host, slot.before);
    // On mobile the top bar is always black above a video and see-through over a Short.
    const onBlack = Boolean(headerUi.host.closest('[data-mode="watch"], .shorts-topbar, yt-top-bar-view-model'));
    headerUi.root.classList.toggle('dark', onBlack || isPageDark());
    setText(headerUi.badge, String(remainingCount));
    headerUi.badge.hidden = remainingCount === 0;
    // Small phone, signed out: YouTube's "Open App" button leaves no room next to the logo.
    const icon = mobileHeaderIcon();
    const crowded = icon && icon.getBoundingClientRect().left < headerUi.host.getBoundingClientRect().right - 14;
    headerUi.root.style.visibility = crowded ? 'hidden' : '';
    setLabel(headerUi.button, remainingCount > 0 ? `Open queue, ${remainingCount} up next` : 'Open queue');
  }

  /**
   * Buttons are created once and updated in place, so a state update arriving between touch-down
   * and touch-up can never swallow a tap.
   */
  function renderControls() {
    renderHeaderButton();
    const placement = decidePlacement();
    if (placement === 'waiting') {
      clearTimeout(placementTimer);
      placementTimer = setTimeout(renderControls, 700);
      if (ui?.placement === 'floating') removeControls();
      return;
    }
    if (!placement) {
      removeControls();
      return;
    }
    if (!ui || ui.placement !== placement) {
      removeControls();
      ui = buildControls(placement);
    }
    if (placement === 'page') {
      const anchor = findPageAnchor();
      mount(ui.host, anchor.parentNode, anchor);
    } else if (!ui.host.isConnected) {
      document.documentElement.appendChild(ui.host);
    }

    const { refs, root } = ui;
    if (placement === 'short') {
      placeShortButton();
      refs.panel.hidden = !shortPanelOpen;
      refs.short.setAttribute('aria-expanded', String(shortPanelOpen));
    } else {
      root.classList.toggle('dark', isPageDark());
    }
    if (placement === 'floating') {
      refs.dot.hidden = !pillCollapsed;
      refs.panel.hidden = pillCollapsed;
      setText(refs.dotBadge, String(remainingCount));
      refs.dotBadge.hidden = remainingCount === 0;
    }

    // Speed
    const rate = primaryMedia ? primaryMedia.playbackRate : desiredRate;
    const isFast = rate >= 1.95;
    refs.speedGroup.hidden = placement === 'floating' && !primaryMedia;
    refs.speed.classList.toggle('on', isFast);
    setText(refs.speed, isFast ? formatRateLabel(rate) : '2×');
    setLabel(refs.speed, isFast ? `Speed ${formatRateLabel(rate)}, tap for normal` : 'Jump to 2× speed');

    // Volume
    const matchGain = getMatchGain();
    const boosted = boostGain > 1;
    const percent = `${Math.round(boostGain * 100)}%`;
    refs.boost.hidden = placement === 'short' || (placement === 'floating' && !primaryMedia);
    refs.boost.classList.toggle('on', boosted);
    refs.boost.setAttribute('aria-expanded', String(boostPanelOpen));
    setText(refs.boostLabel, boosted ? percent : 'Boost');
    refs.boostHint.hidden = boosted || matchGain < 1.4;
    setLabel(
      refs.boost,
      boosted
        ? `Volume ${percent} for this video`
        : matchGain >= 1.4
          ? 'This video is quiet. Boost volume'
          : 'Boost volume',
    );
    refs.volume.hidden = placement !== 'short' && (!boostPanelOpen || refs.boost.hidden);
    setText(refs.value, percent);
    if (Number(refs.slider.value) !== Math.round(boostGain * 100)) {
      refs.slider.value = String(Math.round(boostGain * 100));
    }
    refs.reset.hidden = !boosted;
    refs.match.hidden = matchGain <= 1 || Math.abs(matchGain - boostGain) < 0.05;
    setText(
      refs.match,
      placement === 'short' ? 'Match normal' : `Match normal (${Math.round(matchGain * 100)}%)`,
    );
    setText(refs.note, primaryMedia?.muted ? 'Sound is off' : 'This video only');
    if (placement === 'short') {
      setText(refs.shortLabel, boosted ? percent : formatRateLabel(rate));
      refs.short.classList.toggle('on', boosted || isFast);
      refs.shortHint.hidden = refs.boostHint.hidden;
      setLabel(
        refs.short,
        `Speed, volume and queue. Speed ${formatRateLabel(rate)}, volume ${percent}`,
      );
    }

    // Quick add. Hidden when this video is already playing from the queue.
    refs.add.hidden = isPlayerTab || !isQueueablePage();
    const queued = isSwipeFeed() ? queuedCanonicalUrls.has(canonicalizeLocalUrl(getMediaUrl())) : inQueue;
    refs.add.disabled = queued;
    setText(refs.add, queued ? '✓ Queued' : '+ Queue');
    setLabel(refs.add, queued ? 'Already in the queue' : 'Add this video to the queue');

    // Up next
    const showNext = placement !== 'page' || Boolean(nextItem);
    refs.next.hidden = !showNext;
    setText(refs.nextLabel, nextItem ? 'Up next' : '');
    setText(
      refs.nextTitle,
      nextItem
        ? nextItem.title
        : remainingCount > 0
          ? `${isReelSite() ? 'Reels' : 'Queue'} (${remainingCount})`
          : 'Open queue',
    );
    refs.skip.hidden = !nextItem;
    setLabel(refs.queue, nextItem ? `Open queue. Up next: ${nextItem.title}` : 'Open queue');
  }

  // -------------------------------------------------------------------------
  // Context Sync & Messaging
  // -------------------------------------------------------------------------
  async function refreshTabContext() {
    try {
      const hasMedia = Boolean(findPrimaryMediaElement());
      const res = await browser.runtime.sendMessage({
        type: 'GET_TAB_CONTEXT',
        url: getMediaUrl(),
        hasMedia,
      });
      if (!res || !res.ok) return;
      isPlayerTab = Boolean(res.isPlayerTab);
      isBoundTab = Boolean(res.isBoundTab);
      sleepAtEnd = Boolean(res.sleepAtEnd) && isBoundTab;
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

      renderControls();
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
    if (data.type === 'PLAYER_INFO') {
      const info = data.info && typeof data.info === 'object' ? data.info : null;
      playerInfo = info && {
        videoId: String(info.videoId || '').slice(0, 20),
        title: String(info.title || '').slice(0, 300),
        author: String(info.author || '').slice(0, 120),
        loudnessDb: Number.isFinite(info.loudnessDb) ? info.loudnessDb : null,
        playability: String(info.playability || '').slice(0, 40),
      };
      if (getCurrentPlayerInfo()) announcePlaying();
      renderControls();
    } else if (data.type === 'BOOST_STATE') {
      boostGain = Number.isFinite(data.gain) ? Math.min(4, Math.max(1, data.gain)) : 1;
      if (data.error === 'no-media') showThumbnailToast('Start the video first, then boost it');
      else if (data.error) showThumbnailToast('Volume boost is not possible for this video');
      renderControls();
    } else if (data.type === 'MEDIA_SESSION_ACTION') {
      // Only the tab the queue plays in may relay media-session next/prev actions.
      if (!isBoundTab) return;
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

    if (message.type === 'NEXTQUEUE_PING') {
      const el = primaryMedia || findPrimaryMediaElement();
      return Promise.resolve({
        ok: true,
        playing: Boolean(el && !el.paused && !el.ended && isDeliberateMedia(el)),
      });
    }

    if (message.type === 'NEXTQUEUE_EXTRACT_MEDIA') {
      return Promise.resolve({ ok: true, media: extractPageMediaMetadata() });
    }

    if (message.type === 'NEXTQUEUE_SPA_NAVIGATE_YT') {
      if (typeof message.videoId !== 'string' || !/^[a-zA-Z0-9_-]{6,15}$/.test(message.videoId)) {
        return Promise.resolve({ ok: false, handled: false });
      }
      isPlayerTab = true;
      isBoundTab = true;
      nextItem = message.nextItem || null;
      sleepAtEnd = Boolean(message.sleepAtEnd);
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
      isBoundTab = true;
      nextItem = message.nextItem || null;
      sleepAtEnd = Boolean(message.sleepAtEnd);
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
      if (message.restart && best) best.currentTime = 0;
      if (message.autoplay) startAutoplayLoop();
      refreshTabContext();
      return Promise.resolve({ ok: true });
    }

    if (message.type === 'NEXTQUEUE_TAB_SYNC') {
      isPlayerTab = Boolean(message.isPlayerTab);
      isBoundTab = Boolean(message.isBoundTab);
      sleepAtEnd = Boolean(message.sleepAtEnd) && isBoundTab;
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
        inQueue = queuedCanonicalUrls.has(canonicalizeLocalUrl(getMediaUrl()));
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
      renderControls();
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

  document.addEventListener('fullscreenchange', () => renderControls());

  // Swipe feeds: notice the next clip as soon as it plays, and line the button up once it settles.
  let settleTimers = [];
  function followSwipe(delays) {
    if (!isSwipeFeed()) return;
    settleTimers.forEach(clearTimeout);
    settleTimers = delays.map((ms) =>
      setTimeout(() => {
        const best = findPrimaryMediaElement();
        if (best && best !== primaryMedia) attachToMediaElement(best);
        handlePossibleNavigation();
        renderControls();
      }, ms),
    );
  }
  document.addEventListener(
    'playing',
    () => {
      followSwipe([0, 350, 1000]);
      if (isReelSite()) scheduleThumbnailScan(); // the next post in the feed has loaded its video
    },
    true,
  );
  document.addEventListener('scroll', () => followSwipe([150, 600]), { capture: true, passive: true });
  window.addEventListener('resize', () => followSwipe([100]));
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!shortPanelOpen || e.target === ui?.host) return;
      shortPanelOpen = false;
      renderControls();
    },
    true,
  );

  // YouTube mutates its page constantly, so do the layout-dependent work at most twice a second.
  let mutationTimer = null;
  const observer = new MutationObserver(() => {
    if (document.hidden || mutationTimer) return;
    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      const best = findPrimaryMediaElement();
      if (best && best !== primaryMedia) attachToMediaElement(best);
      renderControls(); // puts our controls back if the site re-rendered around them
      scheduleThumbnailScan();
    }, 500);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleThumbnailScan();
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function handlePossibleNavigation() {
    const here = isReelsPage() ? getMediaUrl() : location.href;
    if (here === trackedUrl) return;
    const sameVideo =
      (extractYouTubeId(trackedUrl) && extractYouTubeId(trackedUrl) === extractYouTubeId(here)) ||
      (extractReel(trackedUrl) && canonicalizeLocalUrl(trackedUrl) === canonicalizeLocalUrl(here));
    trackedUrl = here;
    if (sameVideo) return; // YouTube only tidied up the address (&t=, &pp=...)
    urlSince = Date.now();
    endedFiredForUrl = '';
    countdownCancelledForUrl = '';
    appliedResumeForUrl = '';
    autoplayStartedForUrl = '';
    announcedUrl = '';
    advanceCheck = null;
    recheckBoost();
    hideUpNextCountdown();
    // Only detach if the underlying <video> element actually changed or left the DOM
    const best = findPrimaryMediaElement();
    if (!best || best !== primaryMedia) {
      detachPrimaryMedia();
    }
    if (!pageMatchesCurrentItem()) {
      // This tab wandered off the queue's current item: stop speaking for it.
      isPlayerTab = false;
      stopAutoplayLoop();
      removeTapToPlayOverlay();
    }
    renderControls();
    setTimeout(() => refreshTabContext(), 350);
  }

  window.addEventListener('yt-navigate-finish', handlePossibleNavigation);
  window.addEventListener('state-navigateend', handlePossibleNavigation); // mobile YouTube
  window.addEventListener('popstate', handlePossibleNavigation);
  window.setInterval(handlePossibleNavigation, 1500);

  refreshTabContext();
})();
