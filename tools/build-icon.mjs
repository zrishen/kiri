import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'assets');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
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

  const rows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    rows[rowStart] = 0;
    rgba.copy(rows, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(rows, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq > 0 ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderKiriIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = size * 0.06;
  const inner = size - pad * 2;
  const radius = inner * 0.24;

  // Stylized "K" / 3-way mist split node glyph in normalized [0, 1] coords
  const cx = 0.34;
  const cy = 0.5;
  const nodes = [
    [0.34, 0.26],
    [0.34, 0.74],
    [0.72, 0.28],
    [0.72, 0.72],
    [0.74, 0.5],
  ];
  const segments = [
    [0.34, 0.26, 0.34, 0.74],
    [cx, cy, 0.72, 0.28],
    [cx, cy, 0.72, 0.72],
    [cx, cy, 0.74, 0.5],
  ];
  const strokeW = 0.052;
  const nodeR = 0.068;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const rx = x + 0.5 - pad;
      const ry = y + 0.5 - pad;

      // Signed distance to rounded rect
      const qx = Math.abs(rx - inner / 2) - (inner / 2 - radius);
      const qy = Math.abs(ry - inner / 2) - (inner / 2 - radius);
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - sdf));
      if (bgAlpha <= 0) continue;

      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;

      // Smooth cool azure-indigo gradient (#1D4ED8 -> #0EA5E9)
      const t = Math.max(0, Math.min(1, nx * 0.65 + ny * 0.35));
      let r = Math.round(29 + (14 - 29) * t);
      let g = Math.round(78 + (165 - 78) * t);
      let b = Math.round(216 + (233 - 216) * t);

      // Subtle mist glow in upper-left
      const glow = Math.max(0, 1 - Math.hypot(nx - 0.28, ny - 0.24) * 1.45);
      r = Math.min(255, Math.round(r + glow * 45));
      g = Math.min(255, Math.round(g + glow * 55));
      b = Math.min(255, Math.round(b + glow * 35));

      let fg = 0;
      for (const [x1, y1, x2, y2] of segments) {
        const d = distToSegment(nx, ny, x1, y1, x2, y2) - strokeW * 0.5;
        fg = Math.max(fg, Math.max(0, Math.min(1, 0.5 - d * size)));
      }
      for (const [px, py] of nodes) {
        const d = Math.hypot(nx - px, ny - py) - nodeR;
        fg = Math.max(fg, Math.max(0, Math.min(1, 0.5 - d * size)));
      }
      const centerD = Math.hypot(nx - cx, ny - cy) - nodeR * 1.15;
      fg = Math.max(fg, Math.max(0, Math.min(1, 0.5 - centerD * size)));

      r = Math.round(r * (1 - fg) + 255 * fg);
      g = Math.round(g * (1 - fg) + 255 * fg);
      b = Math.round(b * (1 - fg) + 255 * fg);

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = Math.round(bgAlpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

function buildIco(pngBuffers) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = 6 + count * 16;
  const entries = [];
  for (const { size, data } of pngBuffers) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...pngBuffers.map((p) => p.data)]);
}

fs.mkdirSync(ASSETS_DIR, { recursive: true });
const png256 = renderKiriIcon(256);
fs.writeFileSync(path.join(ASSETS_DIR, 'kiri.png'), png256);
const ico = buildIco([
  { size: 16, data: renderKiriIcon(16) },
  { size: 32, data: renderKiriIcon(32) },
  { size: 48, data: renderKiriIcon(48) },
  { size: 256, data: png256 },
]);
fs.writeFileSync(path.join(ASSETS_DIR, 'kiri.ico'), ico);
console.log('Generated assets/kiri.png and assets/kiri.ico');
