import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import ffmpegPath from 'ffmpeg-static';

export interface VideoInfo {
  width: number;
  height: number;
  fps: number;
  duration: number;
  frameCount: number;
  codec: string;
}

/**
 * Probe video metadata using ffmpeg -i (parses stderr).
 */
export async function probeVideo(filePath: string): Promise<VideoInfo> {
  const ffmpeg = getFfmpegPath();

  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, ['-i', filePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderr = '';
    proc.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('close', () => {
      try {
        const info = parseFFmpegOutput(stderr);
        resolve(info);
      } catch (e) {
        reject(
          new Error(
            `Failed to probe video: ${e instanceof Error ? e.message : e}`,
          ),
        );
      }
    });

    proc.on('error', (err) => {
      reject(new Error(`ffmpeg not found: ${err.message}`));
    });
  });
}

function parseFFmpegOutput(stderr: string): VideoInfo {
  // Parse duration: "Duration: 00:01:23.45,"
  const durMatch = stderr.match(
    /Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/,
  );
  let duration = 0;
  if (durMatch) {
    duration =
      parseInt(durMatch[1]) * 3600 +
      parseInt(durMatch[2]) * 60 +
      parseInt(durMatch[3]) +
      parseInt(durMatch[4]) / 100;
  }

  // Parse video stream: "Stream #0:0...: Video: h264 ..., 1920x1080 ..., 30 fps"
  const streamMatch = stderr.match(
    /Stream\s+#\d+:\d+.*Video:\s+(\w+).*?,\s*(\d+)x(\d+)/,
  );
  if (!streamMatch) {
    throw new Error('No video stream found in file.');
  }

  const codec = streamMatch[1];
  const width = parseInt(streamMatch[2]);
  const height = parseInt(streamMatch[3]);

  // Parse fps: "30 fps" or "29.97 fps" or "30 tbr"
  let fps = 30;
  const fpsMatch = stderr.match(/(\d+(?:\.\d+)?)\s+fps/);
  if (fpsMatch) {
    fps = parseFloat(fpsMatch[1]);
  } else {
    const tbrMatch = stderr.match(/(\d+(?:\.\d+)?)\s+tbr/);
    if (tbrMatch) fps = parseFloat(tbrMatch[1]);
  }

  const frameCount = Math.ceil(fps * duration);

  return { width, height, fps, duration, frameCount, codec };
}

/**
 * Spawn ffmpeg to decode video into raw RGB24 frames piped to stdout.
 * ffmpeg also handles resize to target dimensions.
 */
export function createFrameStream(
  filePath: string,
  outputWidth: number,
  outputHeight: number,
): { process: ChildProcess; stream: Readable; frameSize: number } {
  const ffmpeg = getFfmpegPath();
  const frameSize = outputWidth * outputHeight * 3;

  const proc = spawn(
    ffmpeg,
    [
      '-i',
      filePath,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-s',
      `${outputWidth}x${outputHeight}`,
      '-an',
      '-v',
      'quiet',
      'pipe:1',
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  return {
    process: proc,
    stream: proc.stdout!,
    frameSize,
  };
}

function getFfmpegPath(): string {
  if (ffmpegPath) return ffmpegPath as unknown as string;
  // Fallback: try system ffmpeg
  return 'ffmpeg';
}
