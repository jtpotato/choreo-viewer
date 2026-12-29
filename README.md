# Choreo Viewer

A static, browser-only choreography video viewer built with Next.js, React, and TypeScript. The production export is served from `/choreo-viewer/` so it can be deployed independently under a larger site.

## Run locally

```sh
bun install
bun run dev
```

Open `http://localhost:3000/choreo-viewer/`.

## Build and deploy

```sh
bun run build
```

Next.js writes the static site to `out/`. On Vercel, deploy from the repository root; `vercel.json` explicitly serves `out/`, redirects the project root to `/choreo-viewer/`, and rewrites that prefix to the exported files. The `basePath` in `next.config.ts` controls the route and generated asset URLs. On other static hosts, publish the contents of `out/` under `/choreo-viewer/` or configure equivalent rewrites.

## Local media and settings

Video files are read through the browser's file picker and played from a temporary object URL. There is no upload or server-side media processing. Practice settings are saved in `localStorage` under a key derived from the file's name, size, modification time, and SHA-256 digest of small samples from the beginning and end of the file. The full video is never read into memory for the fingerprint. The Songs menu stores file handles in IndexedDB on browsers that support persistent file access. On browsers with the Origin Private File System (OPFS), each opened video is also copied there in the background so it reopens offline after a page reload; the Songs menu shows an Offline badge per copy and how much browser storage is in use. Browser storage is not a backup: iPad Safari can evict these copies at any time, so keep your own copy of every video in Photos or Files. Private browsing or cleared site data may remove saved settings, library entries, and offline copies.

Tempo detection analyzes a silent copy of the selected video. Playback always uses the visible video's native audio and video stream. It estimates one tempo and phase, then stores the resulting beat and bar times with that video's local settings. If no pulse is found, enter the BPM manually. Pinch zoom is left to the browser's native page behavior.

## Stack

- Next.js App Router with static export
- React and strict TypeScript
- Bun package management
- No backend, API routes, analytics, or media uploads
