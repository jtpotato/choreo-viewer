import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defineScenario, IPAD_VIEWPORTS } from "../harness";

interface RewriteRule {
  source: string;
  destination: string;
}

interface VercelConfig {
  framework?: unknown;
  outputDirectory?: unknown;
  rewrites?: RewriteRule[];
}

interface Resource {
  status: number;
  contentType: string;
  body: string;
}

interface HtmlAssets {
  scripts: string[];
  styles: string[];
  links: string[];
}

const REQUIRED_REWRITES: RewriteRule[] = [
  { source: "/choreo-viewer", destination: "/" },
  { source: "/choreo-viewer/", destination: "/" },
  { source: "/choreo-viewer/:path*", destination: "/:path*" },
];

const STATIC_PATHS = [
  "/choreo-viewer/favicon.ico",
  "/choreo-viewer/icons/icon.svg",
  "/choreo-viewer/icons/icon-192.png",
  "/choreo-viewer/icons/icon-512.png",
  "/choreo-viewer/icons/apple-touch-icon.png",
];

/**
 * Bug replay (fixed in 7e6cb9e, 64619b4, 46f1d86): Vercel served the static export at the
 * root without rewrites or framework:null, so every /choreo-viewer/_next asset 404'd.
 * The harness server emulates the vercel.json rewrites; this scenario validates the
 * vercel.json rewrite contract itself and then fetches the root routes, every HTML-
 * referenced JS/CSS asset, manifest, icons and an unknown path through the server.
 */
export default defineScenario({
  name: "replay-prefix-routing",
  tags: ["replay", "routing"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, log }) => {
    assertVercelContract();
    const html = await checkRootRoutes(session.baseUrl);
    const counts = await checkHtmlAssets(session.baseUrl, html);
    const icons = await checkManifestAndIcons(session.baseUrl);
    await checkMissingRoutes(session.baseUrl);
    log(`vercel rewrites ok; ${counts.scripts} scripts, ${counts.styles} styles, ${icons} manifest icons and static files returned 200 through /choreo-viewer`);
  },
});

function assertVercelContract(): void {
  const file = path.resolve(import.meta.dir, "../../vercel.json");
  const config = JSON.parse(readFileSync(file, "utf8")) as VercelConfig;
  assert.equal(config.framework, null, "vercel.json must set framework:null so Vercel stops intercepting /_next");
  assert.equal(config.outputDirectory, "out", "vercel.json must serve the static export directory");
  assert.ok(Array.isArray(config.rewrites), "vercel.json must define rewrites");
  for (const rule of REQUIRED_REWRITES) {
    assert.ok(config.rewrites.some((entry) => entry.source === rule.source && entry.destination === rule.destination), `missing rewrite ${rule.source} -> ${rule.destination}`);
  }
}

async function fetchResource(url: string): Promise<Resource> {
  const response = await fetch(url);
  const body = await response.text();
  return { status: response.status, contentType: response.headers.get("content-type") ?? "", body };
}

async function checkRootRoutes(baseUrl: string): Promise<string> {
  const [bare, slash] = await Promise.all([
    fetchResource(`${baseUrl}/choreo-viewer`),
    fetchResource(`${baseUrl}/choreo-viewer/`),
  ]);
  assert.equal(bare.status, 200, "/choreo-viewer should return 200");
  assert.equal(slash.status, 200, "/choreo-viewer/ should return 200");
  assert.match(bare.contentType, /text\/html/, "/choreo-viewer should return HTML");
  assert.match(slash.contentType, /text\/html/, "/choreo-viewer/ should return HTML");
  assert.equal(bare.body, slash.body, "/choreo-viewer and /choreo-viewer/ should serve the same HTML");
  assert.match(slash.body, /Choreo Viewer/, "root HTML should contain the app shell");
  return slash.body;
}

function extractHtmlAssets(html: string): HtmlAssets {
  const scripts = Array.from(html.matchAll(/<script[^>]+src="([^"]+)"/g)).map((match) => match[1]!);
  const linkHrefs = Array.from(html.matchAll(/<link[^>]+href="([^"]+)"/g)).map((match) => match[1]!);
  const styles = linkHrefs.filter((href) => href.endsWith(".css"));
  return { scripts, styles, links: Array.from(new Set(linkHrefs)) };
}

async function checkHtmlAssets(baseUrl: string, html: string): Promise<{ scripts: number; styles: number }> {
  const assets = extractHtmlAssets(html);
  assert.ok(assets.scripts.length >= 4, `expected several JS chunks in HTML, found ${assets.scripts.length}`);
  assert.ok(assets.styles.length >= 1, `expected a stylesheet in HTML, found ${assets.styles.length}`);
  const files = [...assets.scripts, ...assets.styles];
  for (const asset of files) assert.ok(asset.startsWith("/choreo-viewer/"), `HTML asset is not prefixed with /choreo-viewer: ${asset}`);
  const fetched = await Promise.all(files.map((asset) => fetchResource(`${baseUrl}${asset}`)));
  for (let index = 0; index < files.length; index += 1) {
    const asset = files[index]!;
    const resource = fetched[index]!;
    assert.equal(resource.status, 200, `asset ${asset} should return 200`);
    if (asset.endsWith(".js")) assert.match(resource.contentType, /javascript/, `asset ${asset} should be JavaScript`);
    if (asset.endsWith(".css")) assert.match(resource.contentType, /text\/css/, `asset ${asset} should be CSS`);
  }
  const prefixedLinks = assets.links.filter((link) => link.startsWith("/choreo-viewer/"));
  const links = await Promise.all(prefixedLinks.map((link) => fetchResource(`${baseUrl}${link}`)));
  for (let index = 0; index < prefixedLinks.length; index += 1) {
    assert.equal(links[index]!.status, 200, `HTML link ${prefixedLinks[index]} should return 200`);
  }
  return { scripts: assets.scripts.length, styles: assets.styles.length };
}

async function checkManifestAndIcons(baseUrl: string): Promise<number> {
  const manifest = await fetchResource(`${baseUrl}/choreo-viewer/manifest.webmanifest`);
  assert.equal(manifest.status, 200, "manifest should return 200");
  assert.match(manifest.contentType, /manifest\+json/, "manifest should be served as webmanifest JSON");
  const parsed = JSON.parse(manifest.body) as { id?: string; icons?: Array<{ src: string }> };
  assert.equal(parsed.id, "/choreo-viewer/", "manifest id should be prefixed");
  const icons = parsed.icons ?? [];
  assert.ok(icons.length >= 3, "manifest should list app icons");
  for (const icon of icons) assert.ok(icon.src.startsWith("/choreo-viewer/"), `manifest icon is not prefixed: ${icon.src}`);
  const targets = [...icons.map((icon) => icon.src), ...STATIC_PATHS];
  const resources = await Promise.all(targets.map((target) => fetchResource(`${baseUrl}${target}`)));
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]!;
    assert.equal(resources[index]!.status, 200, `${index < icons.length ? `manifest icon ${target}` : target} should return 200`);
  }
  return icons.length + STATIC_PATHS.length;
}

async function checkMissingRoutes(baseUrl: string): Promise<void> {
  const [unknown, unknownChunk] = await Promise.all([
    fetchResource(`${baseUrl}/choreo-viewer/unknown-route-check.js`),
    fetchResource(`${baseUrl}/choreo-viewer/_next/static/chunks/missing-chunk.js`),
  ]);
  assert.equal(unknown.status, 404, "unknown prefixed path should return 404");
  assert.equal(unknownChunk.status, 404, "unknown chunk path should return 404");
}
