import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'assets');
const MASTER_PNG = path.join(ASSETS_DIR, 'kiri-master.png');
const RENDERER_ICON = path.join(ROOT, 'src', 'renderer', 'kiri-icon.png');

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

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeRgbaPng(buf) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[srcOff + x];
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = y > 0 && x >= bpp ? recon[dstOff - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      recon[dstOff + x] = out;
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: recon };
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = recon[i * 3];
    rgba[i * 4 + 1] = recon[i * 3 + 1];
    rgba[i * 4 + 2] = recon[i * 3 + 2];
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, rgba };
}

function resizeRgbaBuffer(src, dstSize) {
  const { width: sw, height: sh, rgba } = src;
  const out = Buffer.alloc(dstSize * dstSize * 4);
  const scaleX = sw / dstSize;
  const scaleY = sh / dstSize;

  for (let dy = 0; dy < dstSize; dy += 1) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(sh - 1, Math.ceil(sy1) - 1);

    for (let dx = 0; dx < dstSize; dx += 1) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(sw - 1, Math.ceil(sx1) - 1);

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let totalW = 0;

      for (let sy = iy0; sy <= iy1; sy += 1) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        for (let sx = ix0; sx <= ix1; sx += 1) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const idx = (sy * sw + sx) * 4;
          const a = rgba[idx + 3] / 255;
          sumR += rgba[idx] * a * w;
          sumG += rgba[idx + 1] * a * w;
          sumB += rgba[idx + 2] * a * w;
          sumA += a * w;
          totalW += w;
        }
      }

      const outIdx = (dy * dstSize + dx) * 4;
      if (sumA > 1e-6 && totalW > 0) {
        out[outIdx] = Math.min(255, Math.round(sumR / sumA));
        out[outIdx + 1] = Math.min(255, Math.round(sumG / sumA));
        out[outIdx + 2] = Math.min(255, Math.round(sumB / sumA));
        out[outIdx + 3] = Math.min(255, Math.round((sumA / totalW) * 255));
      }
    }
  }
  return out;
}

function encodeBmpDib32(size, rgba) {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andRowStride = Math.ceil(size / 32) * 4;
  const andSize = andRowStride * size;
  const buf = Buffer.alloc(headerSize + xorSize + andSize);

  // BITMAPINFOHEADER
  buf.writeUInt32LE(headerSize, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8); // height * 2 (XOR + AND masks)
  buf.writeUInt16LE(1, 12); // planes
  buf.writeUInt16LE(32, 14); // 32-bit BGRA
  buf.writeUInt32LE(0, 16); // BI_RGB
  buf.writeUInt32LE(xorSize + andSize, 20);

  // Pixel data bottom-up in BGRA order
  for (let y = 0; y < size; y += 1) {
    const srcRow = (size - 1 - y) * size * 4;
    const dstRow = headerSize + y * size * 4;
    for (let x = 0; x < size; x += 1) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      buf[d] = rgba[s + 2]; // B
      buf[d + 1] = rgba[s + 1]; // G
      buf[d + 2] = rgba[s]; // R
      buf[d + 3] = rgba[s + 3]; // A
    }
  }

  // AND mask (1 bit per pixel, bottom-up; 1 = transparent when alpha == 0)
  const andOffset = headerSize + xorSize;
  for (let y = 0; y < size; y += 1) {
    const srcRow = (size - 1 - y) * size * 4;
    const dstRow = andOffset + y * andRowStride;
    for (let x = 0; x < size; x += 1) {
      const a = rgba[srcRow + x * 4 + 3];
      if (a === 0) {
        buf[dstRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return buf;
}

function buildIco(entriesData) {
  const count = entriesData.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  let offset = 6 + count * 16;
  const entries = [];
  for (const { size, data } of entriesData) {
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
  return Buffer.concat([header, ...entries, ...entriesData.map((p) => p.data)]);
}

fs.mkdirSync(ASSETS_DIR, { recursive: true });
if (!fs.existsSync(MASTER_PNG)) {
  throw new Error(`Missing master icon: ${MASTER_PNG}`);
}

const master = decodeRgbaPng(fs.readFileSync(MASTER_PNG));
const rgba16 = resizeRgbaBuffer(master, 16);
const rgba24 = resizeRgbaBuffer(master, 24);
const rgba32 = resizeRgbaBuffer(master, 32);
const rgba48 = resizeRgbaBuffer(master, 48);
const rgba64 = resizeRgbaBuffer(master, 64);
const rgba128 = resizeRgbaBuffer(master, 128);
const rgba256 = resizeRgbaBuffer(master, 256);

const png128 = encodePng(128, 128, rgba128);
const png256 = encodePng(256, 256, rgba256);

fs.writeFileSync(path.join(ASSETS_DIR, 'kiri.png'), png256);
fs.writeFileSync(RENDERER_ICON, png128);
fs.writeFileSync(
  path.join(ASSETS_DIR, 'kiri.ico'),
  buildIco([
    { size: 16, data: encodeBmpDib32(16, rgba16) },
    { size: 24, data: encodeBmpDib32(24, rgba24) },
    { size: 32, data: encodeBmpDib32(32, rgba32) },
    { size: 48, data: encodeBmpDib32(48, rgba48) },
    { size: 64, data: encodeBmpDib32(64, rgba64) },
    { size: 256, data: png256 },
  ]),
);
console.log('Generated assets/kiri.png, assets/kiri.ico (DIB 16-64 + PNG 256), and src/renderer/kiri-icon.png from kiri-master.png');
