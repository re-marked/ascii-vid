import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

const CACHE_DIR = path.join(os.homedir(), '.ascii-vid', 'cache');

export interface CacheMetadata {
  input: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  charset: string;
  colorMode: string;
  createdAt: string;
}

/**
 * Build a deterministic cache key from render settings.
 * Any change in settings that affects the rendered output produces a different key.
 */
export function buildCacheKey(params: {
  input: string;
  width: number;
  height: number;
  charset: string;
  colorMode: string;
  saturation: number;
  brightness: number;
  contrast: number;
  invert: boolean;
}): string {
  const raw = [
    params.input,
    params.width,
    params.height,
    params.charset,
    params.colorMode,
    params.saturation,
    params.brightness,
    params.contrast,
    params.invert,
  ].join('|');

  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/**
 * Save pre-rendered frames to the disk cache.
 * Accepts Buffer[] (optimized path) or string[] (legacy).
 * Format: gzip-compressed binary with 4-byte length prefix per frame.
 */
export function saveCache(
  cacheKey: string,
  frames: (Buffer | string)[],
  metadata: CacheMetadata,
): void {
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // Convert to buffers and compute total size
  const frameBufs: Buffer[] = new Array(frames.length);
  let totalSize = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    frameBufs[i] = Buffer.isBuffer(f) ? f : Buffer.from(f, 'utf8');
    totalSize += 4 + frameBufs[i].length;
  }

  // Build binary: [4-byte frame-length][frame bytes] repeated
  const binary = Buffer.allocUnsafe(totalSize);
  let offset = 0;

  for (const buf of frameBufs) {
    binary.writeUInt32LE(buf.length, offset);
    offset += 4;
    buf.copy(binary, offset);
    offset += buf.length;
  }

  const compressed = gzipSync(binary, { level: 6 });

  const dataPath = path.join(CACHE_DIR, `${cacheKey}.bin.gz`);
  const metaPath = path.join(CACHE_DIR, `${cacheKey}.json`);

  fs.writeFileSync(dataPath, compressed);
  fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2));
}

/**
 * Load pre-rendered frames from the disk cache.
 * Returns Buffer[] for zero-copy playback, or null on cache miss.
 */
export function loadCache(cacheKey: string): Buffer[] | null {
  const dataPath = path.join(CACHE_DIR, `${cacheKey}.bin.gz`);
  if (!fs.existsSync(dataPath)) return null;

  try {
    const compressed = fs.readFileSync(dataPath);
    const binary = gunzipSync(compressed);

    const frames: Buffer[] = [];
    let offset = 0;

    while (offset < binary.length) {
      if (offset + 4 > binary.length) break;
      const len = binary.readUInt32LE(offset);
      offset += 4;
      if (offset + len > binary.length) break;
      // Slice out a view — no copy needed since binary stays alive
      frames.push(binary.subarray(offset, offset + len));
      offset += len;
    }

    return frames;
  } catch {
    // Corrupted cache — remove and return miss
    try {
      fs.unlinkSync(dataPath);
    } catch { /* ignore */ }
    return null;
  }
}

/**
 * Delete all cached renders.
 */
export function clearCache(): number {
  if (!fs.existsSync(CACHE_DIR)) return 0;

  const files = fs.readdirSync(CACHE_DIR);
  for (const file of files) {
    fs.unlinkSync(path.join(CACHE_DIR, file));
  }
  return files.length;
}

/**
 * Get cache directory size info.
 */
export function getCacheInfo(): { files: number; sizeBytes: number } {
  if (!fs.existsSync(CACHE_DIR)) return { files: 0, sizeBytes: 0 };

  const files = fs.readdirSync(CACHE_DIR).filter((f) => f.endsWith('.bin.gz'));
  let sizeBytes = 0;
  for (const f of files) {
    sizeBytes += fs.statSync(path.join(CACHE_DIR, f)).size;
  }
  return { files: files.length, sizeBytes };
}
