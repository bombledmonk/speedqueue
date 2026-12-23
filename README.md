# SpeedQueue — Universal Play Next Queue & Speed Control

A lightweight, cross-site **Play Next media queue** and **one-tap 2×–4× speed controller** for mobile and desktop web browsers.

Queue videos, music, and podcasts from **any website** (YouTube, Vimeo, SoundCloud, Bandcamp, Twitch VODs, podcast pages, or direct `.mp3`/`.mp4`/`.m4a`/`.webm` links) into one unified queue, and Instagram and Facebook reels into another, with continuous YouTube-style **Up Next** autoplay, screen-off background playback, and fast playback controls.

> **Transparency / Origin Note:** SpeedQueue is an open-source project **vibe-coded with AI assistance** to solve a real everyday itch (getting a clean Brave Playlist–style queue + fast speed controls on mobile & desktop browsers). Everything is plain, unminified JavaScript you can read end-to-end, backed by automated unit and browser E2E tests — expect occasional quirks on fast-changing sites, and PRs/issues are very welcome!

---

## Browser Support

- **Firefox for Android** — Supported (MV3, `gecko_android` 142+)
- **Firefox Desktop** (Windows, macOS, Linux) — Supported (MV3, `gecko` 140+)
- **Chrome / Chromium** — Planned (the core queue engine, UI, and content scripts are written to be cleanly portable)

---

## Features

- **One-Tap Thumbnail `+` Buttons**
  - Adds a thumb-friendly `48×48px` `+` button to video thumbnails (YouTube mobile & desktop feeds, search results, related videos, Vimeo, etc.) that scrolls cleanly behind sticky video players.
  - **Tap `+`** to add to your queue (with a quick **⏭ Play Next** toast shortcut).
  - **Hold `+`** (~0.4s) to insert directly as **Play Next**.
- **YouTube-Style "Up Next in 5s" Autoplay — Playing *Your* Queue**
  - Automatically adopts your active tab and shows a clean 5-second **Up Next** countdown (`Play Now` / `Cancel`) before site autoplay can hijack playback.
  - Uses in-page SPA switching on YouTube (`yt-navigate` / `movie_player.loadVideoById`) so transitions keep live audio focus without full page reloads.
  - Built-in **Ad Guard** detects YouTube pre-roll/mid-roll ads so ads never trigger false skips.
- **One-Tap `2×` Toggle & Faster Speed (`2.25×` → `4×`)**
  - Built into the page on YouTube (a slim row between the video and its title), or a small floating button on other sites: tap **`2×`** to toggle `1× ↔ 2×` instantly, or tap **`+`** to step through **`2.25× → 2.5× → 3× → 3.5× → 4×`**.
  - Resists sites that try to clamp speed back down and carries your speed into the next queued video.
- **Two Queues That Never Mix: Videos and Reels**
  - **Videos** holds YouTube videos and Shorts, podcasts and other sites, in the order you added them. **Reels** holds Instagram and Facebook reels. A reel is never followed by a full-length video, or the other way round; when a queue is empty, the site carries on as usual.
  - Each queue keeps its own place and speed. Starting one pauses the other. Switch between them at the top of the queue page and popup, and tap **Play reels** to watch the ones you saved.
- **Shorts and Reels (YouTube Shorts, Instagram, Facebook)**
  - A small **`+`** on reels in the normal Instagram and Facebook feeds saves a reel for later while you keep scrolling.
  - One extra button on top of the Like / Comment / Share column opens speed, volume, and **+ Queue** for the clip on screen. It closes itself when you swipe.
  - Queued Shorts and reels play once, then their queue moves on. Swiping through a feed never starts the queue.
- **Volume Boost for One Quiet Video**
  - Tap **Boost** to raise the volume of the video you are watching, up to 400%, with a limiter so peaks do not distort. It applies to that video only: the next video and ads always play at normal volume.
  - On YouTube, a dot marks videos that were uploaded quieter than normal, and **Match normal** raises them by exactly the missing amount.
- **A Queue That Follows What You Are Watching**
  - The queue continues in the tab where your video just ended, also when that tab is in the background. If something else is still playing in another tab, a video ending on the side leaves the queue alone.
  - Feed previews, Shorts and reels you swipe through, and muted or looping clips never start the queue.
- **Screen-Off & Background Playback + Lock-Screen Controls**
  - Prevents sites from pausing audio/video when switching tabs, switching apps, or locking your phone screen.
  - Bridges `navigator.mediaSession` (`nexttrack` / `previoustrack`) so lock-screen, notification, and Bluetooth media buttons skip through your SpeedQueue playlist.
- **Built-In Direct Media Player, Multiple Playlists, Resume & Sleep Timer**
  - Direct `.mp3`, `.mp4`, `.m4a`, `.webm`, `.ogg`, `.wav` links play in SpeedQueue's clean built-in HTML5 player with ±15s skip, PiP, artwork, and lock-screen controls.
  - Create custom playlists, save resume positions on long tracks (>2 min), set a Sleep Timer (*End of track* or 15–60 min), and export/import JSON backups.
- **Zero Tracking & Hardened Privacy**
  - 100% local storage. No analytics, no telemetry, no developer-operated servers. Thumbnails and direct media load directly from the sites you queued (thumbnails use `referrerPolicy="no-referrer"`). See [PRIVACY.md](PRIVACY.md).
  - Closed Shadow DOM overlays with `isTrusted`-only controls, origin-scoped `postMessage`, per-site queue scoping, sender-gated background messages, and strict URL/import sanitization.

---

## Screenshots

| Mobile Popup | On-Page Controls | Full-Screen Player |
|---|---|---|
| ![SpeedQueue Popup](docs/screenshots/popup-mobile.png) | ![SpeedQueue On-Page Overlay](docs/screenshots/overlay-mobile.png) | ![SpeedQueue Player](docs/screenshots/player-desktop.png) |

---

## Project Structure

```text
extension/
├── manifest.json                 # MV3 manifest (no build step, plain JS/HTML/CSS)
├── icons/                        # 48, 96, 128px PNG icons
└── src/
    ├── shared/
    │   ├── media-utils.js        # URL canonicalization, YouTube ID, direct media helpers
    │   ├── queue-store.js        # Pure deterministic queue/playlist/settings state engine
    │   └── lane-switch.js        # The Videos / Reels switch shared by popup and queue page
    ├── background/
    │   └── background.js         # MV3 event page controller, Player Tab & multi-tab sync
    ├── content/
    │   ├── page-world.js         # MAIN world: volume boost, Background Play Fix, SPA switcher, MediaSession
    │   └── media-bridge.js       # Isolated world: on-page controls, `+` buttons, 5s Up Next, Ad Guard
    ├── popup/                    # Mobile-first & desktop extension popup UI
    └── player/                   # Built-in direct HTML5 media player & full-screen queue studio
scripts/
├── generate-icons.js             # Pure-Node PNG icon generator
├── capture-screenshots.js        # Generates store/README screenshots via Playwright
├── live-firefox.js               # Checks the controls on live YouTube, Instagram, Facebook in real Firefox
├── install-test-firefox.js       # Downloads the private Firefox used by the tests
├── build-xpi.js                  # Copies built ZIP to dist/speedqueue-firefox.xpi
└── serve-xpi.js                  # Optional LAN/Tailscale installer server for phone testing
tests/
├── media-utils.test.js           # URL & metadata unit tests
├── queue-store.test.js           # Queue/playlist/repeat/sleep state machine unit tests
├── queue-scenarios.test.js       # What plays next in every tricky situation
├── lanes.test.js                 # Videos and Reels stay apart; old queues are split on update
├── firefox/                      # Real Firefox: several tabs, real media, volume boost, on-page controls
├── background-security.test.js   # Message privilege separation, probing, import & player-tab lifecycle tests
└── e2e.test.js                   # Playwright mobile-viewport E2E browser test suite
```

### Security Model (Summary)

- **Privilege separation:** `background.js` accepts UI/admin messages only from extension pages (`moz-extension://`); content scripts get a narrow allowlist (`GET_TAB_CONTEXT`, `ADD_TO_QUEUE`, `PLAY_NEXT`, `NEXT_TRACK`, `PREV_TRACK`, `REPORT_PROGRESS`, `MEDIA_PLAYING`, `CAN_ADVANCE`, `SET_PLAYBACK_RATE`, `OPEN_FULL_PLAYER`). A tab can only take the queue over from another when that other tab is not playing.
- **Scoped tab sync:** queued-URL checkmarks are filtered to the current tab's site; Up Next/current metadata is only sent to the active player tab or pages that actually have media.
- **Overlay hardening:** all extension overlays use closed Shadow DOM, button handlers require `event.isTrusted`, and `postMessage` uses `location.origin`.
- **Scoped MAIN-world behavior:** `page-world.js` only enables the Background Play visibility override after the isolated content script confirms the page has real media (or is the active player tab); it is off on banking/SSO/non-media pages.
- **Input sanitization:** only `http(s)` URLs are stored; thumbnails must be `https://`; settings/imports are allowlisted, type-checked, and size-capped; legacy storage is migrated safely.

---

## Development, Testing & Building

No bundler or transpiler is required — everything in `extension/` is plain, readable JavaScript, HTML, and CSS.

```bash
npm install
npm test          # Fast unit + background-security tests (no browser needed)
npm run test:e2e  # Playwright mobile-viewport E2E suite (mocked m.youtube.com fixture)
npm run test:all  # All deterministic tests (unit + security + Playwright E2E)
npm run test:firefox:install  # Once: download a private Firefox for the tests
npm run test:firefox          # Real Firefox with the real extension: multi-tab, boost, controls
npm run test:live # Check the on-page controls on the live sites in real Firefox
npm run lint      # Validate manifest & code via web-ext lint
npm run build     # Build ZIP + XPI, ensure local installer server is running, print phone URLs
npm run serve     # Run the LAN/Tailscale installer server in the foreground (port 8787)
```

### Downloading builds on your phone (local network)

`npm run build` automatically packages `dist/speedqueue-firefox.xpi` and ensures the local installer server is running on port `8787`. It prints ready-to-open URLs for your phone:

- **Same Wi-Fi:** `http://<this-computer-LAN-IP>:8787/`
- **Tailscale (from anywhere):** `http://<tailscale-ip-or-magicdns>:8787/`

Routes:

- `/` — mobile-friendly install page (shows version, size, built time, and whether the build is Mozilla-signed or unsigned)
- `/speedqueue.xpi` — latest build with `application/x-xpinstall` (Firefox install prompt)
- `/download.xpi` — latest build as a file download
- `/health` — JSON status used by the build script

The server reads the newest SpeedQueue artifact from `dist/` on every request, so after a rebuild you only need to **refresh the install page** — no restart needed. If the server was stopped (e.g., after a reboot), the next build restarts it automatically. The detached server logs are suppressed when started by the build; run `npm run serve` manually to see server logs or stop/restart it.

> **Note:** Local builds are unsigned. Firefox Nightly/Beta/Developer/Iceraven can install them directly (or via the Debug menu → *Install extension from file*). Stable Firefox for Android needs a Mozilla-signed build — upload the `.zip` to AMO, or place a signed `.xpi` in `dist/` and the installer page will serve it automatically.

> **Testing note:** the real-Firefox tests also run on every push (GitHub Actions), with screenshots of live YouTube attached to each run. See [docs/TESTING.md](docs/TESTING.md) for the full layered testing strategy and real-device checklist.

For Firefox Add-ons (AMO) submission notes and ready-to-paste store copy, see [AMO_LISTING.md](AMO_LISTING.md).

---

## License

[MIT](LICENSE)
