# Choreo Viewer

A static, browser-only choreography video viewer built with Next.js, React, and TypeScript. The production export is served from `/choreo-viewer/` so it can be deployed independently under a larger site.

## Run locally

```sh
bun install
bun run dev
```

Open `http://localhost:3000/choreo-viewer/`.

## Checks

```sh
bun lint
bun test
bunx tsc --noEmit
bun run build
bun run sim
bun run build:wasm --check
```

`bun lint` uses Bun's built-in linter configured by `bunfig.toml` and the local comment/complexity rules in `lint/plugin.js`. See `lint/README.md` for the rule list and thresholds. `bun test` runs seeded property/invariant simulations for pure logic under `src/lib/*.test.ts`; example-pinning unit tests are avoided, and it needs only Bun (the committed WASM source hash is checked without invoking Rust). `bun run build:wasm --check` rebuilds `scripts/envelope-kernel.rs` with `rustc` and `wasm32-unknown-unknown` and verifies the committed `src/lib/tempo-envelope-wasm-binary.ts` is byte-identical; run it when the kernel changes, and regenerate with `bun run build:wasm`. `bun run sim` runs the deterministic browser simulation suite against the static export (see `sim/README.md`). `bun scripts/bench-beat-detection.ts --gate` benchmarks pure tempo analysis and headless-Chrome `analyzeTempo` against the pinned `eb262da` baseline's tempo code, measuring the baseline on first run (about a minute including media encoding; cached under `sim/.out/beat-bench`, about 5s after) and exiting non-zero when accuracy, detection, worker decode, or baseline-relative speed thresholds fail.

## Build and deploy

```sh
bun run build
```

Next.js's static export (`output: "export"`) writes the site to `out/`. The `basePath` in `next.config.ts` is `/choreo-viewer`, so the exported HTML references assets under `/choreo-viewer/` while the files themselves sit at the root of `out/`. `vercel.json` sets `framework: null` (the "Other" preset), `buildCommand: "bun run build"`, and `outputDirectory: "out"`, so Vercel treats the export as a plain static site instead of running the Next.js builder, which would intercept `/_next` paths and ignore the rewrites. The rewrites map `/choreo-viewer`, `/choreo-viewer/`, and `/choreo-viewer/*` to the exported files at `/`, so `https://choreo-viewer.vercel.app/choreo-viewer/` serves the app, including its `_next` assets, exactly like `http://localhost:3000/choreo-viewer/`.

## Local media and settings

Video files are read through the browser's file picker and played from a temporary object URL. There is no upload or server-side media processing. Practice settings are saved in `localStorage` under a key derived from the file's name, size, modification time, and SHA-256 digest of small samples from the beginning and end of the file. The full video is never read into memory for the fingerprint. The Songs menu stores file handles in IndexedDB on browsers that support persistent file access; it stores the song list, not video bytes. On iOS Safari, choose a listed video again after a page reload. Private browsing or cleared site data may remove saved settings and library entries.

Tempo detection decodes the selected video's audio in the browser and analyzes an onset envelope into tempo segments (BPM changes over time) and a beat grid; playback always uses the visible video's native audio and video stream. Decoding demuxes MP4/AAC and uses WebCodecs workers when available, falls back to `OfflineAudioContext`, and otherwise analyzes the playing audio element live. The detected segments, beat times, and bar times are stored with that video's local settings. If no pulse is found, enter the BPM manually. Pinch zoom is left to the browser's native page behavior.

## Song identification and lyrics

Open a video, then use the Lyrics panel to identify its song. The app derives a search query from the video filename, stripping choreography, audio, and video noise words, and searches LRCLIB from the browser. Edit the query or choose a different match if the filename is unclear. The chosen match and lyrics are saved in `localStorage` for that video. Timed lyrics follow the beat offset, highlight the current line as the video plays, and seek to the offset line time when clicked. Section names come from LRC markers or are inferred from repeated lines when markers are absent, with time-gap splitting as a fallback. Plain lyrics are shown when timed lyrics are unavailable. The panel contacts `lrclib.net` only when you press Identify.

## iPad home screen

The app ships a web app manifest, touch icon, and standalone display metadata under `/choreo-viewer/`. In Safari on iPad, open the deployed app and use Share → Add to Home Screen to launch it full screen without browser chrome. Video files remain on the device and are never uploaded. Regenerate the icons and favicon with `bun scripts/generate-icons.mjs`.

## Stack

- Next.js App Router with static export
- React and strict TypeScript
- Bun package management and built-in linter
- Deterministic browser simulation (`bun run sim`) and seeded property/invariant tests (`bun test`) instead of example-pinning unit tests
- No backend, API routes, analytics, or media uploads; song search and lyrics are fetched directly from LRCLIB in the browser
