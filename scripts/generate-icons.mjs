import sharp from "sharp";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const iconsDir = path.join(root, "public", "icons");
await mkdir(iconsDir, { recursive: true });

const bars = [
  { x: 125, y: 178, h: 156, fill: "#8b8d8e" },
  { x: 197, y: 110, h: 292, fill: "#f0f0eb" },
  { x: 269, y: 148, h: 216, fill: "#c2c5be" },
  { x: 341, y: 194, h: 124, fill: "#8b8d8e" },
];

function svg(scale = 1) {
  const rects = bars
    .map(
      (b) =>
        `<rect x="0" y="0" width="46" height="${b.h}" rx="23" fill="${b.fill}" transform="translate(${b.x + 23} ${b.y + b.h / 2}) translate(0 ${-b.h / 2})"/>`,
    )
    .join("");
  const transform = scale === 1 ? "" : ` transform="translate(256 256) scale(${scale}) translate(-256 -256)"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#101112"/><g${transform}>${rects}</g></svg>`;
}

async function png(scale, size) {
  return sharp(Buffer.from(svg(scale))).resize(size, size).png({ compressionLevel: 9 }).toBuffer();
}

await writeFile(path.join(iconsDir, "icon.svg"), svg(1));

const targets = [
  ["icon-192.png", 1, 192],
  ["icon-512.png", 1, 512],
  ["icon-maskable-512.png", 0.82, 512],
  ["apple-touch-icon.png", 0.94, 180],
];

for (const [name, scale, size] of targets) {
  await writeFile(path.join(iconsDir, name), await png(scale, size));
}

const icoSizes = [16, 32, 48];
const icoImages = await Promise.all(icoSizes.map((size) => png(1.1, size)));
const icoHeader = Buffer.alloc(6 + icoSizes.length * 16);
icoHeader.writeUInt16LE(0, 0);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(icoSizes.length, 4);

let offset = icoHeader.length;
icoSizes.forEach((size, i) => {
  const entry = 6 + i * 16;
  icoHeader.writeUInt8(size === 256 ? 0 : size, entry);
  icoHeader.writeUInt8(size === 256 ? 0 : size, entry + 1);
  icoHeader.writeUInt16LE(1, entry + 4);
  icoHeader.writeUInt16LE(32, entry + 6);
  icoHeader.writeUInt32LE(icoImages[i].length, entry + 8);
  icoHeader.writeUInt32LE(offset, entry + 12);
  offset += icoImages[i].length;
});

await writeFile(path.join(root, "public", "favicon.ico"), Buffer.concat([icoHeader, ...icoImages]));
console.log("Generated public/favicon.ico and public/icons/*.png");
