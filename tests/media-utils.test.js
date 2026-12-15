import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalizeUrl,
  classifyDirectMediaUrl,
  cleanMediaTitle,
  createQueueItem,
  extractYouTubeId,
  formatDuration,
  isKnownMediaUrl,
  normalizePlaybackUrl,
  parseHttpUrl,
  resolveThumbnail,
} from '../extension/src/shared/media-utils.js';

test('extractYouTubeId handles watch, mobile, shorts, live, and youtu.be URLs', () => {
  assert.equal(extractYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeId('https://m.youtube.com/watch?v=abc123XYZ_-'), 'abc123XYZ_-');
  assert.equal(extractYouTubeId('https://youtu.be/dQw4w9WgXcQ?si=track123'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(extractYouTubeId('https://example.com/article'), null);
});

test('canonicalizeUrl strips tracking parameters and YouTube playlist hijack params', () => {
  const yt = canonicalizeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123&index=4&si=xyz');
  assert.equal(yt, 'https://m.youtube.com/watch?v=dQw4w9WgXcQ');

  const podcast = canonicalizeUrl('https://cdn.example.com/ep1.mp3?utm_source=twitter&id=9#top');
  assert.equal(podcast, 'https://cdn.example.com/ep1.mp3?id=9');
});

test('normalizePlaybackUrl keeps music.youtube.com host for YT Music', () => {
  const ytm = normalizePlaybackUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM');
  assert.equal(ytm, 'https://music.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('classifyDirectMediaUrl distinguishes audio, video, and regular web pages', () => {
  assert.equal(classifyDirectMediaUrl('https://cdn.example.com/track.mp3?token=1'), 'audio');
  assert.equal(classifyDirectMediaUrl('https://cdn.example.com/episode.m4a'), 'audio');
  assert.equal(classifyDirectMediaUrl('https://cdn.example.com/clip.mp4'), 'video');
  assert.equal(classifyDirectMediaUrl('https://cdn.example.com/movie.webm'), 'video');
  assert.equal(classifyDirectMediaUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
});

test('isKnownMediaUrl recognizes streaming sites and direct media', () => {
  assert.equal(isKnownMediaUrl('https://vimeo.com/123456'), true);
  assert.equal(isKnownMediaUrl('https://soundcloud.com/artist/track'), true);
  assert.equal(isKnownMediaUrl('https://files.example.org/demo.mp3'), true);
  assert.equal(isKnownMediaUrl('https://news.ycombinator.com'), false);
});

test('cleanMediaTitle removes notification counts and site suffixes', () => {
  assert.equal(cleanMediaTitle('(3) Chill Beats - YouTube'), 'Chill Beats');
  assert.equal(cleanMediaTitle('', 'https://cdn.example.com/my_cool_podcast.mp3'), 'my cool podcast');
});

test('resolveThumbnail falls back to YouTube hqdefault thumbnail', () => {
  assert.equal(
    resolveThumbnail('', 'https://youtu.be/dQw4w9WgXcQ'),
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  );
});

test('formatDuration formats mm:ss and hh:mm:ss cleanly', () => {
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(-5), '');
});

test('parseHttpUrl validates and upgrades bare domains', () => {
  assert.equal(parseHttpUrl('youtu.be/dQw4w9WgXcQ'), 'https://youtu.be/dQw4w9WgXcQ');
  assert.equal(parseHttpUrl('javascript:alert(1)'), null);
  assert.equal(parseHttpUrl('not a url'), null);
});

test('createQueueItem normalizes direct audio item cleanly', () => {
  const item = createQueueItem({ url: 'https://cdn.example.com/episode-42.mp3' });
  assert.equal(item.mediaType, 'audio');
  assert.equal(item.directMediaUrl, 'https://cdn.example.com/episode-42.mp3');
  assert.equal(item.title, 'episode 42');
  assert.ok(item.id.startsWith('nq_'));
});
