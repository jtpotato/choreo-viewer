import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "export",
  basePath: "/choreo-viewer",
  images: { unoptimized: true },
  outputFileTracingRoot: process.cwd(),
};

export default nextConfig;
