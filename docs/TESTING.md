# Testing Strategy

SpeedQueue has a lot of browser- and site-specific behavior, so tests are layered. Each layer catches a different class of bug.

## 1. Fast unit + security tests (`npm test`)

- `tests/media-utils.test.js` / `tests/queue-store.test.js` — pure URL/media helpers and the deterministic queue/playlist/history/settings state machine.
- `tests/lanes.test.js` — the Videos and Reels queues: which link goes where, own place and speed, mixed playlists, splitting a queue saved by an older version.
- `tests/background-security.test.js` — runs the **actual** `background.js` in Node with a mocked `browser` API. Covers:
  - sender privilege separation (content scripts vs extension pages)
  - per-site queue scoping (no cross-site probing)
  - player-tab lifecycle: startup resets stale bindings, reused/unrelated tabs cannot become player tabs or receive autoplay, stale bindings are never navigated
  - import/settings/progress sanitization
  - `OPEN_FULL_PLAYER` focus-or-create behavior

Use this layer when changing state logic or message routing. It is fast and deterministic.

## 2. Deterministic Playwright E2E (`npm run test:e2e`)

`tests/e2e.test.js` runs real extension scripts in a 390×844 mobile Chromium context against a controlled `m.youtube.com` page fixture and mocked extension pages. It verifies:

- sticky player stacking, 48×48 `+` buttons, DOM recycling
- closed Shadow DOM + trusted-input-only controls (synthetic clicks ignored)
- one-tap `2×` → `4×` speed + anti-clamping
- Up Next countdown, ad guard, double-skip lock, no `pause()` before transition
- screen-off (`Document.hidden`) Background Play Fix + direct `loadVideoById`
- **button stability:** a tab sync arriving between `pointerdown` and `pointerup` must not replace the button or lose the Queue tap
- **stale-page guard:** mismatched pages never autoplay or display the tap-to-play overlay; overlay is removed when a tab stops being the player
- popup/player UI smoke tests

Use this layer for interaction regressions and UI/state edge cases. It is fast, offline, and repeatable.

## 3. Real Firefox (`npm run test:firefox`)

`tests/firefox/` installs the real extension in a real Firefox (driven over WebDriver BiDi, no extra dependencies) and plays real audio on a stand-in YouTube served at the real URLs. Run `npm run test:firefox:install` once first. These also run on every push in GitHub Actions.

- `queue.test.js`: landing on a video, wandering off mid-queue, playing in a background tab while browsing in another, videos on the side, paused and closed player tabs, feed previews, Shorts, reels, muted clips, ads, unavailable videos, reloads, repeat, sleep timer, podcast files. Also that Videos and Reels never play into each other, and the queue page's switch and **Play reels** button.
- `controls.test.js`: where the on-page controls sit, and the volume boost measured on the actual audio output: right loudness, right pitch at 2×, never carried into the next video or an ad. Shorts and reels: the button above Like, queueing the reel on screen although Instagram's address bar still shows the first one, boost on Instagram's files. The "+" in the normal Instagram and Facebook feeds is tested on stand-in feeds built from published descriptions of the real pages, because those feeds need an account. Also runs with autoplay blocked, as in stock Firefox for Android.

## 3b. Live sites (`npm run test:live`)

`scripts/live-firefox.js` opens YouTube, Shorts, Instagram reels and a Facebook reel (desktop only, signed out) in real Firefox, checks that the controls find their place, and saves screenshots to `test-output/`. The sites change their layout now and then; this is how to notice.

## 4. Real Firefox Android smoke checklist (manual / device)

Some things cannot be fully automated on a headless Windows machine: Firefox for Android extension UI, Android audio focus, screen-off behavior, and real-device tab restoration. Run these on a phone after installing a build (AMO or `web-ext run --target=firefox-android`):

1. **Thumbnail `+` buttons:** visible on YouTube home/search/related; tap adds (✓ + toast); hold queues Play Next.
2. **Queue switch while screen on:** play a queued YouTube video, let it finish or tap `⏭`; verify the next video plays in the same tab and the **title/description/suggested videos refresh** (not blank or stuck on the previous video).
3. **Screen-off switch:** lock the screen near the end of a video; verify audio continues into the next queued item; unlock and check page state.
4. **Reopen browser after leaving YouTube:** verify no "SpeedQueue Ready" tap-to-play overlay appears on an unrelated page; only a genuinely bound, matching player tab should ever autoplay or overlay.
5. **Queue button:** tap the queue button in YouTube's top bar several times (also while the queue is syncing); verify the full queue page opens once and subsequent taps focus that existing queue tab.
6. **Speed & settings:** `2×` toggle, `+` up to `4×`, popup settings toggles (Background Play Fix, Up Next countdown, Thumbnail `+` buttons), sleep timer.
7. **Popup open full queue:** tapping "Open Full Queue" opens the queue page (or shows a toast if the browser refuses to open a tab).

8. **Shorts and reels:** in YouTube Shorts and, signed in, Instagram and Facebook reels: the button sits above Like, + Queue adds the clip on screen, and swiping on resets the volume.
   - **Feeds (signed in, not covered by any automatic test):** scroll the normal Instagram and Facebook feeds. Reels show a small "+" in the top right; a tap adds the right one to Reels without opening it, and the feed keeps scrolling smoothly.
   - **Two queues:** queue a reel and a YouTube video, let the reel end: the video must not start. **Play reels** on the queue page plays the reels one after the other.
9. **Volume boost:** boost a quiet video, lock the screen (sound must keep going), let the next video start (normal volume).
10. **Two tabs:** play the queue in one tab, browse in another; the notification must keep controlling the queue tab, and next/previous there must move the queue.

If a device issue appears, capture: browser version, exact page/site, what was tapped, whether audio was playing with screen off, and console logs from remote debugging.

## Local-network phone download flow

- Run `npm run build` — it builds the ZIP/XPI and starts (or reuses) the local installer server on port `8787`, printing phone URLs for Wi-Fi and Tailscale.
- On the phone, open the printed URL (or `http://localhost:8787/` from the computer) and use **Install Directly in Firefox** / **Download .xpi File**.
- The landing page shows the current version, build time, file size, and signing status; it always serves the newest artifact in `dist/`, so refresh after rebuilding.
- Check `/health` on the computer to confirm what is being served:
  `http://127.0.0.1:8787/health` → `{ ok, version, artifact, size, mtimeMs, signed, pid }`.
- If the phone cannot reach the LAN URL, ensure Windows Firewall allows Node.js on private networks and that both devices are on the same Wi-Fi (or Tailscale is connected).
