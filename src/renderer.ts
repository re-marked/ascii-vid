export interface RendererOptions {
  fps: number;
  sourceFps: number;
  loop: boolean;
  syncOutput: boolean;
  totalFrames: number;
}

/**
 * Frame source interface for streaming playback.
 * Frames can be Buffer (new optimized path) or string (cached/legacy).
 */
export interface FrameSource {
  /** Get frame at index. Returns null if not yet available. */
  getFrame(index: number): Buffer | string | null;
  /** Number of source frames decoded so far. */
  frameCount(): number;
  /** Whether all frames have been decoded/loaded. */
  isComplete(): boolean;
}

/** Wrap a pre-loaded array (from cache) into a FrameSource. */
export class ArrayFrameSource implements FrameSource {
  constructor(private frames: (Buffer | string)[]) {}
  getFrame(index: number): Buffer | string | null {
    return index < this.frames.length ? this.frames[index] : null;
  }
  frameCount(): number {
    return this.frames.length;
  }
  isComplete(): boolean {
    return true;
  }
}

const BEGIN_SYNC = '\x1b[?2026h';
const END_SYNC = '\x1b[?2026l';
const CURSOR_HOME = '\x1b[H';
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const ALT_SCREEN_ON = '\x1b[?1049h';
const ALT_SCREEN_OFF = '\x1b[?1049l';
const CLEAR_SCREEN = '\x1b[2J';
const RESET = '\x1b[0m';

const CURSOR_HOME_BUF = Buffer.from(CURSOR_HOME);
const BEGIN_SYNC_BUF = Buffer.from(BEGIN_SYNC);
const END_SYNC_BUF = Buffer.from(END_SYNC);
const BUFFERING_MSG = Buffer.from(CURSOR_HOME + CLEAR_SCREEN + 'Buffering...');

export class Renderer {
  private running = false;
  private frameIntervalNs: bigint;
  private waitBuffer: Int32Array;

  constructor(private options: RendererOptions) {
    this.frameIntervalNs = BigInt(
      Math.round(1_000_000_000 / options.fps),
    );
    // Dummy SharedArrayBuffer for Atomics.wait()-based sleep
    this.waitBuffer = new Int32Array(new SharedArrayBuffer(4));
  }

  /** Enter alternate screen, hide cursor, clear. */
  setup(): void {
    process.stdout.write(ALT_SCREEN_ON + HIDE_CURSOR + CLEAR_SCREEN);

    // Listen for quit keys
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', (key: Buffer) => {
        // q, Q, Ctrl+C, Escape
        if (
          key[0] === 0x71 ||
          key[0] === 0x51 ||
          key[0] === 0x03 ||
          key[0] === 0x1b
        ) {
          this.stop();
        }
      });
    }
  }

  /** Restore terminal state. */
  cleanup(): void {
    process.stdout.write(RESET + SHOW_CURSOR + ALT_SCREEN_OFF);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
  }

  /**
   * Play frames from a FrameSource with frame interpolation.
   * Supports streaming: if a frame isn't ready yet, we pause briefly.
   */
  async play(source: FrameSource): Promise<void> {
    this.running = true;
    const { syncOutput, loop, fps, sourceFps } = this.options;

    do {
      // For streaming, we might not know total frames yet — use source.frameCount()
      const waitForComplete = !source.isComplete();
      const playStart = process.hrtime.bigint();
      let displayIdx = 0;

      while (this.running) {
        const totalSourceFrames = source.frameCount();
        if (totalSourceFrames === 0) {
          // No frames yet, wait a bit
          Atomics.wait(this.waitBuffer, 0, 0, 16);
          continue;
        }

        // Calculate total display frames based on current knowledge
        const totalDurationS = totalSourceFrames / sourceFps;
        const totalDisplayFrames = Math.ceil(totalDurationS * fps);

        // If we've finished all display frames and source is complete, done with this pass
        if (displayIdx >= totalDisplayFrames && source.isComplete()) {
          break;
        }

        // If source is still streaming and we'd go past what we know, wait
        if (displayIdx >= totalDisplayFrames && !source.isComplete()) {
          Atomics.wait(this.waitBuffer, 0, 0, 8);
          continue;
        }

        // Map display frame to source frame
        const progress = displayIdx / totalDisplayFrames;
        const sourceIdx = Math.min(
          Math.floor(progress * totalSourceFrames),
          totalSourceFrames - 1,
        );

        const frame = source.getFrame(sourceIdx);
        if (frame === null) {
          // Frame not yet converted — show buffering indicator and wait
          process.stdout.write(BUFFERING_MSG);
          Atomics.wait(this.waitBuffer, 0, 0, 16);
          continue;
        }

        const expectedTime =
          playStart + BigInt(displayIdx) * this.frameIntervalNs;

        // Write frame
        if (syncOutput) {
          if (Buffer.isBuffer(frame)) {
            const out = Buffer.allocUnsafe(
              BEGIN_SYNC_BUF.length + CURSOR_HOME_BUF.length + frame.length + END_SYNC_BUF.length,
            );
            let p = 0;
            BEGIN_SYNC_BUF.copy(out, p); p += BEGIN_SYNC_BUF.length;
            CURSOR_HOME_BUF.copy(out, p); p += CURSOR_HOME_BUF.length;
            frame.copy(out, p); p += frame.length;
            END_SYNC_BUF.copy(out, p);
            process.stdout.write(out);
          } else {
            process.stdout.write(BEGIN_SYNC + CURSOR_HOME + frame + END_SYNC);
          }
        } else {
          if (Buffer.isBuffer(frame)) {
            const out = Buffer.allocUnsafe(CURSOR_HOME_BUF.length + frame.length);
            CURSOR_HOME_BUF.copy(out, 0);
            frame.copy(out, CURSOR_HOME_BUF.length);
            process.stdout.write(out);
          } else {
            process.stdout.write(CURSOR_HOME + frame);
          }
        }

        displayIdx++;

        // Precise wait until next frame time
        this.preciseWait(expectedTime + this.frameIntervalNs);
      }
    } while (loop && this.running);
  }

  stop(): void {
    this.running = false;
  }

  /**
   * Hybrid wait: Atomics.wait() for bulk sleep, then busy-wait for
   * sub-millisecond precision.
   */
  private preciseWait(targetNs: bigint): void {
    while (this.running) {
      const remainingNs = targetNs - process.hrtime.bigint();
      if (remainingNs <= 0n) return;

      if (remainingNs > 2_000_000n) {
        // Sleep for (remaining - 2ms) using Atomics.wait timeout
        const sleepMs = Number(remainingNs / 1_000_000n) - 2;
        if (sleepMs > 0) {
          Atomics.wait(this.waitBuffer, 0, 0, sleepMs);
        }
      } else {
        // Busy-wait for final 2ms
        while (process.hrtime.bigint() < targetNs) {
          /* spin */
        }
        return;
      }
    }
  }
}
