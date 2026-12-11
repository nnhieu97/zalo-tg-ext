import {
  InputMedia,
  type FileDownloadLocation,
  type InputMediaLike,
  type Message,
  type ReplyMarkup,
  type TelegramClient,
  type UploadedFile,
  type tl,
} from '@mtcute/node';
import { mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  cleanTemp,
  convertToOggOpus,
  isOggOpusFile,
  probeOggOpusInfo,
  sanitizeFileName,
  telegramMediaBatches,
} from '../utils/media.js';
import { getSharedTempDir } from '../utils/sharedTemp.js';
import { toMtcuteHtml } from './html.js';

/**
 * Full-socket MTProto network profile shared by botClient and userClient.
 * Non-main connections close automatically after 5 minutes of inactivity.
 */
export const MTCUTE_FULL_NETWORK_OPTIONS: {
  inactivityTimeout: number;
  connectionCount: (
    kind: 'main' | 'upload' | 'download' | 'downloadSmall',
    dcId: number,
    isPremium: boolean,
  ) => number;
} = {
  inactivityTimeout: 5 * 60_000,
  connectionCount: (kind, _dcId, isPremium) => {
    switch (kind) {
      case 'main':
        return 0;
      case 'upload':
        return isPremium ? 12 : 8;
      case 'download':
        return isPremium ? 8 : 2;
      case 'downloadSmall':
        return 2;
    }
  },
};

export type SendRpcWrapper = <T>(rpc: () => Promise<T>) => Promise<T>;

export interface TgSendOptions {
  threadId?: number;
  replyTo?: number;
  silent?: boolean;
  caption?: string;
  fileName?: string;
  fileMime?: string;
  title?: string;
  address?: string;
  width?: number;
  height?: number;
  duration?: number;
  waveform?: number[];
  disableWebPreview?: boolean;
  replyMarkup?: ReplyMarkup;
  /** Optional wrapper applied ONLY to the final send RPC (after file upload). */
  wrapSend?: SendRpcWrapper;
}

const directSend: SendRpcWrapper = (rpc) => rpc();

/**
 * Upload a local file (or Buffer) using adaptive chunk sizes up to 512 KB
 * and 4 pipelined requests per upload socket.
 */
export async function uploadLocalFile(
  client: TelegramClient,
  localPathOrBuffer: string | Buffer,
  fileName?: string,
  requirePhotoMeta = false,
  fileMime?: string,
): Promise<UploadedFile> {
  if (Buffer.isBuffer(localPathOrBuffer)) {
    const size = localPathOrBuffer.length;
    const partSize = size >= 4 * 1024 * 1024 ? 512 : size >= 1 * 1024 * 1024 ? 256 : 128;
    return client.uploadFile({
      file: localPathOrBuffer,
      fileName,
      fileMime,
      fileSize: size,
      partSize,
      requestsPerConnection: 4,
      requireFileSize: requirePhotoMeta,
      requireExtension: requirePhotoMeta,
    });
  }

  const cleanPath = localPathOrBuffer.startsWith('file:')
    ? localPathOrBuffer.slice(5)
    : localPathOrBuffer;
  let partSize = 128;
  try {
    const { size } = await stat(cleanPath);
    if (size >= 4 * 1024 * 1024) partSize = 512;
    else if (size >= 1 * 1024 * 1024) partSize = 256;
  } catch {
    /* fallback to 128 KB */
  }

  return client.uploadFile({
    file: cleanPath,
    fileName,
    fileMime,
    partSize,
    requestsPerConnection: 4,
    requireFileSize: requirePhotoMeta,
    requireExtension: requirePhotoMeta,
  });
}

function buildSendParams(opts: TgSendOptions) {
  return {
    ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
    ...(opts.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
    ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
    ...(opts.replyMarkup !== undefined ? { replyMarkup: opts.replyMarkup } : {}),
  };
}

export async function sendHtmlText(
  client: TelegramClient,
  chatId: number,
  htmlText: string,
  opts: TgSendOptions = {},
): Promise<Message> {
  const wrap = opts.wrapSend ?? directSend;
  return wrap(() =>
    client.sendText(chatId, toMtcuteHtml(htmlText), {
      ...buildSendParams(opts),
      ...(opts.disableWebPreview !== undefined ? { disableWebPreview: opts.disableWebPreview } : {}),
    }),
  );
}

export async function sendPhotoFile(
  client: TelegramClient,
  chatId: number,
  localPathOrBuffer: string | Buffer,
  opts: TgSendOptions = {},
): Promise<Message> {
  const base = Buffer.isBuffer(localPathOrBuffer)
    ? 'photo.jpg'
    : path.basename(localPathOrBuffer);
  const fileName = opts.fileName ?? (path.extname(base) ? base : `${base}.jpg`);
  const uploaded = await uploadLocalFile(client, localPathOrBuffer, fileName, true);
  const wrap = opts.wrapSend ?? directSend;
  return wrap(() =>
    client.sendMedia(
      chatId,
      InputMedia.photo(uploaded, {
        caption: opts.caption ? toMtcuteHtml(opts.caption) : undefined,
      }),
      buildSendParams(opts),
    ),
  );
}

export async function sendPhotoGroup(
  client: TelegramClient,
  chatId: number,
  items: Array<{ localPath: string; caption?: string }>,
  opts: TgSendOptions = {},
): Promise<Message[]> {
  if (items.length === 0) return [];
  const batches = telegramMediaBatches(items, 10);
  const wrap = opts.wrapSend ?? directSend;
  const allSent: Message[] = [];

  for (const batch of batches) {
    if (batch.length === 1) {
      const item = batch[0]!;
      const msg = await sendPhotoFile(client, chatId, item.localPath, {
        ...opts,
        caption: item.caption,
      });
      allSent.push(msg);
      continue;
    }

    const uploadedItems: InputMediaLike[] = await Promise.all(
      batch.map(async (item) => {
        const base = path.basename(item.localPath);
        const fileName = path.extname(base) ? base : `${base}.jpg`;
        const uploaded = await uploadLocalFile(client, item.localPath, fileName, true);
        return InputMedia.photo(uploaded, {
          caption: item.caption ? toMtcuteHtml(item.caption) : undefined,
        });
      }),
    );

    const sentBatch = await wrap(() =>
      client.sendMediaGroup(chatId, uploadedItems, {
        ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
        ...(opts.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
        ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
      }),
    );
    allSent.push(...sentBatch);
  }

  return allSent;
}

export async function sendVideoFile(
  client: TelegramClient,
  chatId: number,
  localPath: string,
  opts: TgSendOptions = {},
): Promise<Message> {
  const rawExt = path.extname(localPath).toLowerCase();
  const videoExt = rawExt && rawExt !== '.bin' ? rawExt : '.mp4';
  const fileName = opts.fileName ?? `video_${Date.now()}${videoExt}`;
  const uploaded = await uploadLocalFile(client, localPath, fileName);
  const wrap = opts.wrapSend ?? directSend;
  return wrap(() =>
    client.sendMedia(
      chatId,
      InputMedia.video(uploaded, {
        fileName,
        supportsStreaming: true,
        caption: opts.caption ? toMtcuteHtml(opts.caption) : undefined,
      }),
      buildSendParams(opts),
    ),
  );
}

export async function sendVoiceFile(
  client: TelegramClient,
  chatId: number,
  localPath: string,
  opts: TgSendOptions = {},
): Promise<Message> {
  const alreadyOpus = await isOggOpusFile(localPath);
  let uploadPath = localPath;
  let convertedPath: string | undefined;
  let duration = opts.duration;
  let waveform = opts.waveform;

  if (!alreadyOpus) {
    const converted = await convertToOggOpus(localPath);
    convertedPath = converted.path;
    uploadPath = converted.path;
    duration ??= converted.duration;
    waveform ??= converted.waveform;
  } else if (duration === undefined || waveform === undefined) {
    try {
      const probed = await probeOggOpusInfo(localPath);
      duration ??= probed.duration;
      waveform ??= probed.waveform;
    } catch { /* proceed with upload even if probe fails */ }
  }

  try {
    const fileName = alreadyOpus
      ? (opts.fileName ?? (path.basename(localPath).endsWith('.ogg') ? path.basename(localPath) : `voice_${Date.now()}.ogg`))
      : `voice_${Date.now()}.ogg`;
    const uploaded = await uploadLocalFile(client, uploadPath, fileName);
    const wrap = opts.wrapSend ?? directSend;
    return await wrap(() =>
      client.sendMedia(
        chatId,
        InputMedia.voice(uploaded, {
          duration,
          ...(waveform && waveform.length > 0 ? { waveform } : {}),
          caption: opts.caption ? toMtcuteHtml(opts.caption) : undefined,
        }),
        buildSendParams(opts),
      ),
    );
  } finally {
    if (convertedPath) await cleanTemp(convertedPath);
  }
}

export async function sendAnimationFile(
  client: TelegramClient,
  chatId: number,
  localPath: string,
  opts: TgSendOptions = {},
): Promise<Message> {
  const fileName = opts.fileName ?? path.basename(localPath);
  const uploaded = await uploadLocalFile(client, localPath, fileName, false, opts.fileMime);
  return sendUploadedAnimationFile(client, chatId, uploaded, { ...opts, fileName });
}

export async function sendUploadedAnimationFile(
  client: TelegramClient,
  chatId: number,
  uploaded: UploadedFile,
  opts: TgSendOptions = {},
): Promise<Message> {
  const wrap = opts.wrapSend ?? directSend;
  return wrap(() =>
    client.sendMedia(
      chatId,
      InputMedia.animation(uploaded, {
        fileName: opts.fileName,
        width: opts.width,
        height: opts.height,
        duration: opts.duration,
        caption: opts.caption ? toMtcuteHtml(opts.caption) : undefined,
      }),
      buildSendParams(opts),
    ),
  );
}

export async function sendDocumentFile(
  client: TelegramClient,
  chatId: number,
  localPathOrBuffer: string | Buffer,
  opts: TgSendOptions = {},
): Promise<Message> {
  const fileName = opts.fileName ?? (Buffer.isBuffer(localPathOrBuffer) ? `file_${Date.now()}.bin` : path.basename(localPathOrBuffer));
  const uploaded = await uploadLocalFile(client, localPathOrBuffer, fileName);
  const wrap = opts.wrapSend ?? directSend;
  return wrap(() =>
    client.sendMedia(
      chatId,
      InputMedia.document(uploaded, {
        fileName,
        caption: opts.caption ? toMtcuteHtml(opts.caption) : undefined,
      }),
      buildSendParams(opts),
    ),
  );
}

export type StickerMediaKind = 'webp' | 'webm';

export function buildStickerInputMedia(
  uploaded: UploadedFile,
  opts: {
    fileName: string;
    kind: StickerMediaKind;
    width?: number;
    height?: number;
    duration?: number;
  },
): tl.TypeInputMedia {
  const attributes: tl.TypeDocumentAttribute[] = [
    { _: 'documentAttributeFilename', fileName: opts.fileName },
    { _: 'documentAttributeSticker', stickerset: { _: 'inputStickerSetEmpty' }, alt: '' },
  ];

  if (opts.kind === 'webm') {
    attributes.push({
      _: 'documentAttributeVideo',
      w: opts.width ?? 512,
      h: opts.height ?? 512,
      duration: opts.duration ?? 1,
      supportsStreaming: true,
    });
  } else if (opts.width && opts.height) {
    attributes.push({
      _: 'documentAttributeImageSize',
      w: opts.width,
      h: opts.height,
    });
  }

  return {
    _: 'inputMediaUploadedDocument',
    file: uploaded.inputFile,
    mimeType: opts.kind === 'webm' ? 'video/webm' : 'image/webp',
    attributes,
  };
}

export async function uploadStickerFile(
  client: TelegramClient,
  localPath: string,
  opts: { fileName?: string; kind?: StickerMediaKind } = {},
): Promise<{ uploaded: UploadedFile; fileName: string; kind: StickerMediaKind }> {
  const kind: StickerMediaKind = opts.kind
    ?? (path.extname(opts.fileName ?? localPath).toLowerCase() === '.webm' ? 'webm' : 'webp');
  const defaultExt = kind === 'webm' ? '.webm' : '.webp';
  const fileName = opts.fileName ?? `sticker_${Date.now()}${defaultExt}`;
  const fileMime = kind === 'webm' ? 'video/webm' : 'image/webp';
  const uploaded = await uploadLocalFile(client, localPath, fileName, false, fileMime);
  return { uploaded, fileName, kind };
}

export async function sendUploadedStickerFile(
  client: TelegramClient,
  chatId: number,
  uploaded: UploadedFile,
  opts: TgSendOptions & { kind?: StickerMediaKind } = {},
): Promise<Message> {
  const kind: StickerMediaKind = opts.kind
    ?? (opts.fileMime === 'video/webm' || path.extname(opts.fileName ?? '').toLowerCase() === '.webm'
      ? 'webm'
      : 'webp');
  const fileName = opts.fileName ?? `sticker_${Date.now()}${kind === 'webm' ? '.webm' : '.webp'}`;
  const inputMedia = buildStickerInputMedia(uploaded, {
    fileName,
    kind,
    width: opts.width,
    height: opts.height,
    duration: opts.duration,
  });
  const wrap = opts.wrapSend ?? directSend;
  return wrap(() => client.sendMedia(chatId, inputMedia, buildSendParams(opts)));
}

export async function sendStickerFile(
  client: TelegramClient,
  chatId: number,
  localPath: string,
  opts: TgSendOptions = {},
): Promise<Message> {
  const { uploaded, fileName, kind } = await uploadStickerFile(client, localPath, {
    fileName: opts.fileName,
    kind: opts.fileMime === 'video/webm' ? 'webm' : undefined,
  });
  return sendUploadedStickerFile(client, chatId, uploaded, { ...opts, fileName, kind });
}

export async function sendLocationMedia(
  client: TelegramClient,
  chatId: number,
  latitude: number,
  longitude: number,
  opts: TgSendOptions = {},
): Promise<Message> {
  const wrap = opts.wrapSend ?? directSend;
  if (opts.title && opts.address) {
    try {
      return await wrap(() =>
        client.sendMedia(
          chatId,
          InputMedia.venue({
            latitude,
            longitude,
            title: opts.title!,
            address: opts.address!,
          }),
          buildSendParams(opts),
        ),
      );
    } catch {
      /* fallback to plain geo below */
    }
  }
  return wrap(() =>
    client.sendMedia(chatId, InputMedia.geo(latitude, longitude), buildSendParams(opts)),
  );
}

export async function sendPollMedia(
  client: TelegramClient,
  chatId: number,
  poll: {
    question: string;
    answers: string[];
    isAnonymous?: boolean;
    multiple?: boolean;
  },
  opts: TgSendOptions = {},
): Promise<Message> {
  const wrap = opts.wrapSend ?? directSend;
  return wrap(() =>
    client.sendMedia(
      chatId,
      InputMedia.poll({
        question: poll.question,
        answers: poll.answers,
        public: !(poll.isAnonymous ?? false),
        multiple: poll.multiple ?? false,
      }),
      buildSendParams(opts),
    ),
  );
}

/**
 * Download a Telegram media object directly via MTProto into a unique temp file.
 * Supports up to 2 GB without needing a Local Bot API server.
 */
export async function downloadTelegramMediaToTemp(
  client: TelegramClient,
  location: FileDownloadLocation,
  fileName?: string,
): Promise<string> {
  const tmpDir = getSharedTempDir('zalo-tg');
  mkdirSync(tmpDir, { recursive: true });
  const baseName = sanitizeFileName(fileName ?? `tg_${Date.now()}`);
  const destPath = path.join(
    tmpDir,
    `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${baseName}`,
  );
  await client.downloadToFile(destPath, location);
  return destPath;
}
