// Generates the Chronicle PWA icons (ink square, gold "C" arc) as PNGs into
// public/icons/. Pure Node (node:zlib only): no image toolchain needed, so a
// fresh clone or a Netlify build produces identical icons. The design mirrors
// public/favicon.svg.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const INK = [43, 40, 35]; // #2b2823
const GOLD = [201, 174, 118]; // #c9ae76

// --- minimal PNG writer (8-bit RGBA) ----------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  const stride = size * 4;
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- artwork -----------------------------------------------------------------

const smooth = (edge0, edge1, x) => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

// Signed distance to a rounded square centred on the origin, half-size s.
function roundedSquareSdf(px, py, s, r) {
  const qx = Math.abs(px) - (s - r);
  const qy = Math.abs(py) - (s - r);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

// Coverage of the "C": a ring of the given radius and half-thickness with a
// gap of halfGapAngle centred on the +x axis.
function cArcCoverage(px, py, radius, halfThickness, halfGap) {
  const aa = 1.5; // antialias width in pixels
  const dist = Math.hypot(px, py);
  const ring = 1 - smooth(-aa, aa, Math.abs(dist - radius) - halfThickness);
  const angle = Math.atan2(py, px);
  const gapDist = (Math.abs(angle) - halfGap) * Math.max(dist, 0.001);
  const mask = smooth(-aa, aa, gapDist);
  return ring * mask;
}

function render(size, { maskable }) {
  const rgba = new Uint8Array(size * size * 4);
  const half = size / 2;
  const aa = 1.5;
  const squareHalf = maskable ? half : half - 0.5;
  const corner = maskable ? 0 : 0.22 * size;
  // Geometry (matches public/favicon.svg at 64 units, scaled).
  const scale = maskable ? 0.78 : 1;
  const radius = 0.266 * size * scale;
  const halfThickness = 0.055 * size * (maskable ? 0.9 : 1);
  const halfGap = (55 * Math.PI) / 180;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = x + 0.5 - half;
      const py = y + 0.5 - half;
      const i = (y * size + x) * 4;
      const square =
        maskable
          ? 1
          : 1 - smooth(-aa, aa, roundedSquareSdf(px, py, squareHalf, corner));
      const glyph = cArcCoverage(px, py, radius, halfThickness, halfGap);
      // The ring always sits inside the square, so the square defines alpha.
      rgba[i] = Math.round(GOLD[0] * glyph + INK[0] * (1 - glyph));
      rgba[i + 1] = Math.round(GOLD[1] * glyph + INK[1] * (1 - glyph));
      rgba[i + 2] = Math.round(GOLD[2] * glyph + INK[2] * (1 - glyph));
      rgba[i + 3] = Math.round(square * 255);
    }
  }
  return rgba;
}

// --- entry -------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "public", "icons");

const ICONS = [
  ["icon-192.png", 192, false],
  ["icon-512.png", 512, false],
  ["maskable-512.png", 512, true],
];

mkdirSync(outDir, { recursive: true });
for (const [name, size, maskable] of ICONS) {
  writeFileSync(join(outDir, name), png(size, render(size, { maskable })));
}
console.log(`gen-icons: wrote ${ICONS.length} icons to public/icons`);
