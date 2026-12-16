# SpeedQueue Privacy Policy

**Last Updated:** December 2026

**Short version: SpeedQueue does not collect, store, transmit, or sell any user data to the developer, advertisers, or any analytics/tracking service.**

## What Data SpeedQueue Accesses
- **Local Storage Only:** Your queue items, custom playlists, playback history, resume timestamps, and preferences are stored strictly locally on your device using the browser's `storage.local` API. Nothing is synced or uploaded.
- **No Analytics, Telemetry, or Developer Servers:** SpeedQueue contains zero analytics scripts, zero telemetry, zero advertising SDKs, and sends no data to the developer or any third-party tracking/analytics servers.
- **Direct Media & Thumbnails:** To show your queued items, SpeedQueue's popup, player, and on-page "Up Next" card load thumbnail images directly from the original site you queued them from (for example, YouTube's `i.ytimg.com`), and direct `.mp3`/`.mp4`/etc. links play directly from their source host. Those requests go directly from your browser to those sites — just as if you visited them — and thumbnail requests use `referrerPolicy="no-referrer"`. SpeedQueue does not proxy, log, or send those URLs anywhere else.
- **Site Access (`http://*/*`, `https://*/*`):** Requested solely so the extension can detect `<video>` / `<audio>` elements on pages you visit, show quick-add `+` thumbnail buttons, apply your chosen playback speed, prevent media pages from pausing playback in the background when Background Play Fix is enabled, and automatically advance to the next item in your queue.
- **Permissions Explained:**
  - `storage` — save your queue, playlists, history, and settings locally on your device.
  - `tabs` — identify the active player tab, adopt or navigate that tab when playing queued items, and sync queue state across open tabs.
  - `alarms` — run the optional Sleep Timer.
  - Host permissions (`http://*/*`, `https://*/*`) — required for the page features listed above on the media sites you choose to use.
- **Manual Backups:** If you use the Export JSON feature, a local file is generated on your device and never uploaded anywhere. Imported backups are validated and sanitized locally before use.

## Contact & Source Code
SpeedQueue is open source. You can inspect every line of code or file an issue at:
https://github.com/bombledmonk/speedqueue
