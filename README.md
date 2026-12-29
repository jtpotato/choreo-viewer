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
```

`bun lint` uses Bun's built-in linter configured by `bunfig.toml` and the local comment/complexity rules in `lint/plugin.js`. See `lint/README.md` for the rule list and thresholds.

## Build and deploy

```sh
bun run build
```

Next.js's static export (`output: "export"`) writes the site to `out/`. The `basePath` in `next.config.ts` controls the route and generated asset URLs, so publish the contents of `out/` under `/choreo-viewer/` or configure a rewrite from that prefix to the exported files.

## Local media and settings

Video files are read through the browser's file picker and played from a temporary object URL. There is no upload or server-side media processing. Practice settings are saved in `localStorage` under a key derived from the file's name, size, modification time, and SHA-256 digest of small samples from the beginning and end of the file. The full video is never read into memory for the fingerprint. The Songs menu stores file handles in IndexedDB on browsers that support persistent file access; it stores the song list, not video bytes. On iOS Safari, choose a listed video again after a page reload. Private browsing or cleared site data may remove saved settings and library entries.

Tempo detection analyzes a silent copy of the selected video. Playback always uses the visible video's native audio and video stream. It estimates one tempo and phase, then stores the resulting beat and bar times with that video's local settings. If no pulse is found, enter the BPM manually. Pinch zoom is left to the browser's native page behavior.

## iPad home screen

The app ships a web app manifest, touch icon, and standalone display metadata under `/choreo-viewer/`. In Safari on iPad, open the deployed app and use Share → Add to Home Screen to launch it full screen without browser chrome. Video files remain on the device and are never uploaded. Regenerate the icons and favicon with `bun scripts/generate-icons.mjs`.

## Stack

- Next.js App Router with static export
- React and strict TypeScript
- Bun package management and built-in linter
- No backend, API routes, analytics, or media uploads
