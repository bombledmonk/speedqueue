# Mozilla Add-ons (AMO) Public Submission Kit — SpeedQueue

Everything you need to submit **SpeedQueue** publicly at https://addons.mozilla.org/en-US/developers/addon/submit/distribution (**"On this site"**).

---

## 1. Upload Package
Run `npm run build` and upload:
- `dist/speedqueue_play_next_queue_speed_control-1.3.3.zip`

**Source code question ("Do you need to submit source code?"):** Select **No** — all files inside `extension/` are plain, unminified JavaScript, HTML, and CSS with no bundler or code generator.

**Compatible Applications:**
- Firefox (Desktop) — auto-detected (`140.0+`)
- Firefox for Android — auto-detected (`142.0+`)

---

## 2. Listing Metadata (Copy & Paste)

- **Name:** `SpeedQueue`
- **Add-on URL slug:** `speedqueue`
- **Summary (max 250 chars):**
  > Queue videos, audio, and podcasts from any site into one Play Next queue, and reels into another, with YouTube-style Up Next autoplay, one-tap 2×–4× speed controls, and background playback.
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
> - **Mix any sites into one queue:** Combine YouTube, Vimeo, SoundCloud, Bandcamp, Twitch VODs, podcast pages, and direct `.mp3`/`.mp4`/`.webm` links in a single queue.
> - **Reels get their own queue:** Instagram and Facebook reels never lead into a full-length video. Save them with the small `+` in your feed and watch them later with **Play reels**.
> - **YouTube-style "Up Next in 5s" autoplay:** Automatically plays the next item from *your* queue in the same tab (with an Ad Guard so YouTube ads don't trigger false skips).
> - **One-tap `2×` speed & faster (`2.25×`–`4×`):** Tap `2×` under the video to toggle `1× ↔ 2×` instantly, or tap `+` to step up to `4×` — remembered across queued videos.
> - **Shorts and reels:** One button above Like in YouTube Shorts, Instagram and Facebook reels opens speed, volume and + Queue for the clip on screen.
> - **Volume boost for one quiet video:** Raise the video you are watching up to 400%. The next video and ads always play at normal volume.
> - **Background & screen-off playback:** Keeps audio/video playing when switching tabs, switching apps, or locking your phone, and connects lock-screen / Bluetooth Next & Previous controls to your queue.
> - **Built-in direct media player, custom playlists, sleep timer & JSON backup:** Everything stored 100% locally with zero tracking.
>
> **A note on how this was made:**
> SpeedQueue is an open-source project **vibe-coded with AI assistance** to solve a real everyday media-queueing itch (with a Chrome/Chromium version planned down the road too). All code is plain, unminified JavaScript available on GitHub — feedback, bug reports, and pull requests are welcome!

---

### Release notes for 1.3.3

> - The floating button no longer appears on Google and other search results, or on pages that only have silent previews, looping background clips or very short clips. It shows up when there is something to watch or listen to, for example once you turn the sound on.
> - Preview clips in search results play at their own speed again.

### Release notes for 1.3.1 (since 1.0.2)

> **Videos and Reels are now two queues**
> - Instagram and Facebook reels have their own queue, so a reel never leads into a full-length video. YouTube Shorts stay with your videos. Each queue keeps its own place and speed. Reels you already saved move over by themselves.
> - New: a small "+" on reels in the Instagram and Facebook feeds, and a Play reels button. These sites change often: if the "+" is missing, open the reel and use + Queue, and please report it on GitHub.
>
> **New controls**
> - On YouTube, speed, volume boost and + Queue now sit in a slim row under the video instead of a floating pill. Shorts and reels get one button above Like.
> - Volume boost for one quiet video, up to 400%. The next video and ads play at normal volume.
>
> **Better queue**
> - The queue follows the tab you are watching in, and videos on the side leave it alone.
> - Queue page and popup redesigned for phones.

---

## 4. Privacy Policy (Copy & Paste)

> SpeedQueue does not collect, store, transmit, or sell any user data to the developer or any analytics/tracking service. All queues, playlists, history, and preferences are stored strictly locally on your device via `browser.storage.local`. There are zero analytics, zero telemetry, and no developer-operated servers. Thumbnail images and direct media streams for items you queue are loaded directly by your browser from the original sites you queued them from (for example, YouTube's `i.ytimg.com`); thumbnails use `referrerPolicy="no-referrer"`. Full privacy policy and source code: https://github.com/bombledmonk/speedqueue/blob/main/PRIVACY.md

---

## 5. Notes for Reviewers (Optional but Recommended)

> - **Build:** All source files are plain, unminified ES modules and standard scripts with no build step, bundler, minifier, or generated code.
> - **Permissions justification:**
>   - `storage` — persist the queue, playlists, history, and settings locally on-device.
>   - `tabs` — locate/adopt/navigate the user's active player tab and sync queue state to open tabs (using `tabs.query`/`tabs.sendMessage`/`tabs.create`/`tabs.update`).
>   - `alarms` — schedule the optional Sleep Timer.
>   - Host permissions (`http://*/*`, `https://*/*`) — detect `<video>`/`<audio>` elements, inject the opt-outable thumbnail `+` buttons, on-page controls, and Up Next overlay, apply the user's chosen playback speed, enable Background Play Fix on media pages, and perform same-origin YouTube SPA transitions.
>   - No `scripting` permission and no `web_accessible_resources` are requested.
> - **DOM safety:** All UI updates use `document.createElement` / `textContent` only (no dynamic `innerHTML`, `eval`, `new Function`, or remote code). Extension overlays use **closed Shadow DOM** and all button handlers require `event.isTrusted`, so page scripts cannot synthesize clicks. `window.postMessage` bridges use `location.origin` (never `*`).
> - **`src/content/page-world.js` (`world: "MAIN"`, `document_start`):** Runs at `document_start` so it can install passive wrappers before page scripts run, but **Background Play Fix is off by default** and only activates after a `CONFIG` message from our isolated content script when the page actually contains a `<video>`/`<audio>` element or is the active player tab, and only while the user's Background Play Fix setting is enabled. On media pages it prevents visibility/freeze events from pausing playback. It also (1) overrides `navigator.mediaSession` `nexttrack`/`previoustrack` **only when the tab is the active player tab** (to route lock-screen/Bluetooth controls to the user's queue), (2) on the user's request, routes the current video through a Web Audio gain and limiter (volume boost; on Instagram and Facebook reels the same video file is first re-requested from the site's own server with CORS, which Web Audio needs), and (3) performs same-origin YouTube SPA navigation (`yt-navigate` / `movie_player.loadVideoById`) so mobile audio playback survives track transitions. It does not read or transmit page content, credentials, or form data.
> - **Silent audio keep-alive:** During a queued-video transition on media sites, a near-silent `AudioContext` oscillator (gain `0.00001`, max 12 seconds, stopped on `play`) is used briefly to keep Android's audio focus/wake-lock alive between tracks when the screen is off.
> - **Message routing / privilege separation:** `background.js` only accepts privileged UI/admin messages (`GET_STATE`, `UPDATE_SETTINGS`, `IMPORT_STATE`, `CLEAR_QUEUE`, playlist CRUD, player controls, etc.) from extension pages (`moz-extension://` origin). Content scripts have a narrow allowlist (`GET_TAB_CONTEXT`, `ADD_TO_QUEUE`, `PLAY_NEXT`, `NEXT_TRACK`, `PREV_TRACK`, `REPORT_PROGRESS`, `MEDIA_PLAYING`, `CAN_ADVANCE`, `SET_PLAYBACK_RATE`, `OPEN_FULL_PLAYER`). Queued-URL checkmarks and Up Next metadata are scoped to the tab's own site/origin; a content script cannot take the queue from a tab that is playing.
> - **Data validation:** Imported backups and stored state are sanitized: only `http(s)` URLs are accepted, thumbnails must be `https://` and render with `referrerPolicy="no-referrer"` + `loading="lazy"`, settings are allowlisted/type-checked, playlist/item/history counts and string lengths are capped, and disabled-domain entries are validated.
> - **Storage migration:** A legacy key `nextqueue_state_v1` (from the pre-release working name) is read once as a fallback when `speedqueue_state_v1` is absent; no data leaves the device.
> - Full source and automated tests (unit, background security, and Playwright mobile E2E) are public at https://github.com/bombledmonk/speedqueue.

---

## 6. Screenshots to Upload
Ready-to-upload PNG screenshots are in `docs/screenshots/`:
1. `docs/screenshots/overlay-mobile.png` — Thumbnail `+` buttons, 5s Up Next countdown, and on-page speed and volume controls
2. `docs/screenshots/popup-mobile.png` — Mobile-first Queue & Mini-Player popup
3. `docs/screenshots/player-desktop.png` — Full-screen responsive Queue & Direct Media Player
