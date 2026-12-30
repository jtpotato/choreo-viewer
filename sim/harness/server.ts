import { existsSync, statSync } from "node:fs";
import path from "node:path";

const PREFIX = "/choreo-viewer";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export interface StaticServer {
  baseUrl: string;
  stop(): void;
}

function applyRewrites(pathname: string): string {
  if (pathname === PREFIX || pathname === `${PREFIX}/`) return "/";
  if (pathname.startsWith(`${PREFIX}/`)) return pathname.slice(PREFIX.length);
  return pathname;
}

function resolveRequestPath(outDir: string, rawPath: string): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (pathname.includes("\0")) return null;
  const rewritten = applyRewrites(pathname);
  const relative = rewritten.endsWith("/") ? `${rewritten}index.html` : rewritten;
  const resolved = path.resolve(outDir, `.${relative}`);
  if (resolved !== outDir && !resolved.startsWith(`${outDir}${path.sep}`)) return null;
  return resolved;
}

function resolveFile(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  const stats = statSync(filePath);
  if (stats.isFile()) return filePath;
  if (!stats.isDirectory()) return null;
  const indexFile = path.join(filePath, "index.html");
  return existsSync(indexFile) && statSync(indexFile).isFile() ? indexFile : null;
}

function mimeTypeFor(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function startStaticServer(outDir: string): StaticServer {
  const root = path.resolve(outDir);
  if (!existsSync(path.join(root, "index.html"))) {
    throw new Error(`Static export not found at ${root}. Run \`bun run build\` first.`);
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405 });
      }
      const url = new URL(request.url);
      const requestPath = resolveRequestPath(root, url.pathname);
      const filePath = requestPath ? resolveFile(requestPath) : null;
      if (!filePath) return new Response("Not found", { status: 404 });
      const body = request.method === "HEAD" ? null : Bun.file(filePath);
      return new Response(body, {
        headers: {
          "content-type": mimeTypeFor(filePath),
          "cache-control": "no-store",
        },
      });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}
