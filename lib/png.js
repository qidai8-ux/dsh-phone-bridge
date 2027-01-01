// Minimal PNG utilities used to keep the console stream cheap.
//
// Two jobs only:
//  - `pngSize` reads the IHDR dimensions of a raw screencap PNG.
//  - `downscalePng` re-encodes a PNG at a smaller width using node:zlib, so a
//    1080x2400 phone frame becomes a ~540-wide image the browser paints fast.
//    It handles 8-bit RGB/RGBA/gray truecolour PNGs, which is what
//    `screencap -p` emits on every Android version we target.

import { deflateSync, inflateSync } from 'node:zlib';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngSize(buf) {
  if (!buf || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return undefined;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Decode a PNG into { width, height, channels, data } (interlace is rejected). */
export function decodePng(buf) {
  if (!pngSize(buf)) throw new Error('不是 PNG 数据');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (bitDepth !== 8) throw new Error(`只支持 8 位 PNG（实际 ${bitDepth}）`);
  if (interlace !== 0) throw new Error('不支持隔行扫描 PNG');
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`不支持的颜色类型 ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const data = Buffer.alloc(height * stride);
  unfilter(raw, data, width, height, channels);
  return { width, height, channels, data, stride };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilter(raw, out, width, height, channels) {
  const stride = width * channels;
  let prevRow = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, y * stride + stride);
    switch (filter) {
      case 0:
        row.copy(cur);
        break;
      case 1:
        for (let i = 0; i < stride; i++) cur[i] = (row[i] + (i >= channels ? cur[i - channels] : 0)) & 0xff;
        break;
      case 2:
        for (let i = 0; i < stride; i++) cur[i] = (row[i] + prevRow[i]) & 0xff;
        break;
      case 3:
        for (let i = 0; i < stride; i++) {
          const left = i >= channels ? cur[i - channels] : 0;
          cur[i] = (row[i] + ((left + prevRow[i]) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < stride; i++) {
          const left = i >= channels ? cur[i - channels] : 0;
          const upLeft = i >= channels ? prevRow[i - channels] : 0;
          cur[i] = (row[i] + paeth(left, prevRow[i], upLeft)) & 0xff;
        }
        break;
      default:
        throw new Error(`未知的 PNG 行过滤类型 ${filter}`);
    }
    prevRow = cur;
  }
}

function crc32(buf) {
  if (!crc32.table) {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
    crc32.table = table;
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crc32.table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([head, typeBuf, data, crcBuf]);
}

export function encodePng({ width, height, channels, data }) {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : channels === 3 ? 2 : channels === 2 ? 4 : 0;
  return Buffer.concat([
    PNG_MAGIC,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Downscale to `targetWidth` with a box filter on premultiplied alpha so
 * transparent edges do not darken. Returns the original buffer when it is
 * already narrow enough or cannot be decoded.
 */
export function downscalePng(buf, targetWidth) {
  const size = pngSize(buf);
  if (!size || !targetWidth || size.width <= targetWidth) return { png: buf, ...size, scaled: false };
  let image;
  try {
    image = decodePng(buf);
  } catch {
    return { png: buf, ...size, scaled: false };
  }
  const ratio = image.width / targetWidth;
  const width = Math.max(1, Math.round(targetWidth));
  const height = Math.max(1, Math.round(image.height / ratio));
  const channels = image.channels >= 3 ? 4 : 1;
  const out = Buffer.alloc(width * height * channels);
  const boxW = image.width / width;
  const boxH = image.height / height;
  const src = image.data;
  const ch = image.channels;
  const srcStride = image.stride;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * boxH);
    const y1 = Math.min(image.height, Math.max(y0 + 1, Math.floor((y + 1) * boxH)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * boxW);
      const x1 = Math.min(image.width, Math.max(x0 + 1, Math.floor((x + 1) * boxW)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = y0; sy < y1; sy++) {
        let idx = sy * srcStride + x0 * ch;
        for (let sx = x0; sx < x1; sx++, idx += ch) {
          if (ch >= 3) {
            const alpha = ch === 4 ? src[idx + 3] : 255;
            r += src[idx] * alpha;
            g += src[idx + 1] * alpha;
            b += src[idx + 2] * alpha;
            a += alpha;
          } else {
            r += src[idx];
          }
          n++;
        }
      }
      const o = (y * width + x) * channels;
      if (ch >= 3) {
        out[o] = a ? Math.round(r / a) : 0;
        out[o + 1] = a ? Math.round(g / a) : 0;
        out[o + 2] = a ? Math.round(b / a) : 0;
        out[o + 3] = Math.round(a / Math.max(1, n));
      } else {
        out[o] = Math.round(r / Math.max(1, n));
      }
    }
  }
  return { png: encodePng({ width, height, channels, data: out }), width, height, scaled: true };
}
