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
    if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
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
  if (extractYouTubeId(rawUrl)) return true;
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
      const t = u.searchParams.get('t');
      if (t) clean.searchParams.set('t', t);
      return clean.toString();
    }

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
 * Get fallback thumbnail URL (e.g., YouTube hqdefault) when none provided.
 */
export function resolveThumbnail(thumbnail, rawUrl) {
  if (thumbnail && /^https?:\/\//i.test(thumbnail)) return thumbnail;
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
 * Create a normalized queue item object.
 */
export function createQueueItem(input = {}) {
  const url = normalizePlaybackUrl(input.url || '');
  const canonicalUrl = canonicalizeUrl(input.url || '');
  const directType = input.directMediaUrl
    ? classifyDirectMediaUrl(input.directMediaUrl) || input.mediaType || 'video'
    : classifyDirectMediaUrl(url);

  const mediaType = input.mediaType || directType || 'page';
  const directMediaUrl =
    input.directMediaUrl && /^https?:\/\//i.test(input.directMediaUrl)
      ? input.directMediaUrl
      : directType
        ? url
        : '';

  return {
    id: input.id || `nq_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    url,
    canonicalUrl,
    directMediaUrl,
    mediaType, // 'video' | 'audio' | 'page'
    title: cleanMediaTitle(input.title, url),
    author: (input.author || '').trim() || getDomainLabel(url),
    domain: getDomainLabel(url),
    thumbnail: resolveThumbnail(input.thumbnail, url),
    duration: Number.isFinite(input.duration) && input.duration > 0 ? Math.floor(input.duration) : 0,
    resumeTime: Number.isFinite(input.resumeTime) && input.resumeTime > 0 ? Math.floor(input.resumeTime) : 0,
    addedAt: input.addedAt || Date.now(),
    playedAt: input.playedAt || 0,
  };
}
