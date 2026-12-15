# SpeedQueue — Universal Play Next Queue & Speed Control

A lightweight, cross-site **Play Next media queue** and **one-tap 2×–4× speed controller** for mobile and desktop web browsers.

Queue videos, music, and podcasts from **any website** (YouTube, Vimeo, SoundCloud, Bandcamp, Twitch VODs, podcast pages, or direct `.mp3`/`.mp4`/`.m4a`/`.webm` links) into one unified playlist with continuous YouTube-style **Up Next** autoplay, screen-off background playback, and fast playback controls.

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
  - Compact floating Shadow DOM pill on video/audio pages: tap **`2×`** to toggle `1× ↔ 2×` instantly, or tap **`+`** to step through **`2.25× → 2.5× → 3× → 3.5× → 4×`**.
  - Resists sites that try to clamp speed back down and carries your speed into the next queued video.
- **Screen-Off & Background Playback + Lock-Screen Controls**
  - Prevents sites from pausing audio/video when switching tabs, switching apps, or locking your phone screen.
  - Bridges `navigator.mediaSession` (`nexttrack` / `previoustrack`) so lock-screen, notification, and Bluetooth media buttons skip through your SpeedQueue playlist.
- **Built-In Direct Media Player, Multiple Playlists, Resume & Sleep Timer**
  - Direct `.mp3`, `.mp4`, `.m4a`, `.webm`, `.ogg`, `.wav` links play in SpeedQueue's clean built-in HTML5 player with ±15s skip, PiP, artwork, and lock-screen controls.
  - Create custom playlists, save resume positions on long tracks (>2 min), set a Sleep Timer (*End of track* or 15–60 min), and export/import JSON backups.
- **Zero Tracking**
  - 100% local storage. No analytics, no telemetry, no external servers. See [PRIVACY.md](PRIVACY.md).

---

## Screenshots

| Mobile Popup | Floating Pill & Up Next | Full-Screen Player |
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
    │   └── queue-store.js        # Pure deterministic queue/playlist/settings state engine
    ├── background/
    │   └── background.js         # MV3 event page controller, Player Tab & multi-tab sync
    ├── content/
    │   ├── page-world.js         # MAIN world: Background Play Fix, SPA switcher, MediaSession
    │   └── media-bridge.js       # Isolated world: `+` buttons, 5s Up Next, 2×–4× pill, Ad Guard
    ├── popup/                    # Mobile-first & desktop extension popup UI
    └── player/                   # Built-in direct HTML5 media player & full-screen queue studio
scripts/
├── generate-icons.js             # Pure-Node PNG icon generator
├── capture-screenshots.js        # Generates store/README screenshots via Playwright
├── build-xpi.js                  # Copies built ZIP to dist/speedqueue-firefox.xpi
└── serve-xpi.js                  # Optional LAN/Tailscale installer server for phone testing
tests/
├── media-utils.test.js           # URL & metadata unit tests
├── queue-store.test.js           # Queue/playlist/repeat/sleep state machine unit tests
└── e2e.test.js                   # Playwright mobile-viewport E2E browser test suite
```

---

## Development, Testing & Building

No bundler or transpiler is required — everything in `extension/` is plain, readable JavaScript, HTML, and CSS.

```bash
npm install
npm test          # Fast unit tests (queue engine + URL/media utils)
npm run test:e2e  # Playwright mobile-viewport browser E2E suite
npm run test:all  # Unit + E2E tests
npm run lint      # Validate manifest & code via web-ext lint
npm run build     # Package distributable ZIP in dist/
```

For Firefox Add-ons (AMO) submission notes and ready-to-paste store copy, see [AMO_LISTING.md](AMO_LISTING.md).

---

## License

[MIT](LICENSE)
