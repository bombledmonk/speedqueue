/**
 * Pure-Node PNG icon generator for SpeedQueue (48, 96, 128px).
 * Draws a rounded-square violet-to-pink gradient badge with a crisp white
 * "Play Next" triangle + queue bar symbol using signed distance anti-aliasing.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundedRectSdf(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - (hw - r);
  const dy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;
  const invDenom = 1 / (dot00 * dot11 - dot01 * dot01);
  const u = (dot11 * dot02 - dot01 * dot12) * invDenom;
  const v = (dot00 * dot12 - dot01 * dot02) * invDenom;
  return u >= 0 && v >= 0 && u + v <= 1;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 4; // 4x4 supersampling for clean anti-aliased edges

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;

          const bgDist = roundedRectSdf(u, v, 0.5, 0.5, 0.46, 0.46, 0.22);
          if (bgDist > 0) continue;

          // Violet (#7c3aed) -> Magenta (#ec4899) diagonal gradient
          const t = clamp(u * 0.65 + v * 0.55 - 0.1, 0, 1);
          let r = 124 + (236 - 124) * t;
          let g = 58 + (72 - 58) * t;
          let b = 237 + (153 - 237) * t;

          // Subtle inner highlight at top
          const hi = clamp(1 - v * 2.2, 0, 1) * 0.12;
          r += (255 - r) * hi;
          g += (255 - g) * hi;
          b += (255 - b) * hi;

          // Play triangle (left-center)
          const inPlay = pointInTriangle(u, v, 0.27, 0.26, 0.27, 0.66, 0.59, 0.46);
          // Skip-next vertical bar (right of triangle)
          const inSkipBar = roundedRectSdf(u, v, 0.68, 0.46, 0.045, 0.19, 0.025) <= 0;
          // Queue lines underneath
          const inLine1 = roundedRectSdf(u, v, 0.50, 0.74, 0.23, 0.032, 0.022) <= 0;
          const inLine2 = roundedRectSdf(u, v, 0.45, 0.83, 0.18, 0.028, 0.02) <= 0;

          if (inPlay || inSkipBar) {
            r = 255;
            g = 255;
            b = 255;
          } else if (inLine1 || inLine2) {
            r = 255;
            g = 255;
            b = 255;
          }

          rAcc += r;
          gAcc += g;
          bAcc += b;
          aAcc += 255;
        }
      }

      const n = samples * samples;
      const idx = (y * size + x) * 4;
      if (aAcc > 0) {
        const covered = aAcc / 255;
        rgba[idx] = Math.round(rAcc / covered);
        rgba[idx + 1] = Math.round(gAcc / covered);
        rgba[idx + 2] = Math.round(bAcc / covered);
        rgba[idx + 3] = Math.round(aAcc / n);
      }
    }
  }

  return encodePng(size, size, rgba);
}

const outDir = path.resolve('extension', 'icons');
fs.mkdirSync(outDir, { recursive: true });

for (const size of [48, 96, 128]) {
  const png = renderIcon(size);
  const outFile = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(outFile, png);
  console.log(`Generated ${outFile} (${png.length} bytes)`);
}
