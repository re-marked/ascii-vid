import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const YT_REGEX =
  /^(https?:\/\/)?(www\.)?(youtube\.com\/(watch|shorts|embed|live)|youtu\.be\/)/;

export function isYouTubeUrl(input: string): boolean {
  return YT_REGEX.test(input);
}

export async function downloadYouTube(
  url: string,
  onProgress?: (line: string) => void,
): Promise<string> {
  const { YtDlp } = await import('ytdlp-nodejs');
  const ytdlp = new YtDlp();

  // Ensure yt-dlp binary is available
  await ytdlp.checkInstallationAsync();

  const tmpDir = path.join(os.tmpdir(), 'ascii-vid');
  fs.mkdirSync(tmpDir, { recursive: true });

  const outputName = `ascii-vid-${Date.now()}`;
  const outputPath = path.join(tmpDir, `${outputName}.mp4`);

  // Use raw yt-dlp spawn to avoid format merge issues.
  // Download best single-file format (no post-processing merge needed).
  const binaryPath = ytdlp.binaryPath;

  return new Promise<string>((resolve, reject) => {
    const proc = spawn(binaryPath, [
      url,
      '-f', 'best[ext=mp4]/best',
      '-o', outputPath,
      '--no-playlist',
      '--newline',
      '--no-warnings',
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    proc.stdout.on('data', (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (onProgress && line) onProgress(line);
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (onProgress && line) onProgress(line);
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        // Check if file was downloaded anyway (some warnings cause non-zero exit)
        const files = fs.readdirSync(tmpDir).filter((f) => f.startsWith(outputName));
        if (files.length > 0) {
          resolve(path.join(tmpDir, files[0]));
          return;
        }
        reject(new Error(`yt-dlp exited with code ${code}`));
        return;
      }

      // Find downloaded file (extension might differ)
      const files = fs.readdirSync(tmpDir).filter((f) => f.startsWith(outputName));
      if (files.length === 0) {
        reject(new Error('YouTube download failed — no output file found.'));
        return;
      }
      resolve(path.join(tmpDir, files[0]));
    });

    proc.on('error', (err) => {
      reject(new Error(`Failed to spawn yt-dlp: ${err.message}`));
    });
  });
}
