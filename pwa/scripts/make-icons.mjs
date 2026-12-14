// Generates the PNG app icons (a glowing red "eye" in dark metal) with no dependencies.
// Run: npm run icons   (the generated files are committed; this is only needed to change the artwork)
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
mkdirSync(join(root, "icons"), { recursive: true });

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const lerp3 = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];

// iris colour stops, centre -> rim
const IRIS = [
  [0, [255, 241, 242]],
  [0.28, [255, 107, 120]],
  [0.62, [255, 45, 63]],
  [1, [143, 15, 28]],
];
function irisColour(t) {
  for (let i = 1; i < IRIS.length; i++) {
    if (t <= IRIS[i][0]) {
      const [t0, c0] = IRIS[i - 1];
      const [t1, c1] = IRIS[i];
      return lerp3(c0, c1, (t - t0) / (t1 - t0));
    }
  }
  return IRIS[IRIS.length - 1][1];
}

/** glyphScale: size of the eye relative to the tile; rounded: transparent rounded corners. */
function render(size, { glyphScale, rounded }) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const k = glyphScale / 0.62;
  const socket = size * 0.297 * k;
  const ring = Math.max(1.5, size * 0.01 * k);
  const iris = size * 0.203 * k;
  const pupil = size * 0.066 * k;
  const glow = size * 0.06 * k;
  const corner = size * 0.22;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const r = Math.hypot(px - cx, py - cx);
      // dark metal tile, lighter towards the top
      const bd = clamp01(Math.hypot(px - cx, py - size * 0.36) / (size * 0.8));
      let c = lerp3([28, 32, 38], [7, 8, 10], bd);
      if (r < socket) c = [7, 8, 10];
      const ringT = clamp01(1 - Math.abs(r - socket) / ring);
      c = lerp3(c, [58, 65, 75], ringT);
      if (r < socket) {
        const halo = r > iris ? Math.exp(-(r - iris) / glow) * 0.55 : 0.55;
        c = lerp3(c, [255, 45, 63], halo);
      }
      if (r < iris) c = lerp3(c, irisColour(r / iris), clamp01(iris - r));
      if (r < pupil) c = lerp3(c, [7, 8, 10], clamp01(pupil - r));
      const hl = Math.hypot(px - (cx - size * 0.059 * k), py - (cx - size * 0.059 * k));
      c = lerp3(c, [255, 255, 255], clamp01(size * 0.027 * k - hl) * 0.8);
      let A = 255;
      if (rounded) {
        const qx = Math.abs(px - cx) - (size / 2 - corner);
        const qy = Math.abs(py - cx) - (size / 2 - corner);
        const dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - corner;
        A = Math.round(255 * clamp01(0.5 - dist));
      }
      const i = (y * size + x) * 4;
      buf[i] = Math.round(c[0]);
      buf[i + 1] = Math.round(c[1]);
      buf[i + 2] = Math.round(c[2]);
      buf[i + 3] = A;
    }
  }
  return png(size, buf);
}

const out = [
  ["icons/icon-192.png", 192, { glyphScale: 0.62, rounded: true }],
  ["icons/icon-512.png", 512, { glyphScale: 0.62, rounded: true }],
  ["icons/maskable-512.png", 512, { glyphScale: 0.46, rounded: false }],
  ["apple-touch-icon.png", 180, { glyphScale: 0.58, rounded: false }],
];
for (const [file, size, opts] of out) {
  writeFileSync(join(root, file), render(size, opts));
  console.log("wrote", file);
}
