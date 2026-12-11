import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR ||= path.join(os.tmpdir(), `zalo-tg-media-test-${process.pid}`);

const {
  cleanTemp,
  computeScaledEvenDimensions,
  computeVideoStickerTiming,
  convertImageToStickerWebp,
  convertTgsToGif,
  detectMediaType,
  downloadToTemp,
  downloadToTempFromCandidates,
  getSpriteSheetLayout,
  isAnimatedImageBuffer,
  isOggOpusBuffer,
  parseFfmpegDurationSeconds,
  resampleWaveform,
  sanitizeFileName,
  telegramMediaBatches,
} = await import('../src/utils/media.js');

test('sanitizeFileName keeps Unicode while replacing unsafe characters', () => {
  assert.equal(sanitizeFileName('Hồ sơ/2026:"x"?.pdf'), 'Hồ sơ_2026__x__.pdf');
});

test('sanitizeFileName replaces dot-only and blank names with safe values', () => {
  assert.equal(sanitizeFileName('...'), '_');
  assert.equal(sanitizeFileName('   ', 'fallback.bin'), 'fallback.bin');
});

test('sanitizeFileName enforces a bounded filename length', () => {
  assert.equal(sanitizeFileName('a'.repeat(500)).length, 180);
});

test('telegramMediaBatches handles empty, exact and trailing-single batches', () => {
  assert.deepEqual(telegramMediaBatches([]), []);
  assert.deepEqual(telegramMediaBatches([1, 2], 2), [[1, 2]]);
  assert.deepEqual(telegramMediaBatches([1, 2, 3], 2), [[1, 2], [3]]);
});

test('telegramMediaBatches rejects invalid Telegram album sizes', () => {
  assert.throws(() => telegramMediaBatches([1], 1), /integer >= 2/);
  assert.throws(() => telegramMediaBatches([1], 2.5), /integer >= 2/);
});

test('getSpriteSheetLayout resolves Zalo horizontal strips and defensive vertical strips', () => {
  assert.deepEqual(getSpriteSheetLayout(650, 130, 5), {
    frames: 5,
    frameWidth: 130,
    frameHeight: 130,
    direction: 'horizontal',
  });
  assert.deepEqual(getSpriteSheetLayout(130, 520, 4), {
    frames: 4,
    frameWidth: 130,
    frameHeight: 130,
    direction: 'vertical',
  });
  assert.deepEqual(getSpriteSheetLayout(390, 130, 0).frames, 3);
  assert.deepEqual(getSpriteSheetLayout(130, 130, 0).frames, 1);
});

test('detectMediaType handles case, query strings and unknown extensions', () => {
  assert.equal(detectMediaType('PHOTO.JPG?token=1'), 'image');
  assert.equal(detectMediaType('clip.WebM#x'), 'video');
  assert.equal(detectMediaType('archive.zip'), 'document');
  assert.equal(detectMediaType('https://x/y.png?download=.bin'), 'image');
});

test('downloadToTemp copies file URLs into bridge-owned storage', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zalo-tg-file-url-'));
  const src = path.join(dir, 'nguồn.txt');
  await writeFile(src, 'payload', 'utf8');
  const copied = await downloadToTemp(pathToFileURL(src).toString(), '../unsafe?.txt');
  assert.equal(await readFile(copied, 'utf8'), 'payload');
  assert.notEqual(copied, src);
  assert.equal(path.basename(copied).includes('/'), false);
  await cleanTemp(copied);
});

test('convertTgsToGif renders every Lottie frame into a transparent GIF', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zalo-tg-tgs-'));
  const tgsPath = path.join(dir, 'sticker.tgs');
  const lottie = {
    v: '5.7.4', fr: 10, ip: 0, op: 2, w: 32, h: 32, nm: 'test', ddd: 0, assets: [],
    layers: [{
      ddd: 0, ind: 1, ty: 4, nm: 'dot', sr: 1,
      ks: {
        o: { a: 0, k: 100 }, r: { a: 0, k: 0 }, p: { a: 0, k: [16, 16, 0] },
        a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] },
      },
      shapes: [{
        ty: 'gr', nm: 'ellipse',
        it: [
          { d: 1, ty: 'el', s: { a: 0, k: [20, 20] }, p: { a: 0, k: [0, 0] } },
          { ty: 'fl', c: { a: 0, k: [1, 0, 0, 1] }, o: { a: 0, k: 100 }, r: 1 },
          { ty: 'tr', p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 }, sk: { a: 0, k: 0 }, sa: { a: 0, k: 0 } },
        ],
      }],
      ip: 0, op: 2, st: 0, bm: 0,
    }],
  };
  await writeFile(tgsPath, gzipSync(JSON.stringify(lottie)));
  const gifPath = await convertTgsToGif(tgsPath);
  const gif = await readFile(gifPath);
  assert.equal(gif.subarray(0, 6).toString('ascii'), 'GIF89a');
  assert.deepEqual(await import('image-size/fromFile').then(m => m.imageSizeFromFile(gifPath)), {
    height: 32,
    width: 32,
    type: 'gif',
  });
  await cleanTemp(gifPath);
});

test('downloadToTemp rejects nonsensical retry counts before I/O', async () => {
  await assert.rejects(() => downloadToTemp('https://invalid.example/file', 'x', 0), /retries must be/);
  await assert.rejects(() => downloadToTemp('https://invalid.example/file', 'x', 1.5), /retries must be/);
});

test('downloadToTempFromCandidates falls back when the preferred URL is unavailable', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zalo-tg-media-fallback-'));
  const missing = pathToFileURL(path.join(dir, 'missing.jpg')).toString();
  const fallback = path.join(dir, 'fallback.jpg');
  await writeFile(fallback, 'fallback-image', 'utf8');

  const downloaded = await downloadToTempFromCandidates(
    [missing, pathToFileURL(fallback).toString(), pathToFileURL(fallback).toString()],
    'photo.jpg',
  );
  assert.equal(await readFile(downloaded, 'utf8'), 'fallback-image');
  await cleanTemp(downloaded);
});

test('cleanTemp is idempotent for missing paths', async () => {
  await cleanTemp(path.join(os.tmpdir(), `missing-${process.pid}-${Date.now()}`));
});

test('isOggOpusBuffer detects OggS + OpusHead and rejects M4A/short buffers', () => {
  const valid = Buffer.alloc(40);
  valid.write('OggS', 0, 'ascii');
  valid.write('OpusHead', 28, 'ascii');
  assert.equal(isOggOpusBuffer(valid), true);

  const mp4 = Buffer.alloc(40);
  mp4.write('ftypM4A ', 4, 'ascii');
  assert.equal(isOggOpusBuffer(mp4), false);
  assert.equal(isOggOpusBuffer(Buffer.from('OggS')), false);
});

test('parseFfmpegDurationSeconds parses progress and header timestamps cleanly', () => {
  assert.equal(
    parseFfmpegDurationSeconds('Duration: 00:01:05.20, start: 0.0\nsize=12kB time=00:00:04.70 bitrate=20kbps'),
    5,
  );
  assert.equal(parseFfmpegDurationSeconds('Duration: 00:00:00.40, bitrate: 32kbps'), 1);
  assert.equal(parseFfmpegDurationSeconds('no timestamp'), undefined);
});

test('resampleWaveform produces 100 bounded bars matching dynamic amplitude', () => {
  assert.deepEqual(resampleWaveform([]), []);
  assert.deepEqual(resampleWaveform([0, 0, 0], 10), Array(10).fill(0));

  const samples = Array.from({ length: 200 }, (_, i) => (i >= 100 ? 1000 : 100));
  const bars = resampleWaveform(samples, 100);
  assert.equal(bars.length, 100);
  assert.ok(bars.every((b) => Number.isInteger(b) && b >= 0 && b <= 31));
  assert.ok(bars[10]! < bars[80]!);
  assert.equal(bars[80], 31);
});

test('computeScaledEvenDimensions scales longest side to 512 with even dimensions', () => {
  assert.deepEqual(computeScaledEvenDimensions(130, 130), { width: 512, height: 512 });
  assert.deepEqual(computeScaledEvenDimensions(300, 151), { width: 512, height: 258 });
  assert.deepEqual(computeScaledEvenDimensions(151, 300), { width: 258, height: 512 });
});

test('computeVideoStickerTiming caps duration at 2.95s and respects maxFps', () => {
  const normal = computeVideoStickerTiming(15, 100, 30);
  assert.equal(normal.effectiveDurationSec, 1.5);
  assert.equal(normal.outputFps, 10);

  const highFpsRetry = computeVideoStickerTiming(30, 33, 20);
  assert.ok(highFpsRetry.effectiveDurationSec <= 2.95);
  assert.equal(highFpsRetry.outputFps, 20);

  const longSprite = computeVideoStickerTiming(45, 100, 30);
  assert.equal(longSprite.effectiveDurationSec, 2.95);
  assert.ok(longSprite.outputFps <= 30);
});

test('isAnimatedImageBuffer detects APNG and animated WebP while rejecting static files', () => {
  const pngHdr = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makePngChunk = (type: string, len = 0) => {
    const b = Buffer.alloc(12 + len);
    b.writeUInt32BE(len, 0);
    b.write(type, 4, 'ascii');
    return b;
  };
  const apng = Buffer.concat([pngHdr, makePngChunk('IHDR', 13), makePngChunk('acTL', 8), makePngChunk('IDAT', 4)]);
  const staticPng = Buffer.concat([pngHdr, makePngChunk('IHDR', 13), makePngChunk('IDAT', 4)]);
  assert.equal(isAnimatedImageBuffer(apng), true);
  assert.equal(isAnimatedImageBuffer(staticPng), false);

  const webpHdr = Buffer.from('RIFF\x20\x00\x00\x00WEBP', 'ascii');
  const vp8xAnim = Buffer.alloc(18);
  vp8xAnim.write('VP8X', 0, 'ascii');
  vp8xAnim.writeUInt32LE(10, 4);
  vp8xAnim[8] = 0x02;
  const vp8xStatic = Buffer.alloc(18);
  vp8xStatic.write('VP8X', 0, 'ascii');
  vp8xStatic.writeUInt32LE(10, 4);
  assert.equal(isAnimatedImageBuffer(Buffer.concat([webpHdr, vp8xAnim])), true);
  assert.equal(isAnimatedImageBuffer(Buffer.concat([webpHdr, vp8xStatic])), false);
});

test('convertImageToStickerWebp converts PNG and sprite frame 0 into 512px WebP', async () => {
  const { createCanvas } = await import('@napi-rs/canvas');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zalo-tg-webp-'));
  const pngPath = path.join(dir, 'sticker.png');
  const canvas = createCanvas(260, 130);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'rgba(255, 80, 0, 0.8)';
  ctx.fillRect(0, 0, 130, 130);
  await writeFile(pngPath, canvas.toBuffer('image/png'));

  const whole = await convertImageToStickerWebp(pngPath);
  const wholeBuf = await readFile(whole.path);
  assert.equal(wholeBuf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wholeBuf.subarray(8, 12).toString('ascii'), 'WEBP');
  assert.equal(whole.width, 512);
  assert.equal(whole.height, 256);
  await cleanTemp(whole.path);

  const layout = getSpriteSheetLayout(260, 130, 2);
  const frame0 = await convertImageToStickerWebp(pngPath, layout);
  assert.equal(frame0.width, 512);
  assert.equal(frame0.height, 512);
  await cleanTemp(frame0.path);
});
