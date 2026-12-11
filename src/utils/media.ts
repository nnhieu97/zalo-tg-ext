import axios from 'axios';
import { createWriteStream, mkdirSync, copyFileSync } from 'fs';
import { readFile, stat, unlink, writeFile } from 'fs/promises';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { gunzipSync } from 'zlib';
import path from 'path';
import { imageSizeFromFile } from 'image-size/fromFile';
import { createSharedTempPath, getSharedTempDir } from './sharedTemp.js';

// Local Bot API reads outgoing files from a shared host/container path.
// Use a permission-safe resolver instead of the historical fixed /tmp/zalo-tg
// directory, which can be left root-owned on Docker bind mounts.
const TMP_DIR = getSharedTempDir('zalo-tg');

function uniqueTempName(prefix: string, extension: string): string {
  return createSharedTempPath('zalo-tg', prefix, extension);
}

/** Keep readable Unicode filenames, but remove path/control chars unsafe on disk. */
export function sanitizeFileName(fileName: string, fallback = `download_${Date.now()}`): string {
  const cleaned = fileName
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_')
    .replace(/^\.+$/, '_')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

/** Download a remote URL (or copy a local file:// URL) to a temp file. */
export async function downloadToTemp(url: string, fileName?: string, retries = 3): Promise<string> {
  if (!Number.isInteger(retries) || retries < 1) {
    throw new Error('retries must be an integer >= 1');
  }
  mkdirSync(TMP_DIR, { recursive: true });

  if (url.startsWith('file:')) {
    const srcPath = fileURLToPath(url);
    const baseName = sanitizeFileName(fileName ?? path.basename(srcPath));
    const destPath = path.join(TMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${baseName}`);
    copyFileSync(srcPath, destPath);
    return destPath;
  }

  // Sanitize filename and add a unique prefix so concurrent downloads
  // with the same logical name (e.g. multiple 'photo.jpg' in a media group)
  // do not overwrite each other.
  const baseName = sanitizeFileName(fileName ?? `download_${Date.now()}`);

  let lastErr: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (attempt > 0) {
      // Exponential backoff: 500ms, 1500ms, ...
      await new Promise(r => setTimeout(r, 500 * attempt * attempt));
    }

    const filePath = path.join(TMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${baseName}`);
    try {
      const resp = await axios.get<NodeJS.ReadableStream>(url, {
        responseType: 'stream',
        timeout: 15_000, // 15 s per attempt; downloadToTemp retries 3x on failure,
                         // so total wait is bounded to roughly 15s×3 + backoff
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ZaloTGBridge/1.0)' },
        // Force IPv4-only DNS resolution/connect. Node's Happy Eyeballs
        // (RFC 8305, default since Node 18) tries IPv6 candidates first; in
        // many Docker setups the container has no working IPv6 route, so
        // every request stalls through the full IPv6 connect-attempt timeout
        // before falling back to IPv4 — surfacing as
        // `AggregateError [ETIMEDOUT]` at `internalConnectMultiple`. Zalo's
        // CDN (zdn.vn / dlfl.vn / flchat.vn) is IPv4-only in practice, so
        // skipping the IPv6 attempt entirely removes this stall.
        family: 4,
      });

      await new Promise<void>((resolve, reject) => {
        const writer = createWriteStream(filePath);
        resp.data.pipe(writer);
        writer.on('finish', resolve);
        writer.on('error', reject);
      });

      const { size } = await stat(filePath);
      if (size === 0) {
        await unlink(filePath).catch(() => undefined);
        lastErr = new Error(`Downloaded file is empty: ${url}`);
        continue;
      }

      return filePath;
    } catch (err) {
      await unlink(filePath).catch(() => undefined);
      lastErr = err;
    }
  }

  throw lastErr;
}

/**
 * Download the first working URL in priority order.
 *
 * Zalo photo messages can carry an HD URL, a normal URL and a thumbnail. The
 * CDN does not always keep those variants alive for the same amount of time,
 * so a dead HD URL must not make the whole message disappear.
 */
export async function downloadToTempFromCandidates(
  urls: readonly string[],
  fileName?: string,
  retries = 3,
): Promise<string> {
  const candidates = Array.from(new Set(urls.map(url => url.trim()).filter(Boolean)));
  if (candidates.length === 0) throw new Error('No media URL candidates were provided');

  const errors: unknown[] = [];
  for (const url of candidates) {
    try {
      return await downloadToTemp(url, fileName, retries);
    } catch (err) {
      errors.push(err);
    }
  }

  throw new AggregateError(errors, `Failed to download media from ${candidates.length} URL candidate(s)`);
}

export const LARGE_MEDIA_LOG_BYTES = 5 * 1024 * 1024;

/** Return file size in bytes, or 0 if the file cannot be statted. */
export async function getFileSize(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size;
  } catch {
    return 0;
  }
}

/** Format byte count cleanly for activity logs (e.g. 12.4 MB, 540 KB). */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Remove a temp file, optionally logging when cleaned (always logs for >= 5 MB files). */
export async function cleanTemp(filePath: string, logTag?: string): Promise<void> {
  let size: number | null = null;
  try {
    size = (await stat(filePath)).size;
  } catch {
    return;
  }
  try {
    await unlink(filePath);
    if (logTag || size >= LARGE_MEDIA_LOG_BYTES) {
      console.log(`${logTag ?? '[Media]'} Temp cleaned: ${filePath} (${formatBytes(size)})`);
    }
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code !== 'ENOENT') {
      console.warn(`${logTag ?? '[Media]'} Temp cleanup failed: ${filePath}`, err);
    }
  }
}

/**
 * Run an array of async tasks with a bounded concurrency limit.
 *
 * Firing all tasks at once (Promise.allSettled(tasks.map(...))) saturates the
 * OS TCP connection pool when the array is large (e.g. an 18-photo album),
 * causing ETIMEDOUT on later requests even though the server is reachable.
 *
 * Returns the same shape as Promise.allSettled so callers can skip
 * individual failed items without aborting the whole batch.
 */
export async function runWithConcurrency<T>(
  tasks: (() => Promise<T>)[],
  concurrency = 4,
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < tasks.length) {
      const idx = next++;
      try {
        results[idx] = { status: 'fulfilled', value: await tasks[idx]!() };
      } catch (err) {
        results[idx] = { status: 'rejected', reason: err };
      }
    }
  }

  // Launch `concurrency` parallel workers; each pulls the next task until done
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results;
}

/** Split Telegram album payloads without ever producing an invalid >10 batch. */
export function telegramMediaBatches<T>(items: T[], maxBatchSize = 10): T[][] {
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 2) {
    throw new Error('maxBatchSize must be an integer >= 2');
  }
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += maxBatchSize) {
    batches.push(items.slice(i, i + maxBatchSize));
  }
  return batches;
}

export const TELEGRAM_STICKER_MAX_SIDE = 512;
export const TELEGRAM_STATIC_STICKER_MAX_BYTES = 512 * 1024;
export const TELEGRAM_VIDEO_STICKER_MAX_BYTES = 256 * 1024;
export const TELEGRAM_VIDEO_STICKER_MAX_DURATION_SEC = 2.95;

export interface SpriteSheetLayout {
  frames: number;
  frameWidth: number;
  frameHeight: number;
  direction: 'horizontal' | 'vertical';
}

/** Resolve equally sized frames from a Zalo sticker sprite sheet. */
export function getSpriteSheetLayout(
  width: number,
  height: number,
  declaredFrames = 0,
): SpriteSheetLayout {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error('Sprite dimensions must be positive integers');
  }

  const requested = Number.isInteger(declaredFrames) && declaredFrames > 1
    ? declaredFrames
    : 0;
  if (requested > 1 && width % requested === 0) {
    return { frames: requested, frameWidth: width / requested, frameHeight: height, direction: 'horizontal' };
  }
  if (requested > 1 && height % requested === 0) {
    return { frames: requested, frameWidth: width, frameHeight: height / requested, direction: 'vertical' };
  }

  // Zalo currently serves square frames in one horizontal strip. Keep a
  // vertical inference as a defensive fallback for older sticker packs.
  if (width > height && width % height === 0) {
    return { frames: width / height, frameWidth: height, frameHeight: height, direction: 'horizontal' };
  }
  if (height > width && height % width === 0) {
    return { frames: height / width, frameWidth: width, frameHeight: width, direction: 'vertical' };
  }
  return { frames: 1, frameWidth: width, frameHeight: height, direction: 'horizontal' };
}

/**
 * Scale dimensions so the longest side equals `maxSide` (512 px for Telegram
 * stickers) while keeping both sides even integers >= 2 for YUV 4:2:0 encoders.
 */
export function computeScaledEvenDimensions(
  width: number,
  height: number,
  maxSide = TELEGRAM_STICKER_MAX_SIDE,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('Image dimensions must be positive');
  }
  const even = (val: number) => Math.max(2, Math.min(maxSide, Math.round(val / 2) * 2));
  if (width >= height) {
    return {
      width: even(maxSide),
      height: even((maxSide * height) / width),
    };
  }
  return {
    width: even((maxSide * width) / height),
    height: even(maxSide),
  };
}

/**
 * Compute ffmpeg input/output timing for a Zalo animated sticker sprite sheet
 * so total playback fits within Telegram's 3-second video sticker limit and `maxFps`.
 */
export function computeVideoStickerTiming(
  frames: number,
  frameDurationMs: number,
  maxFps = 30,
  maxDurationSec = TELEGRAM_VIDEO_STICKER_MAX_DURATION_SEC,
): { effectiveDurationSec: number; inputFrameRate: number; outputFps: number } {
  if (!Number.isInteger(frames) || frames < 2) {
    throw new Error('Animated sticker must have at least 2 frames');
  }
  const clampedFrameMs = Number.isFinite(frameDurationMs)
    ? Math.min(1_000, Math.max(20, frameDurationMs))
    : 100;
  const naturalDurationSec = (frames * clampedFrameMs) / 1_000;
  const effectiveDurationSec = Math.min(maxDurationSec, Math.max(0.1, naturalDurationSec));
  const inputFrameRate = frames / effectiveDurationSec;
  const outputFps = Math.min(maxFps, Math.max(1, inputFrameRate));
  return { effectiveDurationSec, inputFrameRate, outputFps };
}

/** Detect APNG (`acTL` chunk) or animated WebP (`ANIM` chunk / VP8X anim flag). */
export function isAnimatedImageBuffer(buf: Uint8Array): boolean {
  if (buf.length < 24) return false;

  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    let offset = 8;
    while (offset + 8 <= buf.length) {
      const length = ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0;
      const type = String.fromCharCode(buf[offset + 4]!, buf[offset + 5]!, buf[offset + 6]!, buf[offset + 7]!);
      if (type === 'acTL') return true;
      if (type === 'IDAT' || type === 'IEND') return false;
      const next = offset + 12 + length;
      if (next <= offset || next > buf.length) break;
      offset = next;
    }
    return false;
  }

  // RIFF....WEBP container
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const chunkId = String.fromCharCode(buf[offset]!, buf[offset + 1]!, buf[offset + 2]!, buf[offset + 3]!);
      const chunkSize = (buf[offset + 4]! | (buf[offset + 5]! << 8) | (buf[offset + 6]! << 16) | (buf[offset + 7]! << 24)) >>> 0;
      if (chunkId === 'ANIM') return true;
      if (chunkId === 'VP8X' && offset + 9 <= buf.length && (buf[offset + 8]! & 0x02) !== 0) {
        return true;
      }
      const paddedSize = chunkSize + (chunkSize & 1);
      const next = offset + 8 + paddedSize;
      if (next <= offset || next > buf.length) break;
      offset = next;
    }
  }

  return false;
}

/** Return true if the file on disk is an APNG or animated WebP. */
export async function isAnimatedImageFile(filePath: string): Promise<boolean> {
  try {
    const data = await readFile(filePath);
    return isAnimatedImageBuffer(data);
  } catch {
    return false;
  }
}

function buildSpriteCropFilter(layout: SpriteSheetLayout): string {
  const position = layout.direction === 'horizontal'
    ? `x='mod(n\\,${layout.frames})*${layout.frameWidth}':y=0`
    : `x=0:y='mod(n\\,${layout.frames})*${layout.frameHeight}'`;
  return `crop=${layout.frameWidth}:${layout.frameHeight}:${position}`;
}

async function runFfmpeg(args: string[], label: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', args);
    let stderr = '';
    ff.stderr?.on('data', chunk => { stderr += String(chunk).slice(-2_000); });
    ff.on('close', code => code === 0
      ? resolve()
      : reject(new Error(`${label} exit ${code}: ${stderr.trim().slice(-500)}`)));
    ff.on('error', reject);
  });
}

/**
 * Convert any static sticker image (PNG/JPEG/WebP) — or crop frame 0 from a
 * sprite sheet — into a 512 px Telegram-compliant transparent WebP sticker.
 */
export async function convertImageToStickerWebp(
  inputPath: string,
  spriteLayout?: SpriteSheetLayout,
): Promise<{ path: string; width: number; height: number; sizeBytes: number; elapsedMs: number }> {
  const startedAt = Date.now();
  mkdirSync(TMP_DIR, { recursive: true });
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(inputPath);
  if (!image.width || !image.height) throw new Error('Cannot read static sticker dimensions');

  const srcW = spriteLayout ? spriteLayout.frameWidth : image.width;
  const srcH = spriteLayout ? spriteLayout.frameHeight : image.height;
  const maxSide = TELEGRAM_STICKER_MAX_SIDE;
  const width = srcW >= srcH ? maxSide : Math.max(1, Math.round((maxSide * srcW) / srcH));
  const height = srcH > srcW ? maxSide : Math.max(1, Math.round((maxSide * srcH) / srcW));

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(image, 0, 0, srcW, srcH, 0, 0, width, height);

  let encoded = await canvas.encode('webp', 90);
  if (encoded.length > TELEGRAM_STATIC_STICKER_MAX_BYTES) {
    encoded = await canvas.encode('webp', 75);
  }
  if (encoded.length > TELEGRAM_STATIC_STICKER_MAX_BYTES) {
    encoded = await canvas.encode('webp', 60);
  }

  const outputPath = uniqueTempName('zalo_sticker', '.webp');
  await writeFile(outputPath, encoded);
  return {
    path: outputPath,
    width,
    height,
    sizeBytes: encoded.length,
    elapsedMs: Date.now() - startedAt,
  };
}

export type WebmStickerResult =
  | {
      ok: true;
      path: string;
      width: number;
      height: number;
      duration: number;
      sizeBytes: number;
      retried: boolean;
      elapsedMs: number;
    }
  | {
      ok: false;
      exceededLimit: true;
      sizeBytes: number;
      retried: boolean;
      elapsedMs: number;
    };

async function encodeWebmStickerWithRetry(
  buildArgs: (opts: { maxFps: number; crf: number; outputPath: string }) => {
    args: string[];
    width: number;
    height: number;
    duration: number;
  },
): Promise<WebmStickerResult> {
  const startedAt = Date.now();
  mkdirSync(TMP_DIR, { recursive: true });

  const attempts = [
    { maxFps: 30, crf: 30, retried: false },
    { maxFps: 20, crf: 42, retried: true },
  ] as const;

  let lastSizeBytes = 0;
  for (const attempt of attempts) {
    const outputPath = uniqueTempName('zalo_sticker', '.webm');
    const { args, width, height, duration } = buildArgs({
      maxFps: attempt.maxFps,
      crf: attempt.crf,
      outputPath,
    });
    try {
      await runFfmpeg(args, 'ffmpeg webm sticker');
      lastSizeBytes = await getFileSize(outputPath);
      if (lastSizeBytes > 0 && lastSizeBytes <= TELEGRAM_VIDEO_STICKER_MAX_BYTES) {
        return {
          ok: true,
          path: outputPath,
          width,
          height,
          duration,
          sizeBytes: lastSizeBytes,
          retried: attempt.retried,
          elapsedMs: Date.now() - startedAt,
        };
      }
      await unlink(outputPath).catch(() => undefined);
    } catch (err) {
      await unlink(outputPath).catch(() => undefined);
      throw err;
    }
  }

  return {
    ok: false,
    exceededLimit: true,
    sizeBytes: lastSizeBytes,
    retried: true,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Convert a Zalo sticker sprite sheet into a Telegram Video Sticker (.webm VP9 + alpha).
 * Attempt 1 uses up to 30 fps at CRF 30 (512 px). If > 256 KB, retries once
 * keeping 512 px with FPS capped at 20 and higher CRF (42).
 */
export async function convertSpriteSheetToWebmSticker(
  inputPath: string,
  declaredFrames: number,
  frameDurationMs: number,
): Promise<WebmStickerResult> {
  const dimensions = await imageSizeFromFile(inputPath);
  if (!dimensions.width || !dimensions.height) throw new Error('Cannot read sticker sprite dimensions');
  const layout = getSpriteSheetLayout(dimensions.width, dimensions.height, declaredFrames);
  if (layout.frames < 2) throw new Error('Sticker sprite does not contain multiple frames');

  const scaled = computeScaledEvenDimensions(layout.frameWidth, layout.frameHeight, TELEGRAM_STICKER_MAX_SIDE);
  const crop = buildSpriteCropFilter(layout);

  return encodeWebmStickerWithRetry(({ maxFps, crf, outputPath }) => {
    const timing = computeVideoStickerTiming(layout.frames, frameDurationMs, maxFps);
    const vf = `${crop},fps=${timing.outputFps.toFixed(4)},scale=${scaled.width}:${scaled.height}:flags=lanczos,format=yuva420p`;
    return {
      width: scaled.width,
      height: scaled.height,
      duration: Math.max(1, Math.round(timing.effectiveDurationSec)),
      args: [
        '-y',
        '-loop', '1',
        '-framerate', timing.inputFrameRate.toFixed(6),
        '-i', inputPath,
        '-vf', vf,
        '-t', timing.effectiveDurationSec.toFixed(3),
        '-an',
        '-c:v', 'libvpx-vp9',
        '-b:v', '0',
        '-crf', String(crf),
        '-deadline', 'good',
        '-cpu-used', '4',
        '-auto-alt-ref', '0',
        '-f', 'webm',
        outputPath,
      ],
    };
  });
}

/** Convert an APNG or animated WebP sticker into a Telegram Video Sticker (.webm VP9 + alpha). */
export async function convertAnimatedImageToWebmSticker(
  inputPath: string,
): Promise<WebmStickerResult> {
  const dimensions = await imageSizeFromFile(inputPath);
  if (!dimensions.width || !dimensions.height) throw new Error('Cannot read animated sticker dimensions');
  const scaled = computeScaledEvenDimensions(dimensions.width, dimensions.height, TELEGRAM_STICKER_MAX_SIDE);

  return encodeWebmStickerWithRetry(({ maxFps, crf, outputPath }) => ({
    width: scaled.width,
    height: scaled.height,
    duration: 3,
    args: [
      '-y',
      '-i', inputPath,
      '-vf', `fps=${maxFps},scale=${scaled.width}:${scaled.height}:flags=lanczos,format=yuva420p`,
      '-t', TELEGRAM_VIDEO_STICKER_MAX_DURATION_SEC.toFixed(3),
      '-an',
      '-c:v', 'libvpx-vp9',
      '-b:v', '0',
      '-crf', String(crf),
      '-deadline', 'good',
      '-cpu-used', '4',
      '-auto-alt-ref', '0',
      '-f', 'webm',
      outputPath,
    ],
  }));
}

/** Convert a Zalo sticker sprite sheet into a Telegram-compatible faststart MP4 animation. */
export async function convertSpriteSheetToMp4(
  inputPath: string,
  declaredFrames: number,
  frameDurationMs: number,
): Promise<{ path: string; width: number; height: number; duration: number; elapsedMs: number }> {
  const startedAt = Date.now();
  mkdirSync(TMP_DIR, { recursive: true });
  const dimensions = await imageSizeFromFile(inputPath);
  if (!dimensions.width || !dimensions.height) throw new Error('Cannot read sticker sprite dimensions');
  const layout = getSpriteSheetLayout(dimensions.width, dimensions.height, declaredFrames);
  if (layout.frames < 2) throw new Error('Sticker sprite does not contain multiple frames');

  const scaled = computeScaledEvenDimensions(layout.frameWidth, layout.frameHeight, TELEGRAM_STICKER_MAX_SIDE);
  const timing = computeVideoStickerTiming(layout.frames, frameDurationMs, 30, 10);
  const vf = `${buildSpriteCropFilter(layout)},fps=${timing.outputFps.toFixed(4)},scale=${scaled.width}:${scaled.height}:flags=lanczos,format=yuv420p`;
  const outputPath = uniqueTempName('zalo_sticker', '.mp4');

  await runFfmpeg([
    '-y',
    '-loop', '1',
    '-framerate', timing.inputFrameRate.toFixed(6),
    '-i', inputPath,
    '-vf', vf,
    '-t', timing.effectiveDurationSec.toFixed(3),
    '-an',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-movflags', '+faststart',
    outputPath,
  ], 'ffmpeg mp4 sticker');

  return {
    path: outputPath,
    width: scaled.width,
    height: scaled.height,
    duration: Math.max(1, Math.round(timing.effectiveDurationSec)),
    elapsedMs: Date.now() - startedAt,
  };
}

/** Convert an APNG or animated WebP sticker into a Telegram-compatible faststart MP4 animation. */
export async function convertAnimatedImageToMp4(
  inputPath: string,
): Promise<{ path: string; width: number; height: number; duration: number; elapsedMs: number }> {
  const startedAt = Date.now();
  mkdirSync(TMP_DIR, { recursive: true });
  const dimensions = await imageSizeFromFile(inputPath);
  if (!dimensions.width || !dimensions.height) throw new Error('Cannot read animated sticker dimensions');
  const scaled = computeScaledEvenDimensions(dimensions.width, dimensions.height, TELEGRAM_STICKER_MAX_SIDE);
  const outputPath = uniqueTempName('zalo_sticker', '.mp4');

  await runFfmpeg([
    '-y',
    '-i', inputPath,
    '-vf', `fps=25,scale=${scaled.width}:${scaled.height}:flags=lanczos,format=yuv420p`,
    '-t', '10',
    '-an',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-movflags', '+faststart',
    outputPath,
  ], 'ffmpeg mp4 animated sticker');

  return {
    path: outputPath,
    width: scaled.width,
    height: scaled.height,
    duration: 3,
    elapsedMs: Date.now() - startedAt,
  };
}

/** Convert a Zalo PNG/WebP sprite strip into a Telegram-compatible GIF. */
export async function convertSpriteSheetToGif(
  inputPath: string,
  declaredFrames: number,
  frameDurationMs: number,
): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const dimensions = await imageSizeFromFile(inputPath);
  if (!dimensions.width || !dimensions.height) throw new Error('Cannot read sticker sprite dimensions');
  const layout = getSpriteSheetLayout(dimensions.width, dimensions.height, declaredFrames);
  if (layout.frames < 2) throw new Error('Sticker sprite does not contain multiple frames');

  const duration = Number.isFinite(frameDurationMs)
    ? Math.min(1_000, Math.max(20, frameDurationMs))
    : 100;
  const frameRate = (1_000 / duration).toFixed(6);
  const crop = `${buildSpriteCropFilter(layout)},format=rgba`;
  const outputPath = uniqueTempName('zalo_sticker', '.gif');

  await runFfmpeg([
    '-y',
    '-loop', '1',
    '-framerate', frameRate,
    '-i', inputPath,
    '-vf', crop,
    '-frames:v', String(layout.frames),
    '-loop', '0',
    outputPath,
  ], 'ffmpeg sprite conversion');
  return outputPath;
}

/**
 * Convert an audio file to M4A (AAC) using ffmpeg.
 * Returns the path to the converted file (caller must clean it up).
 */
export async function convertToM4a(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = uniqueTempName('voice', '.m4a');
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      // Keep an iOS/Android-friendly AAC-LC profile and put moov atom first.
      // Some mobile clients show "--:--" or fail playback if metadata is tail-loaded.
      '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '64k', '-ac', '1', '-ar', '44100',
      '-movflags', '+faststart',
      '-vn', outputPath,
    ]);
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)));
    ff.on('error', reject);
  });
  return outputPath;
}

/** Parse the last ffmpeg `time=HH:MM:SS.xx` or `Duration: HH:MM:SS.xx` in seconds. */
export function parseFfmpegDurationSeconds(stderr: string): number | undefined {
  let match: RegExpExecArray | null = null;
  const timeRe = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = timeRe.exec(stderr)) !== null) match = m;
  if (!match) {
    match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  }
  if (!match) return undefined;
  const hrs = Number(match[1]);
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  const total = hrs * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total > 0 ? Math.max(1, Math.round(total)) : undefined;
}

/** Return true if a byte header starts with an Ogg container carrying OpusHead. */
export function isOggOpusBuffer(chunk: Uint8Array): boolean {
  if (chunk.length < 36) return false;
  return chunk[0] === 0x4f && chunk[1] === 0x67 && chunk[2] === 0x67 && chunk[3] === 0x53 // OggS
    && Buffer.from(chunk.subarray(28, 36)).toString('ascii') === 'OpusHead';
}

/** Return true if the file on disk is already an OGG Opus stream required for TG voice waveforms. */
export async function isOggOpusFile(filePath: string): Promise<boolean> {
  try {
    const data = await readFile(filePath);
    return isOggOpusBuffer(data);
  } catch {
    return false;
  }
}

/** Downsample raw amplitude buckets into `barCount` Telegram waveform bars (0..31). */
export function resampleWaveform(buckets: readonly number[], barCount = 100): number[] {
  if (buckets.length === 0 || barCount < 1) return [];
  const raw = new Array<number>(barCount);
  let maxVal = 0;

  for (let i = 0; i < barCount; i++) {
    const start = Math.floor((i * buckets.length) / barCount);
    const end = Math.max(start + 1, Math.floor(((i + 1) * buckets.length) / barCount));
    let peak = 0;
    for (let j = start; j < end && j < buckets.length; j++) {
      if (buckets[j]! > peak) peak = buckets[j]!;
    }
    raw[i] = peak;
    if (peak > maxVal) maxVal = peak;
  }

  if (maxVal <= 0) return raw.fill(0);
  return raw.map((val) => Math.min(31, Math.max(0, Math.round(Math.pow(val / maxVal, 0.7) * 31))));
}

/**
 * Bounded-memory streaming collector that reads 16-bit LE mono PCM chunks
 * and computes a 100-bar Telegram waveform (0..31) in a single pass.
 */
function createWaveformCollector() {
  const MAX_BLOCKS = 4096;
  const blocks: number[] = [];
  let stride = 16; // 2 ms per block at 8 kHz
  let sumSq = 0;
  let count = 0;
  let leftoverByte: number | null = null;

  const pushSample = (sample: number) => {
    sumSq += sample * sample;
    count++;
    if (count >= stride) {
      blocks.push(Math.sqrt(sumSq / count));
      sumSq = 0;
      count = 0;
      if (blocks.length >= MAX_BLOCKS) {
        const half = blocks.length >> 1;
        for (let i = 0; i < half; i++) {
          blocks[i] = Math.hypot(blocks[2 * i]!, blocks[2 * i + 1]!) / Math.SQRT2;
        }
        blocks.length = half;
        stride *= 2;
      }
    }
  };

  return {
    push(chunk: Buffer): void {
      let offset = 0;
      if (leftoverByte !== null && chunk.length > 0) {
        const val = Buffer.from([leftoverByte, chunk[0]!]).readInt16LE(0);
        pushSample(val);
        leftoverByte = null;
        offset = 1;
      }
      for (; offset + 1 < chunk.length; offset += 2) {
        pushSample(chunk.readInt16LE(offset));
      }
      if (offset < chunk.length) {
        leftoverByte = chunk[offset]!;
      }
    },
    finish(): number[] | undefined {
      if (count > 0) {
        blocks.push(Math.sqrt(sumSq / count));
        sumSq = 0;
        count = 0;
      }
      return blocks.length > 0 ? resampleWaveform(blocks, 100) : undefined;
    },
  };
}

/**
 * Extract duration (seconds) and 100-bar waveform (0..31) from an existing
 * OGG Opus file without re-encoding.
 */
export async function probeOggOpusInfo(
  inputPath: string,
): Promise<{ duration?: number; waveform?: number[] }> {
  const collector = createWaveformCollector();
  let stderr = '';
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-ac', '1', '-ar', '8000', '-vn', '-f', 's16le', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    ff.stdout.on('data', (chunk: Buffer) => collector.push(chunk));
    ff.stderr.on('data', (chunk) => { stderr += String(chunk).slice(-2_000); });
    ff.on('close', (code) => code === 0
      ? resolve()
      : reject(new Error(`ffmpeg probe exit ${code}: ${stderr.trim().slice(-300)}`)));
    ff.on('error', reject);
  });
  return {
    duration: parseFfmpegDurationSeconds(stderr),
    waveform: collector.finish(),
  };
}

/**
 * Convert an audio file (e.g. Zalo .m4a/.aac) into OGG Opus (.ogg) AND compute
 * its duration + real 100-bar waveform in a single ffmpeg pass.
 */
export async function convertToOggOpus(
  inputPath: string,
): Promise<{ path: string; duration?: number; waveform?: number[] }> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = uniqueTempName('voice', '.ogg');
  const collector = createWaveformCollector();
  let stderr = '';
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-c:a', 'libopus', '-b:a', '32k', '-vbr', 'on', '-ac', '1', '-ar', '48000', '-vn', '-f', 'ogg', outputPath,
      '-ac', '1', '-ar', '8000', '-vn', '-f', 's16le', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    ff.stdout.on('data', (chunk: Buffer) => collector.push(chunk));
    ff.stderr.on('data', (chunk) => { stderr += String(chunk).slice(-2_000); });
    ff.on('close', code => code === 0
      ? resolve()
      : reject(new Error(`ffmpeg opus exit ${code}: ${stderr.trim().slice(-300)}`)));
    ff.on('error', reject);
  });
  return {
    path: outputPath,
    duration: parseFfmpegDurationSeconds(stderr),
    waveform: collector.finish(),
  };
}

/**
 * Convert a WebM video (e.g. Telegram video sticker) to GIF using ffmpeg.
 * Returns the path to the output GIF (caller must clean it up).
 */
export async function convertWebmToGif(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = uniqueTempName('sticker', '.gif');
  // Two-pass palette preserves the original frame rate, Telegram's full
  // 512px sticker resolution and transparent pixels.
  const palettePass = uniqueTempName('palette', '.png');
  try {
    await new Promise<void>((resolve, reject) => {
      const ff = spawn('ffmpeg', [
        '-y', '-i', inputPath,
        '-vf', 'scale=min(512\\,iw):-2:flags=lanczos,format=rgba,palettegen=stats_mode=diff:reserve_transparent=1',
        palettePass,
      ]);
      ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg palettegen exit ${code}`)));
      ff.on('error', reject);
    });
    await new Promise<void>((resolve, reject) => {
      const ff = spawn('ffmpeg', [
        '-y', '-i', inputPath, '-i', palettePass,
        '-lavfi', 'scale=min(512\\,iw):-2:flags=lanczos,format=rgba[x];[x][1:v]paletteuse=dither=sierra2_4a:alpha_threshold=128',
        outputPath,
      ]);
      ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg paletteuse exit ${code}`)));
      ff.on('error', reject);
    });
  } finally {
    await unlink(palettePass).catch(() => undefined);
  }
  return outputPath;
}

/** Convert a Telegram static WebP sticker to a lossless transparent PNG. */
export async function convertStickerToPng(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(inputPath);
  if (!image.width || !image.height) throw new Error('Cannot read static sticker dimensions');
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, image.width, image.height);
  ctx.drawImage(image, 0, 0, image.width, image.height);
  const outputPath = uniqueTempName('telegram_sticker', '.png');
  await writeFile(outputPath, canvas.toBuffer('image/png'));
  return outputPath;
}

/** Render Telegram's gzip-compressed Lottie/TGS sticker to a transparent GIF. */
export async function convertTgsToGif(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const compressed = await readFile(inputPath);
  let animationData: Buffer;
  try {
    animationData = gunzipSync(compressed);
  } catch {
    // Accept plain Lottie JSON too, which makes the converter easier to test
    // and supports clients that already decompressed the TGS payload.
    animationData = compressed;
  }

  const { createCanvas, GifDisposal, GifEncoder, LottieAnimation } = await import('@napi-rs/canvas');
  const animation = LottieAnimation.loadFromData(animationData);
  const sourceWidth = Math.round(animation.width);
  const sourceHeight = Math.round(animation.height);
  const sourceFrames = Math.max(1, Math.round(animation.frames));
  const sourceFps = Number.isFinite(animation.fps) && animation.fps > 0 ? animation.fps : 30;
  if (sourceWidth < 1 || sourceHeight < 1) throw new Error('TGS animation has invalid dimensions');
  if (sourceFrames > 600) throw new Error(`TGS animation has too many frames: ${sourceFrames}`);

  const sourceCanvas = createCanvas(sourceWidth, sourceHeight);
  const sourceCtx = sourceCanvas.getContext('2d');

  // Zalo's GIF flow uploads the whole file as the thumbnail and rejects
  // anything over 10 MB. Shrink and subsample so busy stickers stay under it.
  const sizeLimit = 9_500_000;
  const profiles = [
    { maxSide: 512, fps: 30, maxFrames: 180 },
    { maxSide: 448, fps: 24, maxFrames: 150 },
    { maxSide: 384, fps: 20, maxFrames: 120 },
    { maxSide: 320, fps: 16, maxFrames: 100 },
    { maxSide: 256, fps: 12, maxFrames: 80 },
    { maxSide: 192, fps: 10, maxFrames: 60 },
  ];

  for (const [index, profile] of profiles.entries()) {
    const scale = Math.min(1, profile.maxSide / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));
    let step = Math.max(1, Math.round(sourceFps / profile.fps));
    if (Math.ceil(sourceFrames / step) > profile.maxFrames) {
      step = Math.ceil(sourceFrames / profile.maxFrames);
    }
    const delay = Math.max(20, Math.round((1_000 * step) / sourceFps));

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    const encoder = new GifEncoder(width, height, { repeat: 0, quality: 5 });
    try {
      for (let frame = 0; frame < sourceFrames; frame += step) {
        sourceCtx.clearRect(0, 0, sourceWidth, sourceHeight);
        animation.seekFrame(frame);
        animation.render(sourceCtx);
        // @napi-rs/canvas 1.0.x returns all-zero pixels from getImageData()
        // after LottieAnimation.render() on the same canvas; drawing it into a
        // second canvas first makes the rendered pixels readable.
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(sourceCanvas, 0, 0, width, height);
        const rgba = ctx.getImageData(0, 0, width, height).data;
        encoder.addFrame(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height, {
          delay,
          disposal: GifDisposal.Background,
        });
      }
      const gif = encoder.finish();
      if (gif.length <= sizeLimit || index === profiles.length - 1) {
        const outputPath = uniqueTempName('telegram_sticker', '.gif');
        await writeFile(outputPath, gif);
        return outputPath;
      }
      console.warn(`[media] TGS GIF ${width}x${height} is ${gif.length} bytes; retrying smaller`);
    } finally {
      encoder.dispose();
    }
  }
  throw new Error('TGS animation could not be encoded under the upload limit');
}

/**
 * Extract the first frame of a video as a JPEG thumbnail.
 * Returns the path to the thumbnail file (caller must clean it up).
 */
export async function extractVideoThumbnail(videoPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = uniqueTempName('thumb', '.jpg');
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-i', videoPath,
      '-vframes', '1',
      '-q:v', '5',    // quality 1-31, lower=better; 5 is ~90% JPEG
      '-vf', 'scale=\'min(720,iw)\':-2',  // max 720px wide, keep aspect
      outputPath,
    ]);
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg thumb exit ${code}`)));
    ff.on('error', reject);
  });
  return outputPath;
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.flv']);

/** Guess media type from filename or URL. */
export function detectMediaType(fileNameOrUrl: string): 'image' | 'video' | 'document' {
  const lower = fileNameOrUrl.toLowerCase();
  // Query strings and fragments are URL metadata, not part of the filename.
  // Strip both before asking path.extname() so `clip.webm#t=3` is detected.
  const pathname = lower.split(/[?#]/, 1)[0] ?? '';
  const ext = path.extname(pathname);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (/\.(jpg|jpeg|png|gif|webp)(?:[?#]|$)/.test(lower)) return 'image';
  if (/\.(mp4|mov|avi|mkv|webm)(?:[?#]|$)/.test(lower))  return 'video';
  return 'document';
}
