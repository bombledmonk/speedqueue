/**
 * Shared media URL canonicalization, detection, and formatting utilities.
 * Pure ES module — safe to import in background, popup, player, and Node tests.
 */

const DIRECT_AUDIO_EXT_RE = /\.(mp3|m4a|ogg|oga|opus|wav|flac|aac|weba)(\?|#|$)/i;
const DIRECT_VIDEO_EXT_RE = /\.(mp4|m4v|webm|ogv|mov|mkv)(\?|#|$)/i;

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'si',
  'pp',
  'feature',
  'ab_channel',
  'ref',
  'ref_src',
  'ref_url',
]);

const KNOWN_MEDIA_HOST_PATTERNS = [
  /(^|\.)youtube\.com$/i,
  /(^|\.)youtu\.be$/i,
  /(^|\.)music\.youtube\.com$/i,
  /(^|\.)vimeo\.com$/i,
  /(^|\.)soundcloud\.com$/i,
  /(^|\.)bandcamp\.com$/i,
  /(^|\.)dailymotion\.com$/i,
  /(^|\.)twitch\.tv$/i,
  /(^|\.)mixcloud\.com$/i,
  /(^|\.)rumble\.com$/i,
  /(^|\.)odysee\.com$/i,
  /(^|\.)tiktok\.com$/i,
  /(^|\.)bilibili\.com$/i,
  /(^|\.)podcasts\.apple\.com$/i,
  /(^|\.)pocketcasts\.com$/i,
  /(^|\.)overcast\.fm$/i,
  /(^|\.)archive\.org$/i,
];

const MAX_URL_LENGTH = 2048;
const MAX_TITLE_LENGTH = 300;
const MAX_AUTHOR_LENGTH = 120;
const MAX_ID_LENGTH = 80;
const MAX_DURATION_SECONDS = 24 * 60 * 60;

function clampString(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function finiteNonNegative(value, fallback = 0, max = MAX_DURATION_SECONDS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, n);
}

/**
 * Extract a YouTube video ID from standard watch, shorts, live, embed, or youtu.be URLs.
 */
export function extractYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      return id && /^[a-zA-Z0-9_-]{6,15}$/.test(id) ? id : null;
    }
    const isYouTube = host === 'youtube.com' || host.endsWith('.youtube.com');
    const isNoCookie = host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com');
    if (isYouTube || isNoCookie) {
      if (u.pathname === '/watch') {
        const v = u.searchParams.get('v');
        return v && /^[a-zA-Z0-9_-]{6,15}$/.test(v) ? v : null;
      }
      const match = u.pathname.match(/^\/(shorts|embed|live|v)\/([a-zA-Z0-9_-]{6,15})/);
      if (match) return match[2];
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Identify an Instagram or Facebook reel: { site, id }, or null. Both sites have several addresses
 * for the same reel (/reel/ID, /reels/ID, /someone/reel/ID, m. and www.).
 */
export function extractReel(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
      const m = u.pathname.match(/^\/(?:[\w.]+\/)?reels?\/([\w-]{8,40})(?:\/|$)/);
      return m ? { site: 'instagram', id: m[1] } : null;
    }
    if (host === 'facebook.com' || host.endsWith('.facebook.com')) {
      const m = u.pathname.match(/^\/reels?\/(\d{6,25})(?:\/|$)/);
      return m ? { site: 'facebook', id: m[1] } : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Which of the two queues a page or item belongs to. Instagram and Facebook are 'reels'; everything
 * else, YouTube Shorts included, is 'videos'. The two never play into each other. Facebook's own
 * pages for long videos (/watch, /someone/videos/...) count as videos.
 */
export function laneForUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'reels';
    if (host === 'facebook.com' || host.endsWith('.facebook.com')) {
      return /^\/(?:watch|[^/]+\/videos)(?:\/|$)/.test(u.pathname) ? 'videos' : 'reels';
    }
  } catch {
    // Not a web address
  }
  return 'videos';
}

/**
 * Determine whether a URL points directly to an audio or video file.
 */
export function classifyDirectMediaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (!/^https?:\/\//i.test(rawUrl)) return null;
  try {
    const u = new URL(rawUrl);
    if (DIRECT_AUDIO_EXT_RE.test(u.pathname)) return 'audio';
    if (DIRECT_VIDEO_EXT_RE.test(u.pathname)) return 'video';
  } catch {
    return null;
  }
  return null;
}

/**
 * Heuristic check for whether a URL is a known media platform URL.
 */
export function isKnownMediaUrl(rawUrl) {
  if (!rawUrl) return false;
  if (classifyDirectMediaUrl(rawUrl)) return true;
  if (extractYouTubeId(rawUrl) || extractReel(rawUrl)) return true;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    return KNOWN_MEDIA_HOST_PATTERNS.some((re) => re.test(host));
  } catch {
    return false;
  }
}

/**
 * Normalize a media URL for clean deduplication and standalone queue playback.
 * - Strips tracking params (utm_*, si, feature, etc.)
 * - For YouTube video URLs, strips `list` & `index` so YouTube's own playlist
 *   does not hijack NextQueue's queue order.
 */
export function canonicalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return rawUrl;

    const ytId = extractYouTubeId(rawUrl);
    if (ytId) {
      // Keep mobile or desktop YouTube watch cleanly without playlist hijack
      const clean = new URL('https://m.youtube.com/watch');
      clean.searchParams.set('v', ytId);
      // A start time (&t=) is not part of the video's identity: YouTube adds it to links of
      // half-watched videos, and keeping it made the same video look like a different one.
      return clean.toString();
    }

    const reel = extractReel(rawUrl);
    if (reel) return `https://www.${reel.site}.com/reel/${reel.id}/`;

    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        u.searchParams.delete(key);
      }
    }
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Return a clean playback URL (preserves original host unless youtu.be/tracking).
 */
export function normalizePlaybackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return rawUrl;
    const ytId = extractYouTubeId(rawUrl);
    if (ytId) {
      const host = u.hostname.toLowerCase();
      const targetHost = host === 'music.youtube.com' ? 'music.youtube.com' : 'm.youtube.com';
      const clean = new URL(`https://${targetHost}/watch`);
      clean.searchParams.set('v', ytId);
      return clean.toString();
    }
    const reel = extractReel(rawUrl);
    // On phones, Instagram's /reel/ address can stop at an "open in the app" page; /reels/ plays.
    if (reel) return `https://www.${reel.site}.com/${reel.site === 'instagram' ? 'reels' : 'reel'}/${reel.id}/`;
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        u.searchParams.delete(key);
      }
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Clean noisy tab titles like "(2) Video Title - YouTube".
 */
export function cleanMediaTitle(rawTitle, fallbackUrl = '') {
  let title = (rawTitle || '').trim();
  title = title.replace(/^\(\d+\+?\)\s+/, '');
  title = title.replace(/\s*[-|–—]\s*(YouTube|YouTube Music|Vimeo|SoundCloud|Dailymotion|Twitch)$/i, '');
  title = title.trim();
  if (title) return title;

  try {
    const u = new URL(fallbackUrl);
    const lastSegment = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    if (lastSegment) {
      return lastSegment.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[-_]+/g, ' ');
    }
    return u.hostname;
  } catch {
    return 'Untitled Media';
  }
}

/**
 * Extract readable site/domain name.
 */
export function getDomainLabel(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname.replace(/^(www\.|m\.)/i, '');
  } catch {
    return '';
  }
}

/**
 * Get a safe HTTPS thumbnail URL (e.g., YouTube hqdefault) when none provided.
 * Only https:// images are accepted so queue/import data can never load insecure or
 * non-HTTP image schemes into extension pages.
 */
export function resolveThumbnail(thumbnail, rawUrl) {
  if (typeof thumbnail === 'string') {
    const trimmed = thumbnail.trim();
    if (trimmed.length <= MAX_URL_LENGTH && /^https:\/\//i.test(trimmed)) {
      try {
        if (new URL(trimmed).protocol === 'https:') return trimmed;
      } catch {
        // Fall through to generated fallback
      }
    }
  }
  const ytId = extractYouTubeId(rawUrl);
  if (ytId) return `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
  return '';
}

/**
 * Format seconds into m:ss or h:mm:ss.
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  }
  return `${m}:${ss}`;
}

/**
 * Validate whether a user-entered string is an HTTP(S) URL.
 */
export function parseHttpUrl(input) {
  if (!input || typeof input !== 'string') return null;
  let trimmed = input.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) {
      trimmed = `https://${trimmed}`;
    } else {
      return null;
    }
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Create a normalized queue item object. Returns null if the URL is not a valid http(s) URL.
 * All string fields are length-clamped and thumbnails are restricted to https://.
 */
export function createQueueItem(input = {}) {
  if (!input || typeof input !== 'object') return null;
  const rawUrl = typeof input.url === 'string' ? input.url.trim().slice(0, MAX_URL_LENGTH) : '';
  const parsedUrl = parseHttpUrl(rawUrl);
  if (!parsedUrl) return null;

  const url = normalizePlaybackUrl(parsedUrl);
  const canonicalUrl = canonicalizeUrl(parsedUrl);

  const rawDirect = typeof input.directMediaUrl === 'string'
    ? input.directMediaUrl.trim().slice(0, MAX_URL_LENGTH)
    : '';
  const parsedDirect = rawDirect ? parseHttpUrl(rawDirect) : null;
  const directCandidate = parsedDirect && classifyDirectMediaUrl(parsedDirect) ? parsedDirect : '';
  const directType = directCandidate ? classifyDirectMediaUrl(directCandidate) : classifyDirectMediaUrl(url);

  const mediaType = ['video', 'audio', 'page'].includes(input.mediaType)
    ? input.mediaType
    : directType || 'page';

  const rawId = typeof input.id === 'string' ? input.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, MAX_ID_LENGTH) : '';
  const id = rawId.length >= 4 ? rawId : `nq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  // The address of a video or reel is a code that says nothing, so it is no use as a title.
  const site = extractReel(url)?.site;
  const nameless = extractYouTubeId(url)
    ? 'YouTube video'
    : site && (site === 'instagram' ? 'Instagram reel' : 'Facebook reel');
  const givenTitle = clampString(input.title, MAX_TITLE_LENGTH);
  const title = (
    nameless && !givenTitle.trim() ? nameless : cleanMediaTitle(givenTitle, url)
  ).slice(0, MAX_TITLE_LENGTH);
  const author = (clampString(input.author, MAX_AUTHOR_LENGTH).trim() || getDomainLabel(url)).slice(0, MAX_AUTHOR_LENGTH);

  return {
    id,
    url,
    canonicalUrl,
    directMediaUrl: directCandidate || (directType ? url : ''),
    mediaType, // 'video' | 'audio' | 'page'
    title,
    author,
    domain: getDomainLabel(url),
    thumbnail: resolveThumbnail(clampString(input.thumbnail, MAX_URL_LENGTH), url),
    duration: Number.isFinite(input.duration) && input.duration > 0
      ? Math.floor(finiteNonNegative(input.duration, 0))
      : 0,
    resumeTime: Number.isFinite(input.resumeTime) && input.resumeTime > 0
      ? Math.floor(finiteNonNegative(input.resumeTime, 0))
      : 0,
    addedAt: Number.isFinite(input.addedAt) && input.addedAt > 0 ? Math.floor(input.addedAt) : Date.now(),
    playedAt: Number.isFinite(input.playedAt) && input.playedAt > 0 ? Math.floor(input.playedAt) : 0,
  };
}
