# Mozilla Add-ons (AMO) Public Submission Kit — SpeedQueue

Everything you need to submit **SpeedQueue** publicly at https://addons.mozilla.org/en-US/developers/addon/submit/distribution (**"On this site"**).

---

## 1. Upload Package
Run `npm run build` and upload:
- `dist/speedqueue_play_next_queue_speed_control-1.0.0.zip`

**Source code question ("Do you need to submit source code?"):** Select **No** — all files inside `extension/` are plain, unminified JavaScript, HTML, and CSS with no bundler or code generator.

**Compatible Applications:**
- Firefox (Desktop) — auto-detected (`140.0+`)
- Firefox for Android — auto-detected (`142.0+`)

---

## 2. Listing Metadata (Copy & Paste)

- **Name:** `SpeedQueue`
- **Add-on URL slug:** `speedqueue`
- **Summary (max 250 chars):**
  > Queue videos, audio, and podcasts from any site into one Play Next playlist with YouTube-style Up Next autoplay, one-tap 2×–4× speed controls, and background playback.
- **Categories:**
  - *Photos, Music & Videos*
  - *Tabs* (or *Other*)
- **Tags:** `playlist`, `queue`, `video`, `audio`, `youtube`, `speed`, `background`, `podcast`, `mobile`
- **Homepage:** `https://github.com/bombledmonk/speedqueue`
- **Support Site:** `https://github.com/bombledmonk/speedqueue/issues`
- **License:** `MIT License`

---

## 3. Public Description (Copy & Paste)

> **SpeedQueue** adds a universal **"Play Next" media queue** and **one-tap 2×–4× playback speed controls** across the web — designed to work smoothly on both mobile and desktop browsers.
>
> **What it does:**
> - **One-tap `+` on video thumbnails:** Tap `+` on video cards (YouTube feeds, search, related videos, Vimeo, etc.) to add them to your queue without opening them first. Hold `+` to insert as **Play Next**.
> - **Mix any sites into one queue:** Combine YouTube, Vimeo, SoundCloud, Bandcamp, Twitch VODs, podcast pages, and direct `.mp3`/`.mp4`/`.webm` links in a single playlist.
> - **YouTube-style "Up Next in 5s" autoplay:** Automatically plays the next item from *your* queue in the same tab (with an Ad Guard so YouTube ads don't trigger false skips).
> - **One-tap `2×` speed & faster (`2.25×`–`4×`):** Tap `2×` in the floating pill to toggle `1× ↔ 2×` instantly, or tap `+` to step up to `4×` — remembered across queued videos.
> - **Background & screen-off playback:** Keeps audio/video playing when switching tabs, switching apps, or locking your phone, and connects lock-screen / Bluetooth Next & Previous controls to your queue.
> - **Built-in direct media player, custom playlists, sleep timer & JSON backup:** Everything stored 100% locally with zero tracking.
>
> **A note on how this was made:**
> SpeedQueue is an open-source project **vibe-coded with AI assistance** to solve a real everyday media-queueing itch (with a Chrome/Chromium version planned down the road too). All code is plain, unminified JavaScript available on GitHub — feedback, bug reports, and pull requests are welcome!

---

## 4. Privacy Policy (Copy & Paste)

> SpeedQueue does not collect, store, transmit, or sell any user data. All queues, playlists, history, and preferences are stored strictly locally on your device via `browser.storage.local`. There are zero analytics, zero telemetry, and zero external servers. Full privacy policy and source code: https://github.com/bombledmonk/speedqueue/blob/main/PRIVACY.md

---

## 5. Notes for Reviewers (Optional but Recommended)

> - All source files are plain, unminified ES modules and standard scripts with no build step or bundler.
> - All UI DOM updates use `document.createElement` / `textContent` (no dynamic `innerHTML` interpolation).
> - `src/content/page-world.js` runs in `world: "MAIN"` strictly to: (1) prevent media sites from pausing playback on visibility changes when Background Play Fix is enabled, (2) wire `navigator.mediaSession` `nexttrack`/`previoustrack` to the user's queue when the tab is the active player tab, and (3) perform same-origin YouTube SPA navigation (`yt-navigate` / `movie_player.loadVideoById`) so transitions keep active audio playback alive on mobile.
> - Full source and automated tests (unit + Playwright E2E) are public at https://github.com/bombledmonk/speedqueue.

---

## 6. Screenshots to Upload
Ready-to-upload PNG screenshots are in `docs/screenshots/`:
1. `docs/screenshots/overlay-mobile.png` — Thumbnail `+` buttons, 5s Up Next countdown, and one-tap `2×`/`+` floating speed pill
2. `docs/screenshots/popup-mobile.png` — Mobile-first Queue & Mini-Player popup
3. `docs/screenshots/player-desktop.png` — Full-screen responsive Queue & Direct Media Player
