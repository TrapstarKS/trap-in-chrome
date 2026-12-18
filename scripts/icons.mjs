#!/usr/bin/env node
// Renders the extension icons and the SVG logo from one geometry, with no dependencies.
// Usage: node scripts/icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'extension', 'src', 'icons');

// Geometry in a 128×128 design space.
const BOX = { x: 4, y: 4, size: 120, radius: 28 };
const GRADIENT = { from: [255, 107, 61], to: [232, 51, 109] };
const STROKE = 9;
const BRACKET = { near: 30, far: 98, arm: 22, radius: 10 };
const CURSOR = [
  [50, 42],
  [50, 86],
  [60.5, 76],
  [68, 92.5],
  [76.5, 88.5],
  [69, 72.5],
  [83, 72.5],
];

function roundedRectSdf(px, py) {
  const half = BOX.size / 2;
  const cx = BOX.x + half;
  const cy = BOX.y + half;
  const qx = Math.abs(px - cx) - (half - BOX.radius);
  const qy = Math.abs(py - cy) - (half - BOX.radius);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  return outside + Math.min(Math.max(qx, qy), 0) - BOX.radius;
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// One corner bracket at the top-left, mirrored for the other corners.
function bracketDist(px, py) {
  const { near, arm, radius } = BRACKET;
  const c = near + radius;
  let d = segDist(px, py, near, near + arm, near, c);
  d = Math.min(d, segDist(px, py, c, near, near + arm, near));
  if (px <= c && py <= c) d = Math.min(d, Math.abs(Math.hypot(px - c, py - c) - radius));
  return d;
}

function bracketsDist(px, py) {
  const m = BRACKET.near + BRACKET.far;
  return Math.min(bracketDist(px, py), bracketDist(m - px, py), bracketDist(px, m - py), bracketDist(m - px, m - py));
}

function insidePolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function sample(px, py) {
  // Returns premultiplied RGBA for one sample point.
  if (roundedRectSdf(px, py) > 0) return [0, 0, 0, 0];
  const t = Math.max(0, Math.min(1, ((px - BOX.x) + (py - BOX.y)) / (2 * BOX.size)));
  let rgb = GRADIENT.from.map((f, i) => f + (GRADIENT.to[i] - f) * t);
  // Soft shadow under the cursor.
  if (insidePolygon(px - 1.5, py - 2.5, CURSOR)) rgb = rgb.map((v) => v * 0.78);
  if (bracketsDist(px, py) <= STROKE / 2) rgb = [255, 255, 255];
  if (insidePolygon(px, py, CURSOR)) rgb = [255, 255, 255];
  return [rgb[0], rgb[1], rgb[2], 255];
}

function render(size) {
  const ss = size <= 32 ? 8 : 4;
  const scale = 128 / size;
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const [sr, sg, sb, sa] = sample((x + (sx + 0.5) / ss) * scale, (y + (sy + 0.5) / ss) * scale);
          r += (sr * sa) / 255;
          g += (sg * sa) / 255;
          b += (sb * sa) / 255;
          a += sa;
        }
      }
      const n = ss * ss;
      const alpha = a / n;
      const i = (y * size + x) * 4;
      data[i] = alpha ? Math.round(((r / n) * 255) / alpha) : 0;
      data[i + 1] = alpha ? Math.round(((g / n) * 255) / alpha) : 0;
      data[i + 2] = alpha ? Math.round(((b / n) * 255) / alpha) : 0;
      data[i + 3] = Math.round(alpha);
    }
  }
  return data;
}

function chunk(type, body) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typed) >>> 0);
  return Buffer.concat([len, typed, crc]);
}

export function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function svg() {
  const { near, far, arm, radius } = BRACKET;
  const c = near + radius;
  const m = near + far;
  const corner = (fx, fy) => {
    const X = (v) => (fx ? m - v : v);
    const Y = (v) => (fy ? m - v : v);
    const sweep = fx !== fy ? 0 : 1;
    return `M${X(near)} ${Y(near + arm)}V${Y(c)}A${radius} ${radius} 0 0 ${sweep} ${X(c)} ${Y(near)}H${X(near + arm)}`;
  };
  const brackets = [corner(false, false), corner(true, false), corner(false, true), corner(true, true)].join('');
  const cursor = `M${CURSOR.map((p) => p.join(' ')).join('L')}Z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="rgb(${GRADIENT.from.join(',')})"/>
      <stop offset="1" stop-color="rgb(${GRADIENT.to.join(',')})"/>
    </linearGradient>
  </defs>
  <rect x="${BOX.x}" y="${BOX.y}" width="${BOX.size}" height="${BOX.size}" rx="${BOX.radius}" fill="url(#g)"/>
  <path d="${cursor}" transform="translate(1.5 2.5)" fill="#000" fill-opacity="0.22"/>
  <path d="${brackets}" fill="none" stroke="#fff" stroke-width="${STROKE}" stroke-linecap="round"/>
  <path d="${cursor}" fill="#fff"/>
</svg>
`;
}

fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 96, 128]) {
  fs.writeFileSync(path.join(outDir, `icon-${size}.png`), encodePng(size, size, render(size)));
}
fs.writeFileSync(path.join(outDir, 'logo.svg'), svg());
fs.mkdirSync(path.join(root, 'docs', 'assets'), { recursive: true });
fs.writeFileSync(path.join(root, 'docs', 'assets', 'logo.svg'), svg());
console.log(`Icons written to ${path.relative(root, outDir)}`);
