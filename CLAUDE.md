# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A local emulator of the Flipper **BUSY Bar** (a 72×16 LED display device). The guiding principle: **the real firmware's HTTP API is the source of truth.** An app written against this emulator must run unchanged against real hardware by only swapping the host. When adding or changing an `/api/*` route, match the firmware's paths, verbs, response shapes, and error codes (`busybar-firmware/web_server`), don't invent conveniences unless clearly marked as emulator-only (e.g. `/api/_animations`, `type:"animation"`).

## Commands

```bash
# Build the web UI (required before first server run, server serves web/dist)
cd web && npm install && npm run build && cd ..

# Run the emulator (mock API + display) → http://127.0.0.1:8080
npm start               # node --experimental-vm-modules server.js; the flag lets installed apps run

# Web UI hot-reload dev: run BOTH, then browse to :5173
node server.js                    # backend on :8080
npm --prefix web run dev          # Vite on :5173, proxies /api,/events,/animations,/assets,/public → :8080
```

- Drive the device by opening http://127.0.0.1:8080 (the WYSIWYG draw tool) or by pointing any BUSY Bar app at the host over the HTTP API. Apps are not bundled here; they live in the community gallery / busybar-manager and target the emulator exactly as they would real hardware (just swap the host).

- Env: `PORT` (default 8080), `HOST` (default `127.0.0.1`; set `0.0.0.0` to take requests from the network), `BUSY_API_TOKEN` (when set, enforces `X-API-Token` for **non-localhost** callers only; localhost is always allowed).
- Installed JavaScript apps: `busy-cli app install --addr 127.0.0.1:8080`, then `busy-cli app run <id> --addr 127.0.0.1:8080`. Without `--experimental-vm-modules`, `/api/apps/launch` answers 503.
- `BUSY_DATA_DIR` (default `.data`) holds `state.json`, installed apps, their settings and their `localStorage`.
- Tests: `npm test` (`node:test`, in `test/`). The screen test compares `/api/screen` with frames saved from a real bar in `test/fixtures/`. No linter is configured.

## Architecture

A Node server and a Vue renderer, driven by external client apps over the device's HTTP API and a one-way SSE stream:

```
client apps ──POST /api/display/draw──▶  server.js  ──SSE /events──▶  browser (Vue) renders LEDs
(external)                               (mock API + in-memory state)
```

- **`server.js`**: a single-file, **zero-dependency** Node HTTP server (stdlib only, keep it that way). Holds *all* device state in memory (`state` object: current frame, brightness, busy timer, storage, assets, log). Every mutating call updates state and `broadcast()`s a snapshot to all connected browsers over SSE. Also serves the built Vue app (`web/dist`) and static assets (`public/`). On boot it scans `public/animations/*/` into the `ANIMATIONS` manifest (detects frame naming, padding, fps/sections from optional `meta.json`). Priority/conflict: the current owner may redraw at equal priority; a different app needs strictly higher priority to take the screen (else `409`).

- **`web/`**: Vite + Vue 3 frontend. The LED display is drawn on a `<canvas>` by `web/src/lib/renderer.js`, which reads live state from `web/src/composables/useDevice.js` (subscribes to `/events`, exposes the reactive `device` object + `api`/`apiJson` helpers). **Text is rendered from a baked 1-bpp glyph atlas (`public/fonts/font-atlas.json`), not from TTFs**: this is what makes on-screen text pixel-identical to the hardware. `web/src/lib/atlas.js` (rasterize/spaceWidth) is shared by both the renderer and the Konva-based draw-tool editor so the two always agree. The loaded TTF `FontFace`s exist *only* for the draw-tool editor UI. Front display applies gamma 0.35; the back OLED is grayscale.

- **`web/src/lib/frame.js`**: the element → 72×16 pixel buffer code, shared by the browser renderer and `server.js` (loaded with `require(esm)`), so `/api/screen` and the LED preview draw the same pixels. Images and animations need browser decoders, so the renderer passes them in as hooks and `/api/screen` leaves them blank.

- **Apps (`app_store.js`, `app_runner.js`)**: the firmware's `/api/apps/*` routes (shapes and codes from the bar's own `/openapi.yaml`). The store unpacks `busy-cli build` packages under `BUSY_DATA_DIR/apps/<id>/`. The runner runs one app at a time in a `vm` context with the bar's globals (`console`, `fetch`, timers, `localStorage`, `listen`). Where the bar's runtime differs from Node, the context follows the bar: `matchBarRuntime` and the stubs beside it list each difference that a probe app found by running on both. Its `http://localhost` calls come back to this server with `x-busybar-fetch: js`, as on the bar, and get the bar's 403 on the routes an app may not call. It counts timers, open fetches and the input listener, and at zero the app has exited, as on the bar. `/api/input` delivers keys to it as `listen("input")` events. A `vm` context is not a sandbox, which is why the server binds to `127.0.0.1` by default.

- **Font pipeline (`tools/`)**: `public/fonts/font-atlas.json` is generated: `lv_font_conv` dumps each firmware TTF to 1-bpp bitmaps, then `python3 tools/build_font_atlas.py` bakes them into the atlas. Rebuild it when device fonts change; see `tools/README.md` for exact `lv_font_conv` parameters (sizes, ranges).

## Conventions

- **Font names** are the device's set: `tiny small normal condensed bold large extra_large global` (see `ATLAS_KEY` in `web/src/lib/atlas.js`). Colors are `#RRGGBBAA` strings.
- The draw payload accepts both `application_name` and `app_id` (community scripts use the latter), preserve that when touching the draw route.
- Bundled fonts/animations/icons/artwork are © Flipper Devices under CC-BY 4.0 / SIL OFL 1.1 (code is MIT). Keep `docs/ATTRIBUTION.md` accurate when adding or removing bundled assets.
