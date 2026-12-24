import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { build } from "esbuild";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, "dist");
const ICONS_DIR = path.join(DIST, "icons");

/**
 * Generates crisp anti-aliased emerald-to-blue gradient rounded-square PNG icons
 * with a clean white "W" monogram using pure Node zlib (zero external deps).
 */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const r = size * 0.24;

  // Define a clean geometric "W" stroke path in normalized [0..1] coordinates
  const segments = [
    [0.21, 0.28, 0.34, 0.72],
    [0.34, 0.72, 0.50, 0.44],
    [0.50, 0.44, 0.66, 0.72],
    [0.66, 0.72, 0.79, 0.28],
  ];
  const strokeHalf = 0.068;

  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const cx = x1 + t * dx;
    const cy = y1 + t * dy;
    return Math.hypot(px - cx, py - cy);
  }

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0; // filter none
    for (let x = 0; x < size; x += 1) {
      const idx = rowOffset + 1 + x * 4;
      // Rounded rectangle SDF
      const dx = Math.max(0, Math.abs(x + 0.5 - size / 2) - (size / 2 - r));
      const dy = Math.max(0, Math.abs(y + 0.5 - size / 2) - (size / 2 - r));
      const dist = Math.hypot(dx, dy) - r;
      const alpha = Math.max(0, Math.min(1, 0.5 - dist));

      if (alpha <= 0) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      // Diagonal emerald (#059669) -> royal blue (#2563EB) gradient
      const t = (x + y) / (2 * size);
      let cr = Math.round(5 * (1 - t) + 37 * t);
      let cg = Math.round(150 * (1 - t) + 99 * t);
      let cb = Math.round(105 * (1 - t) + 235 * t);

      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      let minD = 999;
      for (const [x1, y1, x2, y2] of segments) {
        minD = Math.min(minD, distToSegment(nx, ny, x1, y1, x2, y2));
      }
      const letterAlpha = Math.max(
        0,
        Math.min(1, (strokeHalf - minD) * size + 0.5)
      );
      if (letterAlpha > 0) {
        cr = Math.round(cr * (1 - letterAlpha) + 255 * letterAlpha);
        cg = Math.round(cg * (1 - letterAlpha) + 255 * letterAlpha);
        cb = Math.round(cb * (1 - letterAlpha) + 255 * letterAlpha);
      }

      raw[idx] = cr;
      raw[idx + 1] = cg;
      raw[idx + 2] = cb;
      raw[idx + 3] = Math.round(alpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function runBuild() {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(ICONS_DIR, { recursive: true });

  await Promise.all([
    build({
      entryPoints: [path.join(ROOT, "src/content.ts")],
      bundle: true,
      format: "iife",
      target: "chrome120",
      outfile: path.join(DIST, "content.js"),
      minify: false,
    }),
    build({
      entryPoints: [path.join(ROOT, "src/background.ts")],
      bundle: true,
      format: "esm",
      target: "chrome120",
      outfile: path.join(DIST, "background.js"),
      minify: false,
    }),
    build({
      entryPoints: [path.join(ROOT, "src/popup.ts")],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "chrome120",
      outfile: path.join(DIST, "popup.js"),
      minify: false,
    }),
  ]);

  fs.copyFileSync(
    path.join(ROOT, "manifest.json"),
    path.join(DIST, "manifest.json")
  );
  fs.copyFileSync(
    path.join(ROOT, "src/popup.html"),
    path.join(DIST, "popup.html")
  );

  for (const size of [16, 48, 128]) {
    fs.writeFileSync(path.join(ICONS_DIR, `icon${size}.png`), createIconPng(size));
  }

  console.log("Built Chrome MV3 extension successfully ->", DIST);
}

runBuild().catch((err) => {
  console.error(err);
  process.exit(1);
});
