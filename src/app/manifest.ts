import type { MetadataRoute } from "next";

export const dynamic = "force-static";

const BASE_PATH = "/choreo-viewer";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: `${BASE_PATH}/`,
    name: "Choreo Viewer",
    short_name: "Choreo",
    description:
      "A browser-based choreography video player with tempo detection, slow playback, and loop controls.",
    start_url: `${BASE_PATH}/`,
    scope: `${BASE_PATH}/`,
    display: "standalone",
    orientation: "any",
    background_color: "#101112",
    theme_color: "#101112",
    categories: ["entertainment", "music", "utilities"],
    icons: [
      {
        src: `${BASE_PATH}/icons/icon-192.png`,
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: `${BASE_PATH}/icons/icon-512.png`,
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: `${BASE_PATH}/icons/icon-maskable-512.png`,
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
