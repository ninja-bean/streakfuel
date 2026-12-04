/**
 * Zero-dependency PNG icon generator.
 *
 * Draws a crisp monochrome tile (black rounded square + white geometric spark)
 * at 16/48/128px using 4x4 supersampling, then encodes RGBA PNGs with zlib and
 * a local CRC32 implementation. No npm packages, no canvas, no network.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const SIZES = [16, 48, 128];
const SAMPLES_PER_AXIS = 4;
const INK = [10, 10, 10, 1];
const PAPER = [255, 255, 255, 1];
const CLEAR = [0, 0, 0, 0];

const SPARK = [
  [0.5, 0.235],
  [0.552, 0.448],
  [0.765, 0.5],
  [0.552, 0.552],
  [0.5, 0.765],
  [0.448, 0.552],
  [0.235, 0.5],
  [0.448, 0.448]
];

function pointInPolygon(x, y, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const crosses = yi > y !== yj > y;
    if (crosses && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x > right || y < top || y > bottom) return false;
  const cx = Math.min(Math.max(x, left + radius), right - radius);
  const cy = Math.min(Math.max(y, top + radius), bottom - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function sample(nx, ny) {
  // 5% breathing room, ~18% corner radius, sharp Swiss tile.
  if (!insideRoundedRect(nx, ny, 0.05, 0.05, 0.95, 0.95, 0.18)) return CLEAR;
  if (pointInPolygon(nx, ny, SPARK)) return PAPER;
  return INK;
}

function renderRgba(size) {
  const output = Buffer.alloc(size * size * 4);
  const sampleCount = SAMPLES_PER_AXIS * SAMPLES_PER_AXIS;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < SAMPLES_PER_AXIS; sy += 1) {
        for (let sx = 0; sx < SAMPLES_PER_AXIS; sx += 1) {
          const nx = (x + (sx + 0.5) / SAMPLES_PER_AXIS) / size;
          const ny = (y + (sy + 0.5) / SAMPLES_PER_AXIS) / size;
          const [cr, cg, cb, ca] = sample(nx, ny);
          r += cr * ca;
          g += cg * ca;
          b += cb * ca;
          a += ca;
        }
      }

      const idx = (y * size + x) * 4;
      if (a > 0) {
        output[idx] = Math.round(r / a);
        output[idx + 1] = Math.round(g / a);
        output[idx + 2] = Math.round(b / a);
        output[idx + 3] = Math.round((a / sampleCount) * 255);
      }
    }
  }

  return output;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const iconsDir = join(scriptDir, "..", "icons");
mkdirSync(iconsDir, { recursive: true });

for (const size of SIZES) {
  const png = encodePng(size, renderRgba(size));
  const destination = join(iconsDir, `icon${size}.png`);
  writeFileSync(destination, png);
  console.log(`Wrote ${destination} (${png.length} bytes)`);
}
