import { Command } from 'commander';
import os from 'node:os';
import { resolveCharset, DEFAULT_CHARSET } from './characters.js';

export interface AsciiVidConfig {
  input: string;
  fps: number;
  width: number;
  height: number;
  scale: number;
  charset: string;
  color: boolean;
  colorMode: 'truecolor' | '256' | 'grayscale' | 'none';
  saturation: number;
  brightness: number;
  contrast: number;
  invert: boolean;
  loop: boolean;
  workers: number;
  syncOutput: boolean;
  save: boolean;
  noCache: boolean;
  clearCache: boolean;
}

export function parseArgs(argv: string[]): AsciiVidConfig {
  const program = new Command();

  program
    .name('ascii-vid')
    .description('High-performance terminal ASCII video player')
    .version('1.0.0')
    .argument('<input>', 'Video file path or YouTube URL')
    .option('--fps <n>', 'Target playback FPS (1-240)', '30')
    .option('--width <n>', 'Output width in columns (default: terminal width)')
    .option('--height <n>', 'Output height in rows (default: auto from aspect ratio)')
    .option('--scale <n>', 'Resolution multiplier', '1')
    .option('--chars <set>', 'Character set name or custom string', DEFAULT_CHARSET)
    .option('--color', 'Enable color output (default)', true)
    .option('--no-color', 'Disable color output')
    .option(
      '--color-mode <mode>',
      'Color mode: truecolor, 256, grayscale, none',
      'truecolor',
    )
    .option('--saturation <n>', 'Color saturation multiplier', '1.5')
    .option('--brightness <n>', 'Brightness multiplier', '1.2')
    .option('--contrast <n>', 'Contrast multiplier', '1.0')
    .option('--invert', 'Invert brightness mapping', false)
    .option('--loop', 'Loop playback', false)
    .option('--workers <n>', 'Worker thread count', String(Math.max(1, Math.ceil(os.cpus().length / 2))))
    .option('--sync-output', 'Use synchronized output escape sequences', true)
    .option('--no-sync-output', 'Disable synchronized output')
    .option('--save', 'Save rendered frames to disk cache (default)', true)
    .option('--no-save', 'Skip saving to disk cache')
    .option('--no-cache', 'Skip cache lookup, force re-render', false)
    .option('--clear-cache', 'Delete all cached renders and exit', false);

  program.parse(argv);
  const opts = program.opts();
  const input = program.args[0] ?? '';

  const termCols = process.stdout.columns || 80;
  const termRows = process.stdout.rows || 24;

  const fps = clamp(parseInt(opts.fps, 10) || 30, 1, 240);
  const scale = Math.max(0.1, parseFloat(opts.scale) || 1);
  const width = opts.width ? parseInt(opts.width, 10) : termCols;
  const height = opts.height ? parseInt(opts.height, 10) : 0; // 0 = auto
  const workers = clamp(parseInt(opts.workers, 10) || 2, 1, 16);
  const saturation = clamp(parseFloat(opts.saturation) || 1.5, 0, 5);
  const brightness = clamp(parseFloat(opts.brightness) || 1.2, 0, 5);
  const contrast = clamp(parseFloat(opts.contrast) || 1.0, 0, 5);

  let colorMode = opts.colorMode as AsciiVidConfig['colorMode'];
  if (!['truecolor', '256', 'grayscale', 'none'].includes(colorMode)) {
    colorMode = 'truecolor';
  }
  if (!opts.color) colorMode = 'none';

  return {
    input,
    fps,
    width: Math.round(width * scale),
    height: height > 0 ? Math.round(height) : 0,
    scale,
    charset: resolveCharset(opts.chars),
    color: opts.color,
    colorMode,
    saturation,
    brightness,
    contrast,
    invert: !!opts.invert,
    loop: !!opts.loop,
    workers,
    syncOutput: opts.syncOutput,
    save: opts.save,
    noCache: !!opts.noCache,
    clearCache: !!opts.clearCache,
  };
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}
