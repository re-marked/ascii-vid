export const CHARSETS: Record<string, string> = {
  standard: ' .:-=+*#%@',
  detailed: " .'`:;clodxkO0KXNWM",
  blocks: ' ░▒▓█',
  extended:
    " .'^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$",
  ascii: ' .:-=+*#%@',
  minimal: ' .oO@',
  dense:
    " .'`^\",:;Il!i~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$█",
};

export const DEFAULT_CHARSET = 'extended';

/**
 * Build a Uint8Array[256] lookup table that maps brightness (0-255)
 * to a character index in the charset. O(1) per-pixel lookup.
 * Uses bit-shift instead of floating-point division.
 */
export function buildCharLookup(charsetLength: number): Uint8Array {
  const lookup = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let idx = (i * charsetLength) >>> 8;
    if (idx >= charsetLength) idx = charsetLength - 1;
    lookup[i] = idx;
  }
  return lookup;
}

/**
 * Pre-compute a table mapping charset index -> UTF-8 byte sequence.
 * Returns { bytes: Buffer, offsets: Uint32Array, lengths: Uint8Array }
 * so the converter can write char bytes directly without string indexing.
 */
export function buildCharCodeTable(charset: string): {
  bytes: Buffer;
  offsets: Uint32Array;
  lengths: Uint8Array;
} {
  const bufs: Buffer[] = [];
  const offsets = new Uint32Array(charset.length);
  const lengths = new Uint8Array(charset.length);
  let totalLen = 0;

  for (let i = 0; i < charset.length; i++) {
    const charBuf = Buffer.from(charset[i], 'utf8');
    offsets[i] = totalLen;
    lengths[i] = charBuf.length;
    bufs.push(charBuf);
    totalLen += charBuf.length;
  }

  const bytes = Buffer.concat(bufs, totalLen);
  return { bytes, offsets, lengths };
}

/**
 * Resolve a charset from a built-in name or treat the input as a custom
 * character string.
 */
export function resolveCharset(input: string): string {
  if (CHARSETS[input]) return CHARSETS[input];
  if (input.length >= 2) return input;
  throw new Error(
    `Unknown charset "${input}". Available: ${Object.keys(CHARSETS).join(', ')} or provide a custom string (min 2 chars).`,
  );
}
