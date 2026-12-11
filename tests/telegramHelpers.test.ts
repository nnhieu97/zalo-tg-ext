import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';

test('toMtcuteHtml preserves line breaks outside <pre> and leaves <pre> untouched', async () => {
  const { toMtcuteHtml } = await import('../src/telegram/html.js');
  const res = toMtcuteHtml('Line 1\n<b>Line 2</b>\n<pre>a\nb</pre>\nLine 3');
  assert.equal(typeof res, 'object');
  assert.ok(res && 'text' in res);
  assert.equal(res.text, 'Line 1\nLine 2\na\nb\nLine 3');
});

test('toMtcuteHtml strips zero-length entities from empty or whitespace-only tags', async () => {
  const { toMtcuteHtml } = await import('../src/telegram/html.js');
  const res = toMtcuteHtml('<i>➕ <b>   </b> đã tham gia nhóm</i>');
  assert.equal(typeof res, 'object');
  if (typeof res === 'object' && res !== null) {
    assert.equal(res.text, '➕ đã tham gia nhóm');
    assert.ok((res.entities ?? []).every((e) => e.length > 0 && e.offset >= 0 && e.offset + e.length <= res.text.length));
    assert.equal(res.entities?.length, 1);
  }
  assert.equal(toMtcuteHtml('<b></b>'), '');
});

test('MTCUTE_FULL_NETWORK_OPTIONS provides full socket counts for normal and premium', async () => {
  const { MTCUTE_FULL_NETWORK_OPTIONS } = await import('../src/telegram/mediaSender.js');
  const fn = MTCUTE_FULL_NETWORK_OPTIONS.connectionCount!;
  assert.equal(fn('main', 2, false), 0);
  assert.equal(fn('upload', 2, false), 8);
  assert.equal(fn('upload', 2, true), 12);
  assert.equal(fn('download', 2, false), 2);
  assert.equal(fn('download', 2, true), 8);
  assert.equal(fn('downloadSmall', 2, false), 2);
});

test('buildStickerInputMedia builds native WebP and WebM sticker TL payloads', async () => {
  const { buildStickerInputMedia } = await import('../src/telegram/mediaSender.js');
  const fakeUploaded = {
    inputFile: { _: 'inputFile', id: 1 as never, parts: 1, name: 'x', md5Checksum: '' },
    size: 1024,
    mime: 'application/octet-stream',
  } as never;

  const webpMedia = buildStickerInputMedia(fakeUploaded, {
    fileName: 'zalo_sticker_42.webp',
    kind: 'webp',
    width: 512,
    height: 512,
  });
  assert.equal(webpMedia._, 'inputMediaUploadedDocument');
  if (webpMedia._ === 'inputMediaUploadedDocument') {
    assert.equal(webpMedia.mimeType, 'image/webp');
    assert.deepEqual(
      webpMedia.attributes.map((a) => a._),
      ['documentAttributeFilename', 'documentAttributeSticker', 'documentAttributeImageSize'],
    );
  }

  const webmMedia = buildStickerInputMedia(fakeUploaded, {
    fileName: 'zalo_sticker_99.webm',
    kind: 'webm',
    width: 512,
    height: 512,
    duration: 2,
  });
  assert.equal(webmMedia._, 'inputMediaUploadedDocument');
  if (webmMedia._ === 'inputMediaUploadedDocument') {
    assert.equal(webmMedia.mimeType, 'video/webm');
    assert.deepEqual(
      webmMedia.attributes.map((a) => a._),
      ['documentAttributeFilename', 'documentAttributeSticker', 'documentAttributeVideo'],
    );
  }
});

test('formatBotNoticeHtml escapes HTML, ensures trailing punctuation, and wraps in italics', async () => {
  const { formatBotNoticeHtml } = await import('../src/telegram/handlerContext.js');
  assert.equal(
    formatBotNoticeHtml('❌ Lỗi <test>'),
    '<i>❌ Lỗi &lt;test&gt;.</i>',
  );
  assert.equal(
    formatBotNoticeHtml('✅ Đã hoàn tất.'),
    '<i>✅ Đã hoàn tất.</i>',
  );
  assert.equal(
    formatBotNoticeHtml('⏳ Đang xử lý...'),
    '<i>⏳ Đang xử lý...</i>',
  );
  assert.equal(formatBotNoticeHtml('   '), '');
});
