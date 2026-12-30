import type { Metadata, Viewport } from "next";
import { PANE_IDS, PANE_STATE_KEY } from "@/lib/pane-store";
import "./styles.css";

const BASE_PATH = "/choreo-viewer";
const PANE_BOOT_SCRIPT = `try{var p=JSON.parse(localStorage.getItem(${JSON.stringify(PANE_STATE_KEY)})||"{}");${JSON.stringify(PANE_IDS)}.forEach(function(k){if(k==="sections"&&typeof p[k]!=="boolean")return;var v=typeof p[k]==="boolean"?p[k]:true;document.documentElement.setAttribute("data-pane-"+k,v?"expanded":"collapsed")})}catch(e){}`;

export const metadata: Metadata = {
  title: "Choreo Viewer",
  description:
    "A browser-based choreography video player with tempo detection, slow playback, and loop controls.",
  applicationName: "Choreo Viewer",
  keywords: ["dance practice", "choreography", "video player", "beat detection"],
  appleWebApp: {
    capable: true,
    title: "Choreo Viewer",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: [
      { url: `${BASE_PATH}/favicon.ico`, sizes: "any", type: "image/x-icon" },
      { url: `${BASE_PATH}/icons/icon.svg`, type: "image/svg+xml" },
      { url: `${BASE_PATH}/icons/icon-192.png`, sizes: "192x192", type: "image/png" },
      { url: `${BASE_PATH}/icons/icon-512.png`, sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: `${BASE_PATH}/icons/apple-touch-icon.png`, sizes: "180x180", type: "image/png" }],
  },
  other: {
    "apple-mobile-web-app-capable": "yes",
  },
  openGraph: {
    title: "Choreo Viewer",
    description: "Choreography video player with tempo and loop controls.",
    type: "website",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  viewportFit: "cover",
  themeColor: "#101112",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <script dangerouslySetInnerHTML={{ __html: PANE_BOOT_SCRIPT }} />
        {children}
      </body>
    </html>
  );
}
