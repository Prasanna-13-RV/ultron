// Generates the PNG app icons (a glowing cyan "U" on a dark tile) with no dependencies.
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

/** glyphScale: size of the U relative to the tile; rounded: transparent rounded corners. */
function render(size, { glyphScale, rounded }) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const r = size * 0.5 * glyphScale * 0.5; // arc radius
  const thick = size * glyphScale * 0.085; // stroke half-width
  const yTop = size * 0.5 - size * glyphScale * 0.5 + thick;
  const yArc = yTop + size * glyphScale * 0.38;
  const glow = size * 0.045;
  const corner = size * 0.22;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      // distance to the U-shaped centre line
      let d;
      if (py > yArc) d = Math.abs(Math.hypot(px - cx, py - yArc) - r);
      else {
        const dx = Math.min(Math.abs(px - (cx - r)), Math.abs(px - (cx + r)));
        d = py < yTop ? Math.hypot(dx, yTop - py) : dx;
      }
      const edge = d - thick;
      const core = clamp01(0.5 - edge);
      const halo = edge > 0 ? Math.exp(-edge / glow) * 0.55 : 0.55;
      // background: dark radial gradient
      const bd = Math.hypot(px - cx, py - size * 0.45) / (size * 0.75);
      const bgT = clamp01(bd);
      let R = mix(10, 3, bgT);
      let G = mix(40, 9, bgT);
      let B = mix(48, 13, bgT);
      // halo then core in cyan / white-cyan
      R = mix(R, 34, halo);
      G = mix(G, 230, halo);
      B = mix(B, 214, halo);
      R = mix(R, 200, core);
      G = mix(G, 255, core);
      B = mix(B, 250, core);
      let A = 255;
      if (rounded) {
        const qx = Math.abs(px - cx) - (size / 2 - corner);
        const qy = Math.abs(py - cx) - (size / 2 - corner);
        const dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - corner;
        A = Math.round(255 * clamp01(0.5 - dist));
      }
      const i = (y * size + x) * 4;
      buf[i] = Math.round(R);
      buf[i + 1] = Math.round(G);
      buf[i + 2] = Math.round(B);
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
