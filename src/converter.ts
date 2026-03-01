import { buildCharLookup, buildCharCodeTable } from './characters.js';

export interface ConvertOptions {
  width: number;
  height: number;
  charset: string;
  colorMode: 'truecolor' | '256' | 'grayscale' | 'none';
  invert: boolean;
  brightness: number;
  saturation: number;
  contrast: number;
}

// ─── Cached lookup tables ────────────────────────────────────────────────────

interface CharsetCache {
  lookup: Uint8Array;
  bytes: Buffer;
  offsets: Uint32Array;
  lengths: Uint8Array;
}

const charsetCacheMap = new Map<string, CharsetCache>();

function getCharsetCache(charset: string): CharsetCache {
  let cached = charsetCacheMap.get(charset);
  if (!cached) {
    const lookup = buildCharLookup(charset.length);
    const { bytes, offsets, lengths } = buildCharCodeTable(charset);
    cached = { lookup, bytes, offsets, lengths };
    charsetCacheMap.set(charset, cached);
  }
  return cached;
}

// Pre-computed 256-color lookup: maps R,G,B (0-255) to 256-palette index
// Cache the 6-level quantization: 0-255 -> 0-5
const rgb5Table = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  rgb5Table[i] = Math.round((i / 255) * 5);
}

// Pre-computed grayscale lookup: maps luma (0-255) to 256-color grayscale index (232-255)
const grayTable = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  grayTable[i] = 232 + Math.round((i / 255) * 23);
}

// Newline byte
const NEWLINE = 0x0a;

// Pre-encode ANSI escape prefix bytes
const ESC_38_2 = Buffer.from('\x1b[38;2;'); // truecolor prefix
const ESC_38_5 = Buffer.from('\x1b[38;5;'); // 256/grayscale prefix
const RESET_SEQ = Buffer.from('\x1b[0m');
const SEMI = 0x3b; // ';'
const M_BYTE = 0x6d; // 'm'

// Pre-compute number strings as byte sequences (0-255)
const numBytes: Buffer[] = new Array(256);
for (let i = 0; i < 256; i++) {
  numBytes[i] = Buffer.from(String(i), 'ascii');
}

// ─── Color adjustment helpers (replaces sharp) ───────────────────────────────

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

// ─── Type for per-mode pixel writer ──────────────────────────────────────────

type PixelWriter = (
  buf: Buffer,
  pos: number,
  r: number,
  g: number,
  b: number,
  luma: number,
  charCache: CharsetCache,
  invert: boolean,
  prevColor: Int32Array,
) => number;

// ─── Per-mode pixel writers ──────────────────────────────────────────────────

function writeTruecolor(
  buf: Buffer,
  pos: number,
  r: number,
  g: number,
  b: number,
  luma: number,
  cc: CharsetCache,
  invert: boolean,
  prev: Int32Array,
): number {
  const charIdx = cc.lookup[invert ? 255 - luma : luma];

  if (r !== prev[0] || g !== prev[1] || b !== prev[2]) {
    // Write: \x1b[38;2;R;G;Bm
    ESC_38_2.copy(buf, pos);
    pos += ESC_38_2.length;
    const rb = numBytes[r];
    rb.copy(buf, pos); pos += rb.length;
    buf[pos++] = SEMI;
    const gb = numBytes[g];
    gb.copy(buf, pos); pos += gb.length;
    buf[pos++] = SEMI;
    const bb = numBytes[b];
    bb.copy(buf, pos); pos += bb.length;
    buf[pos++] = M_BYTE;
    prev[0] = r;
    prev[1] = g;
    prev[2] = b;
  }

  // Write character bytes
  cc.bytes.copy(buf, pos, cc.offsets[charIdx], cc.offsets[charIdx] + cc.lengths[charIdx]);
  pos += cc.lengths[charIdx];
  return pos;
}

function write256(
  buf: Buffer,
  pos: number,
  r: number,
  g: number,
  b: number,
  luma: number,
  cc: CharsetCache,
  invert: boolean,
  prev: Int32Array,
): number {
  const charIdx = cc.lookup[invert ? 255 - luma : luma];
  const c256 = 16 + 36 * rgb5Table[r] + 6 * rgb5Table[g] + rgb5Table[b];

  if (c256 !== prev[0]) {
    // Write: \x1b[38;5;Cm
    ESC_38_5.copy(buf, pos);
    pos += ESC_38_5.length;
    const cb = numBytes[c256];
    cb.copy(buf, pos); pos += cb.length;
    buf[pos++] = M_BYTE;
    prev[0] = c256;
  }

  cc.bytes.copy(buf, pos, cc.offsets[charIdx], cc.offsets[charIdx] + cc.lengths[charIdx]);
  pos += cc.lengths[charIdx];
  return pos;
}

function writeGrayscale(
  buf: Buffer,
  pos: number,
  _r: number,
  _g: number,
  _b: number,
  luma: number,
  cc: CharsetCache,
  invert: boolean,
  prev: Int32Array,
): number {
  const charIdx = cc.lookup[invert ? 255 - luma : luma];
  const gray = grayTable[luma];

  if (gray !== prev[0]) {
    ESC_38_5.copy(buf, pos);
    pos += ESC_38_5.length;
    const gb = numBytes[gray];
    gb.copy(buf, pos); pos += gb.length;
    buf[pos++] = M_BYTE;
    prev[0] = gray;
  }

  cc.bytes.copy(buf, pos, cc.offsets[charIdx], cc.offsets[charIdx] + cc.lengths[charIdx]);
  pos += cc.lengths[charIdx];
  return pos;
}

function writeNone(
  buf: Buffer,
  pos: number,
  _r: number,
  _g: number,
  _b: number,
  luma: number,
  cc: CharsetCache,
  invert: boolean,
  _prev: Int32Array,
): number {
  const charIdx = cc.lookup[invert ? 255 - luma : luma];
  cc.bytes.copy(buf, pos, cc.offsets[charIdx], cc.offsets[charIdx] + cc.lengths[charIdx]);
  pos += cc.lengths[charIdx];
  return pos;
}

const writerMap: Record<ConvertOptions['colorMode'], PixelWriter> = {
  truecolor: writeTruecolor,
  '256': write256,
  grayscale: writeGrayscale,
  none: writeNone,
};

// ─── Main conversion function ────────────────────────────────────────────────

/**
 * Convert a raw RGB24 buffer to a pre-rendered ANSI frame Buffer.
 * All color adjustments are done inline — no sharp dependency.
 * Color mode switch is extracted outside the pixel loop.
 */
export function convertFrame(
  rgbBuffer: Buffer,
  options: ConvertOptions,
): Buffer {
  const { width, height, charset, colorMode, invert, brightness, saturation, contrast } = options;

  const cc = getCharsetCache(charset);
  const writer = writerMap[colorMode];

  // Pre-allocate output buffer (worst case: ~25 bytes per pixel + newlines + reset)
  const maxBytesPerPixel = 30; // \x1b[38;2;255;255;255m + 4-byte char
  const outSize = width * height * maxBytesPerPixel + height + RESET_SEQ.length;
  const buf = Buffer.allocUnsafe(outSize);

  const needsAdjust = brightness !== 1.0 || saturation !== 1.0 || contrast !== 1.0;

  // Per-row color state for RLE
  // For truecolor: prev[0]=r, prev[1]=g, prev[2]=b
  // For 256/grayscale: prev[0]=colorIndex
  const prev = new Int32Array(3);

  let pos = 0;

  for (let y = 0; y < height; y++) {
    if (y > 0) {
      buf[pos++] = NEWLINE;
    }
    const rowOffset = y * width * 3;
    // Reset color state per row
    prev[0] = -1;
    prev[1] = -1;
    prev[2] = -1;

    for (let x = 0; x < width; x++) {
      const off = rowOffset + x * 3;
      let r = rgbBuffer[off];
      let g = rgbBuffer[off + 1];
      let b = rgbBuffer[off + 2];

      if (needsAdjust) {
        // Brightness: multiply
        r = r * brightness;
        g = g * brightness;
        b = b * brightness;

        // Contrast: (val - 128) * contrast + 128
        if (contrast !== 1.0) {
          r = (r - 128) * contrast + 128;
          g = (g - 128) * contrast + 128;
          b = (b - 128) * contrast + 128;
        }

        // Saturation: interpolate toward luminance
        if (saturation !== 1.0) {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          r = lum + (r - lum) * saturation;
          g = lum + (g - lum) * saturation;
          b = lum + (b - lum) * saturation;
        }

        r = clampByte(r);
        g = clampByte(g);
        b = clampByte(b);
      }

      // Luminance
      const luma = (0.299 * r + 0.587 * g + 0.114 * b) | 0;

      pos = writer(buf, pos, r, g, b, luma, cc, invert, prev);
    }
  }

  // Append reset sequence
  RESET_SEQ.copy(buf, pos);
  pos += RESET_SEQ.length;

  // Return only the written portion
  return buf.subarray(0, pos);
}
