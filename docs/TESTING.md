# Testing Strategy

SpeedQueue has a lot of browser- and site-specific behavior, so tests are layered. Each layer catches a different class of bug.

## 1. Fast unit + security tests (`npm test`)

- `tests/media-utils.test.js` / `tests/queue-store.test.js` — pure URL/media helpers and the deterministic queue/playlist/history/settings state machine.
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
- **pill DOM stability:** a tab sync arriving between `pointerdown` and `pointerup` must not replace the button or lose the Queue tap
- **stale-page guard:** mismatched pages never autoplay or display the tap-to-play overlay; overlay is removed when a tab stops being the player
- popup/player UI smoke tests

Use this layer for interaction regressions and UI/state edge cases. It is fast, offline, and repeatable.

## 3. Live YouTube integration (`npm run test:live`)

`scripts/live-test.js` loads **real `https://m.youtube.com`** in a mobile Chromium viewport (bypassing page CSP only for Playwright's script tag injection — real extensions use privileged injection) and wires:

- real `page-world.js` at document start
- real `media-bridge.js` after load
- real `background.js` running in Node with a `browser` bridge that forwards tab messages to/from the live page

It asserts:

- thumbnail `+` buttons inject on real YouTube cards and not inside the player
- real queue setup (`PLAY_NOW` adopt, queue next item)
- `NEXT_TRACK` performs a genuine YouTube SPA route switch (`anchor-click` strategy), with **URL, title, suggested videos, playback, and re-injected buttons all correct**
- Queue button opens the full queue player tab, reuses it on a second click, and survives a mid-tap state sync
- no stray overlays and no page errors from SpeedQueue scripts

Requires network access to `m.youtube.com` and Chrome/Edge. Override fixture videos with `LIVE_VIDEO_A` / `LIVE_VIDEO_B` if needed.

Why this layer matters: hand-written mock YouTube HTML cannot reproduce YouTube's real router, Trusted Types CSP, recommendation virtualization, or video lifecycle. The "suggested videos disappear while the main video plays" bug only showed up here — on live mobile YouTube `ytm-app` has no `.fire()` method, so the old event-based SPA code silently fell back to `movie_player.loadVideoById()` + `history.replaceState`, which swapped the stream without updating YouTube's page state.

## 4. Real Firefox Android smoke checklist (manual / device)

Some things cannot be fully automated on a headless Windows machine: Firefox for Android extension UI, Android audio focus, screen-off behavior, and real-device tab restoration. Run these on a phone after installing a build (AMO or `web-ext run --target=firefox-android`):

1. **Thumbnail `+` buttons:** visible on YouTube home/search/related; tap adds (✓ + toast); hold queues Play Next.
2. **Queue switch while screen on:** play a queued YouTube video, let it finish or tap `⏭`; verify the next video plays in the same tab and the **title/description/suggested videos refresh** (not blank or stuck on the previous video).
3. **Screen-off switch:** lock the screen near the end of a video; verify audio continues into the next queued item; unlock and check page state.
4. **Reopen browser after leaving YouTube:** verify no "SpeedQueue Ready" tap-to-play overlay appears on an unrelated page; only a genuinely bound, matching player tab should ever autoplay or overlay.
5. **Queue button:** tap the pill `Queue` button several times (also while the queue is syncing); verify the full queue page opens once and subsequent taps focus that existing queue tab.
6. **Speed & settings:** `2×` toggle, `+` up to `4×`, popup settings toggles (Background Play Fix, Up Next countdown, Thumbnail `+` buttons), sleep timer.
7. **Popup open full queue:** tapping "Open Full Queue" opens the queue page (or shows a toast if the browser refuses to open a tab).

If a device issue appears, capture: browser version, exact page/site, what was tapped, whether audio was playing with screen off, and console logs from remote debugging.

## Local-network phone download flow

- Run `npm run build` — it builds the ZIP/XPI and starts (or reuses) the local installer server on port `8787`, printing phone URLs for Wi-Fi and Tailscale.
- On the phone, open the printed URL (or `http://localhost:8787/` from the computer) and use **Install Directly in Firefox** / **Download .xpi File**.
- The landing page shows the current version, build time, file size, and signing status; it always serves the newest artifact in `dist/`, so refresh after rebuilding.
- Check `/health` on the computer to confirm what is being served:
  `http://127.0.0.1:8787/health` → `{ ok, version, artifact, size, mtimeMs, signed, pid }`.
- If the phone cannot reach the LAN URL, ensure Windows Firewall allows Node.js on private networks and that both devices are on the same Wi-Fi (or Tailscale is connected).
