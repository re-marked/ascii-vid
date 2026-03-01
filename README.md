# ascii-vid

High-performance terminal ASCII video player with YouTube support. Plays any video file or YouTube URL directly in your terminal as colored ASCII art.

```
ascii-vid video.mp4
ascii-vid "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
```

## Features

- **Truecolor, 256-color, grayscale, or plain ASCII** output
- **YouTube support** — paste a URL and it downloads + plays automatically
- **Streaming playback** — starts playing within seconds, doesn't wait for full pre-render
- **Multi-threaded rendering** — worker pool for parallel frame conversion
- **Render caching** — pre-rendered frames are compressed and saved to disk for instant replay
- **Frame-accurate timing** — hybrid Atomics.wait + busy-wait for sub-ms precision
- **Synchronized output** — uses terminal sync escape sequences to eliminate tearing
- **Auto-fit** — fills your terminal while preserving aspect ratio
- **7 built-in character sets** + custom charset support

## Install

```bash
npm install
npm run build
```

Requires [ffmpeg](https://ffmpeg.org/) (bundled via `ffmpeg-static`) and [yt-dlp](https://github.com/yt-dlp/yt-dlp) for YouTube support.

### Global install

```bash
npm run build
npm link
ascii-vid video.mp4
```

## Usage

```
ascii-vid <file-or-url> [options]
```

### Options

| Option | Default | Description |
|---|---|---|
| `--fps <n>` | `30` | Target playback FPS (1-240) |
| `--width <n>` | terminal width | Output width in columns |
| `--height <n>` | auto | Output height in rows |
| `--scale <n>` | `1` | Resolution multiplier |
| `--chars <set>` | `extended` | Character set name or custom string |
| `--color-mode <mode>` | `truecolor` | `truecolor`, `256`, `grayscale`, or `none` |
| `--no-color` | | Disable color output |
| `--brightness <n>` | `1.2` | Brightness multiplier (0-5) |
| `--saturation <n>` | `1.5` | Color saturation multiplier (0-5) |
| `--contrast <n>` | `1.0` | Contrast multiplier (0-5) |
| `--invert` | | Invert brightness mapping (light bg) |
| `--loop` | | Loop playback |
| `--workers <n>` | half CPU cores | Worker thread count (1-16) |
| `--no-sync-output` | | Disable synchronized output |
| `--no-save` | | Don't cache rendered frames |
| `--no-cache` | | Skip cache, force re-render |
| `--clear-cache` | | Delete all cached renders and exit |

### Character sets

| Name | Characters |
|---|---|
| `standard` | ` .:-=+*#%@` |
| `detailed` | ` .'`:;clodxkO0KXNWM` |
| `blocks` | ` ░▒▓█` |
| `extended` | ` .'^",:;Il!i><~+_-?][}{1)(\\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$` |
| `minimal` | ` .oO@` |
| `dense` | (extended + `█`) |

Use `--chars "custom string here"` for a custom set (min 2 characters, ordered dark to bright).

### Examples

```bash
# Play a local file
ascii-vid movie.mp4

# YouTube video at 60fps with high saturation
ascii-vid "https://youtube.com/watch?v=..." --fps 60 --saturation 2.0

# Grayscale, block characters, looping
ascii-vid clip.mp4 --color-mode grayscale --chars blocks --loop

# Force re-render (ignore cache)
ascii-vid video.mp4 --no-cache

# Low-end terminal (256 color, fewer workers)
ascii-vid video.mp4 --color-mode 256 --workers 2
```

Press **q**, **Esc**, or **Ctrl+C** to quit during playback.

## Architecture

```
ffmpeg (decode) ──► FrameAccumulator ──► WorkerPool ──► StreamingFrameSource ──► Renderer
                    (raw RGB24)          (N threads)    (ring buffer)            (stdout)
                                              │
                                         converter.ts
                                    (ANSI escape builder)
```

- **decoder.ts** — spawns ffmpeg to decode video into raw RGB24 frames
- **worker.ts** — worker thread that receives raw frames and converts via converter
- **converter.ts** — hot loop: inline color adjustment, Buffer-based ANSI output, zero-copy character writes
- **renderer.ts** — frame-accurate playback with streaming support
- **cache.ts** — gzip-compressed binary frame cache on disk
- **youtube.ts** — yt-dlp wrapper for YouTube downloads
- **characters.ts** — charset definitions and pre-computed lookup tables

## Performance

The converter is heavily optimized:

- **No native dependencies in the hot path** — brightness, saturation, and contrast are computed inline with ~5 math ops per pixel instead of piping through sharp
- **Buffer-based output** — pre-allocated Buffer with direct byte writes instead of O(n^2) string concatenation
- **Branch-free pixel loop** — color mode is resolved once to a specialized writer function, no per-pixel switch
- **Pre-computed lookup tables** — character index, 256-color mapping, grayscale mapping, and number-to-ASCII are all table lookups
- **Streaming playback** — starts after ~60 frames buffered (~2s), decoding continues in background
- **Zero-copy where possible** — transferred buffers used directly, cache loads as subarray views

## License

MIT
