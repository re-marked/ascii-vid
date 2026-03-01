#!/usr/bin/env node

import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

import { parseArgs } from './config.js';
import { isYouTubeUrl, downloadYouTube } from './youtube.js';
import { probeVideo, createFrameStream } from './decoder.js';
import { Renderer, ArrayFrameSource, type FrameSource } from './renderer.js';
import {
  buildCacheKey,
  loadCache,
  saveCache,
  clearCache,
  type CacheMetadata,
} from './cache.js';
import type { ConvertOptions } from './converter.js';
import type { WorkerMessage, WorkerResult } from './worker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Streaming Frame Source ──────────────────────────────────────────────────

class StreamingFrameSource implements FrameSource {
  private frames: (Buffer | null)[] = [];
  private _frameCount = 0;
  private _complete = false;

  setFrame(index: number, frame: Buffer): void {
    this.frames[index] = frame;
    // Track highest contiguous frame count for accurate playback
    if (index >= this._frameCount) {
      this._frameCount = index + 1;
    }
  }

  getFrame(index: number): Buffer | null {
    return index < this.frames.length ? (this.frames[index] ?? null) : null;
  }

  frameCount(): number {
    return this._frameCount;
  }

  setComplete(): void {
    this._complete = true;
  }

  isComplete(): boolean {
    return this._complete;
  }

  /** Get all frames as Buffer[] for caching. */
  toArray(): Buffer[] {
    const result: Buffer[] = [];
    for (let i = 0; i < this._frameCount; i++) {
      const f = this.frames[i];
      if (f) result.push(f);
    }
    return result;
  }
}

// ─── Worker Pool ────────────────────────────────────────────────────────────

class WorkerPool {
  private workers: Worker[] = [];
  private available: Worker[] = [];
  private queue: Array<{
    resolve: (buf: Buffer) => void;
    frameIndex: number;
    rgbBuffer: Buffer;
  }> = [];

  constructor(count: number, workerPath: string, options: ConvertOptions) {
    for (let i = 0; i < count; i++) {
      const w = new Worker(workerPath);
      // Send options once on init
      w.postMessage({ type: 'init', options } satisfies WorkerMessage);
      this.workers.push(w);
      this.available.push(w);
    }
  }

  convertFrame(
    frameIndex: number,
    rgbBuffer: Buffer,
  ): Promise<Buffer> {
    return new Promise((resolve) => {
      const worker = this.available.pop();
      if (worker) {
        this.dispatch(worker, frameIndex, rgbBuffer, resolve);
      } else {
        this.queue.push({ resolve, frameIndex, rgbBuffer });
      }
    });
  }

  private dispatch(
    worker: Worker,
    frameIndex: number,
    rgbBuffer: Buffer,
    resolve: (buf: Buffer) => void,
  ): void {
    worker.once('message', (result: WorkerResult) => {
      this.available.push(worker);
      resolve(Buffer.from(result.frameData));

      // Process next queued item
      const next = this.queue.shift();
      if (next) {
        const nextWorker = this.available.pop()!;
        this.dispatch(nextWorker, next.frameIndex, next.rgbBuffer, next.resolve);
      }
    });

    const msg: WorkerMessage = {
      type: 'convert',
      frameIndex,
      rgbBuffer,
    };
    // Transfer buffer to avoid copy
    worker.postMessage(msg, [rgbBuffer.buffer as ArrayBuffer]);
  }

  async terminate(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}

// ─── Frame Accumulator ──────────────────────────────────────────────────────

class FrameAccumulator {
  private chunks: Buffer[] = [];
  private totalLength = 0;
  private consumed = 0;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.totalLength += chunk.length;
  }

  available(): number {
    return this.totalLength - this.consumed;
  }

  extractFrame(frameSize: number): Buffer | null {
    if (this.available() < frameSize) return null;

    // Consolidate if needed
    if (this.chunks.length > 1) {
      const combined = Buffer.concat(this.chunks);
      this.chunks = [combined];
      this.totalLength = combined.length;
    }

    const buf = this.chunks[0];

    // Single allocUnsafe + copy instead of Buffer.from(buf.buffer, ...) + Buffer.from(frame)
    const frame = Buffer.allocUnsafe(frameSize);
    buf.copy(frame, 0, this.consumed, this.consumed + frameSize);
    this.consumed += frameSize;

    // Compact when we've consumed over 1MB
    if (this.consumed > 1_048_576) {
      const remaining = buf.subarray(this.consumed);
      this.chunks = [Buffer.from(remaining)];
      this.totalLength = remaining.length;
      this.consumed = 0;
    }

    return frame;
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const config = parseArgs(process.argv);

  // Handle --clear-cache
  if (config.clearCache) {
    const deleted = clearCache();
    console.log(`Cleared ${deleted} cached file(s).`);
    process.exit(0);
  }

  if (!config.input) {
    console.error(
      'Error: No input specified. Usage: ascii-vid <file-or-url> [options]',
    );
    process.exit(1);
  }

  // Step 1: Resolve input source
  let filePath = config.input;
  let cacheInput = config.input;

  if (isYouTubeUrl(filePath)) {
    console.log('Downloading from YouTube...');
    filePath = await downloadYouTube(filePath, (line) => {
      process.stdout.write(`\r${line.slice(0, (process.stdout.columns || 80) - 1)}`);
    });
    console.log('\nDownload complete.');
  } else {
    // Resolve absolute path for local files
    filePath = path.resolve(filePath);
    cacheInput = filePath;
    if (!fs.existsSync(filePath)) {
      console.error(`Error: File not found: ${filePath}`);
      process.exit(1);
    }
  }

  // Step 2: Probe video
  console.log('Probing video...');
  const videoInfo = await probeVideo(filePath);
  console.log(
    `Video: ${videoInfo.width}x${videoInfo.height} @ ${videoInfo.fps.toFixed(1)}fps, ` +
      `${videoInfo.duration.toFixed(1)}s (~${videoInfo.frameCount} frames), codec: ${videoInfo.codec}`,
  );

  // Step 3: Calculate output dimensions
  const termRows = process.stdout.rows || 24;
  const termCols = process.stdout.columns || 80;
  const userSetWidth = process.argv.some((a) => a.startsWith('--width'));
  const userSetHeight = process.argv.some((a) => a.startsWith('--height'));
  const maxW = userSetWidth ? config.width : termCols;
  const maxH = userSetHeight ? (config.height || termRows - 1) : termRows - 1;
  const videoAspect = videoInfo.width / videoInfo.height;

  let outputWidth = maxW;
  let outputHeight = Math.round(outputWidth / videoAspect / 2);

  if (outputHeight > maxH) {
    outputHeight = maxH;
    outputWidth = Math.round(outputHeight * videoAspect * 2);
    if (outputWidth > maxW) outputWidth = maxW;
  }

  console.log(
    `Output: ${outputWidth}x${outputHeight} chars, ${config.fps}fps, charset: "${config.charset.length}" chars, color: ${config.colorMode}`,
  );

  // Step 4: Check render cache
  const cacheKey = buildCacheKey({
    input: cacheInput,
    width: outputWidth,
    height: outputHeight,
    charset: config.charset,
    colorMode: config.colorMode,
    saturation: config.saturation,
    brightness: config.brightness,
    contrast: config.contrast,
    invert: config.invert,
  });

  let cachedFrames: Buffer[] | null = null;

  if (!config.noCache) {
    console.log('Checking render cache...');
    cachedFrames = loadCache(cacheKey);
    if (cachedFrames) {
      console.log(
        `Cache hit! Loaded ${cachedFrames.length} pre-rendered frames.`,
      );
    }
  }

  // Step 5: Play — either from cache or with streaming decode
  const renderer = new Renderer({
    fps: config.fps,
    sourceFps: videoInfo.fps,
    loop: config.loop,
    syncOutput: config.syncOutput,
    totalFrames: cachedFrames?.length ?? videoInfo.frameCount,
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    renderer.cleanup();
    if (isYouTubeUrl(config.input)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        /* ignore */
      }
    }
  };

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  if (cachedFrames) {
    // Fast path: play from cache
    console.log(
      `Playing ${cachedFrames.length} frames at ${config.fps}fps. Press q or Esc to quit.`,
    );
    renderer.setup();
    await renderer.play(new ArrayFrameSource(cachedFrames));
    cleanup();
    return;
  }

  // Step 6: Streaming decode + convert + play
  const convertOptions: ConvertOptions = {
    width: outputWidth,
    height: outputHeight,
    charset: config.charset,
    colorMode: config.colorMode,
    invert: config.invert,
    brightness: config.brightness,
    saturation: config.saturation,
    contrast: config.contrast,
  };

  const frameSource = new StreamingFrameSource();
  const BUFFER_THRESHOLD = 60; // Start playback after this many frames

  // Start decode+convert pipeline
  const pipelineDone = decodeAndConvert(
    filePath,
    outputWidth,
    outputHeight,
    videoInfo.frameCount,
    config,
    convertOptions,
    frameSource,
  );

  // Wait until we have enough frames buffered to start playback
  console.log('Buffering...');
  await waitForFrames(frameSource, BUFFER_THRESHOLD);

  const availableFrames = frameSource.frameCount();
  console.log(
    `Buffered ${availableFrames} frames. Starting playback at ${config.fps}fps. Press q or Esc to quit.`,
  );

  renderer.setup();

  // Play and convert in parallel
  const [playResult] = await Promise.allSettled([
    renderer.play(frameSource),
    pipelineDone,
  ]);

  cleanup();

  // After playback, wait for pipeline to finish for caching
  await pipelineDone.catch(() => {});

  // Save to cache if requested
  if (config.save && frameSource.frameCount() > 0) {
    console.log('Saving to render cache...');
    const metadata: CacheMetadata = {
      input: cacheInput,
      width: outputWidth,
      height: outputHeight,
      fps: config.fps,
      frameCount: frameSource.frameCount(),
      charset: config.charset,
      colorMode: config.colorMode,
      createdAt: new Date().toISOString(),
    };
    try {
      saveCache(cacheKey, frameSource.toArray(), metadata);
      console.log('Cached for instant replay.');
    } catch (e) {
      console.warn(
        `Warning: Failed to save cache: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function waitForFrames(
  source: StreamingFrameSource,
  count: number,
): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (source.frameCount() >= count || source.isComplete()) {
        resolve();
        return;
      }
      setTimeout(check, 16);
    };
    check();
  });
}

// ─── Decode + Convert Pipeline ──────────────────────────────────────────────

async function decodeAndConvert(
  filePath: string,
  outputWidth: number,
  outputHeight: number,
  estimatedFrameCount: number,
  config: ReturnType<typeof parseArgs>,
  convertOptions: ConvertOptions,
  frameSource: StreamingFrameSource,
): Promise<void> {
  const workerPath = path.join(__dirname, 'worker.js');
  const pool = new WorkerPool(config.workers, workerPath, convertOptions);

  const { stream, frameSize, process: ffmpegProc } = createFrameStream(
    filePath,
    outputWidth,
    outputHeight,
  );

  const promises: Array<Promise<void>> = [];
  const accumulator = new FrameAccumulator();
  let framesDecoded = 0;
  let framesConverted = 0;
  const startTime = performance.now();

  // Read raw frames from ffmpeg
  stream.on('data', (chunk: Buffer) => {
    accumulator.push(chunk);

    let frameBuffer: Buffer | null;
    while ((frameBuffer = accumulator.extractFrame(frameSize)) !== null) {
      const idx = framesDecoded++;
      const promise = pool
        .convertFrame(idx, frameBuffer)
        .then((frameData) => {
          frameSource.setFrame(idx, frameData);
          framesConverted++;

          // Progress indicator (only print occasionally to avoid stdout spam during playback)
          if (framesConverted % 50 === 0 || framesConverted === estimatedFrameCount) {
            const elapsed = (performance.now() - startTime) / 1000;
            const fps = framesConverted / elapsed;
            const pct =
              estimatedFrameCount > 0
                ? ((framesConverted / estimatedFrameCount) * 100).toFixed(1)
                : '?';

            // Write to stderr so it doesn't interfere with playback on stdout
            process.stderr.write(
              `\rPre-rendering: ${pct}% (${framesConverted}/${estimatedFrameCount}) | ${fps.toFixed(0)} frames/s`,
            );
          }
        });
      promises.push(promise);
    }
  });

  // Wait for ffmpeg to finish
  await new Promise<void>((resolve, reject) => {
    stream.on('end', resolve);
    stream.on('error', reject);
    ffmpegProc.on('error', reject);
  });

  // Wait for all conversions to complete
  await Promise.all(promises);
  await pool.terminate();

  frameSource.setComplete();

  process.stderr.write(
    `\rPre-rendering complete! ${framesConverted} frames in ${((performance.now() - startTime) / 1000).toFixed(1)}s\n`,
  );
}

// ─── Run ────────────────────────────────────────────────────────────────────

main().catch((err) => {
  // Restore terminal if error occurs
  process.stdout.write('\x1b[?25h\x1b[?1049l\x1b[0m');
  console.error('Error:', err.message || err);
  process.exit(1);
});
