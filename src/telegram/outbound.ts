import type { Dispatcher, MessageContext } from '@mtcute/dispatcher';
import type { FileLocation } from '@mtcute/node';
import path from 'path';
import { ThreadType, type SendMessageResponse } from 'zca-js';
import type { ZaloAPI } from '../zalo/types.js';
import { config } from '../config.js';
import {
  mediaGroupStore,
  msgStore,
  pollStore,
  sentMsgStore,
  store,
  type MediaGroupItem,
} from '../store.js';
import {
  cleanTemp,
  convertStickerToPng,
  convertTgsToGif,
  convertToM4a,
  convertWebmToGif,
  extractVideoThumbnail,
  formatBytes,
  getFileSize,
  LARGE_MEDIA_LOG_BYTES,
} from '../utils/media.js';
import { isTransientNetworkError, withZaloRetry } from '../utils/zaloRetry.js';
import { getBotClient } from './botClient.js';
import { consumeSetupTextAndAdvance } from './setupWizard.js';
import { consumeInfoAvatarUpload } from './infoPanel.js';
import { downloadTelegramMediaToTemp, sendPollMedia } from './mediaSender.js';
import {
  buildReplyAutoMention,
  getReplyToMsgId,
  getTopicId,
  getZaloQuote,
  isFromBot,
  refreshPollScore,
  resolveTgMentions,
  sendBotNotice,
  splitLongText,
  type TelegramBridgeState,
} from './handlerContext.js';

function sanitizeFileName(name: string, fallback: string): string {
  const base = path.basename((name || fallback).trim()).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  return base || fallback;
}

/** Combine user text/caption with optional auto-mention on group replies + resolved mentions. */
function prepareZaloTextAndMentions(
  rawText: string,
  entities: MessageContext['entities'],
  replyToMsgId: number | undefined,
  zaloId: string,
  threadType: ThreadType,
): { text: string; mentions: Array<{ pos: number; uid: string; len: number }> } {
  let text = rawText;
  let mentions = resolveTgMentions(text, entities, threadType === ThreadType.Group, zaloId);

  const autoMention = buildReplyAutoMention(replyToMsgId, threadType);
  if (autoMention) {
    const shift = autoMention.prefix.length;
    mentions = [
      autoMention.mention,
      ...mentions.map((m) => ({ ...m, pos: m.pos + shift })),
    ];
    text = `${autoMention.prefix}${text}`;
  }

  return { text, mentions };
}

/**
 * Track sent Zalo message ID(s) in both `sentMsgStore` and `msgStore` so
 * subsequent Zalo self-echoes hydrate `cliMsgId` for reactions, 🙈 recall,
 * and quoted replies. Returns the saved Zalo IDs (empty if Zalo confirmed none).
 */
function recordSentMessage(
  tgMsgId: number,
  resp: SendMessageResponse | { msgIds: Array<string | number> } | null | undefined,
  zaloId: string,
  threadType: 0 | 1,
  api?: ZaloAPI | null,
  contentPreview: string | Record<string, unknown> = '',
): string[] {
  const rawIds: (string | number)[] = [];
  if (resp && 'msgIds' in resp) {
    rawIds.push(...resp.msgIds);
  } else {
    if (resp?.message?.msgId !== undefined) rawIds.push(resp.message.msgId);
    for (const att of resp?.attachment ?? []) {
      if (att?.msgId !== undefined) rawIds.push(att.msgId);
    }
  }
  if (rawIds.length === 0) return [];

  sentMsgStore.save(tgMsgId, { msgIds: rawIds, zaloId, threadType });
  const stringIds = rawIds.map((id) => String(id)).filter((id) => id && id !== '0');
  if (stringIds.length > 0) {
    msgStore.save(tgMsgId, stringIds, {
      msgId: stringIds[0]!,
      cliMsgId: '',
      uidFrom: String(api?.getOwnId?.() ?? ''),
      ts: String(Math.floor(Date.now() / 1000)),
      msgType: 'webchat',
      content: contentPreview,
      ttl: 0,
      zaloId,
      threadType,
    });
    const tid = threadType === 1 ? store.getTopicByZalo(zaloId, 1) : undefined;
    if (tid !== undefined) store.setLeft(tid, false);
  }
  return stringIds;
}

/** Upload an audio attachment with timeout and retry when zca-js returns empty results. */
async function uploadVoiceAttachmentWithRetry(
  api: ZaloAPI,
  filePath: string,
  zaloId: string,
  threadType: 0 | 1,
): Promise<string> {
  const UPLOAD_TIMEOUT_MS = 30_000;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const uploaded = await withZaloRetry(
      () => Promise.race([
        api.uploadAttachment([filePath], zaloId, threadType),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('uploadAttachment timed out after 30s')), UPLOAD_TIMEOUT_MS);
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); }),
      'uploadAttachment',
    );
    const first = uploaded[0] as { fileUrl?: string; url?: string } | undefined;
    const voiceUrl = first?.fileUrl ?? first?.url;
    if (voiceUrl) return voiceUrl;

    console.warn(`[TG→Zalo] uploadAttachment returned no fileUrl (attempt ${attempt}/2):`, JSON.stringify(uploaded));
    if (attempt < 2) await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('No fileUrl returned from uploadAttachment');
}

/** Send one or more local attachments to Zalo with transient retry + cleanup. */
async function sendAttachmentsToZalo(
  api: ZaloAPI,
  msg: MessageContext,
  filePaths: string[],
  caption: string,
  mentions: Array<{ pos: number; uid: string; len: number }>,
  zaloId: string,
  threadType: 0 | 1,
  replyToMsgId: number | undefined,
  extraCleanPaths: string[] = [],
  logMeta?: { kind: string; topicId: number; sizeBytes?: number },
): Promise<void> {
  const quote = getZaloQuote(replyToMsgId, zaloId);

  sentMsgStore.markSending(zaloId);
  try {
    const resp = await withZaloRetry(
      () => api.sendMessage(
        {
          msg: caption,
          attachments: filePaths,
          ...(mentions.length > 0 ? { mentions } : {}),
          ...(quote ? { quote } : {}),
        },
        zaloId,
        threadType,
      ),
      'sendMessage',
    );
    const recorded = recordSentMessage(
      msg.id,
      resp,
      zaloId,
      threadType,
      api,
      caption || `[${logMeta?.kind ?? 'Attachment'}]`,
    );
    if (recorded.length === 0) {
      throw new Error('Zalo upload/send returned no msgId (uploadAttachment empty)');
    }
    if (logMeta) {
      const zaloMsgId = resp?.attachment?.[0]?.msgId ?? resp?.message?.msgId ?? '';
      const sizeStr = logMeta.sizeBytes ? ` size=${formatBytes(logMeta.sizeBytes)}` : '';
      console.log(`[TG→Zalo] ${logMeta.kind} sent: topic=${logMeta.topicId}${zaloMsgId ? ` zaloMsgId=${zaloMsgId}` : ''}${sizeStr}`);
    }
  } finally {
    sentMsgStore.unmarkSending(zaloId);
    for (const p of filePaths) await cleanTemp(p, logMeta ? '[TG→Zalo]' : undefined);
    for (const p of extraCleanPaths) await cleanTemp(p);
  }
}

/** Flush buffered Telegram album items as a single Zalo multi-attachment message. */
async function flushMediaGroup(
  api: ZaloAPI,
  items: MediaGroupItem[],
  topicId: number,
  zaloId: string,
  threadType: 0 | 1,
  replyToMsgId: number | undefined,
): Promise<void> {
  const bot = getBotClient();
  const downloaded: string[] = [];
  let hasLarge = false;
  let totalBytes = 0;
  try {
    for (const item of items) {
      if (!item.media) continue;
      if ((item.fileSize ?? 0) >= LARGE_MEDIA_LOG_BYTES) {
        hasLarge = true;
        console.log(`[TG→Zalo] Album item download: topic=${topicId} file="${item.fname}" size=${formatBytes(item.fileSize!)}`);
      }
      const p = await downloadTelegramMediaToTemp(bot, item.media, item.fname);
      downloaded.push(p);
      const sz = await getFileSize(p);
      totalBytes += sz;
      if (sz >= LARGE_MEDIA_LOG_BYTES) hasLarge = true;
    }
    if (downloaded.length === 0) return;
    if (hasLarge) {
      console.log(`[TG→Zalo] Album upload: topic=${topicId} items=${downloaded.length} size=${formatBytes(totalBytes)}`);
    }

    const firstWithCaption = items.find((i) => i.caption && i.caption.trim().length > 0);
    const rawCaption = firstWithCaption?.caption ?? '';
    let caption = rawCaption;
    let mentions = firstWithCaption?.captionMentions ?? [];

    const autoMention = buildReplyAutoMention(replyToMsgId, threadType);
    if (autoMention) {
      const shift = autoMention.prefix.length;
      mentions = [
        autoMention.mention,
        ...mentions.map((m) => ({ ...m, pos: m.pos + shift })),
      ];
      caption = `${autoMention.prefix}${caption}`;
    }

    const quote = getZaloQuote(replyToMsgId, zaloId);
    sentMsgStore.markSending(zaloId);
    try {
      const resp = await withZaloRetry(
        () => api.sendMessage(
          {
            msg: caption,
            attachments: downloaded,
            ...(mentions.length > 0 ? { mentions } : {}),
            ...(quote ? { quote } : {}),
          },
          zaloId,
          threadType,
        ),
        'sendMessage',
      );
      const primaryTgId = firstWithCaption?.tgMsgId ?? items[0]?.tgMsgId;
      if (primaryTgId) {
        recordSentMessage(primaryTgId, resp, zaloId, threadType, api, rawCaption || '[Album]');
      }
      if (hasLarge) {
        console.log(`[TG→Zalo] Album sent: topic=${topicId} items=${downloaded.length} size=${formatBytes(totalBytes)}`);
      }
    } finally {
      sentMsgStore.unmarkSending(zaloId);
    }
  } catch (err) {
    console.error('[TG→Zalo] Album flush failed:', err);
    await sendBotNotice(config.telegram.groupId, `❌ Lỗi gửi album sang Zalo: ${String(err)}.`, { replyTo: topicId }).catch(() => undefined);
  } finally {
    for (const p of downloaded) await cleanTemp(p, hasLarge ? '[TG→Zalo]' : undefined);
  }
}

/** Handle sending Telegram poll to Zalo and creating companion score tracking. */
async function handleOutboundPoll(
  api: ZaloAPI,
  msg: MessageContext,
  topicId: number,
  zaloId: string,
  threadType: 0 | 1,
): Promise<void> {
  const poll = msg.media;
  if (!poll || poll.type !== 'poll') return;
  if (threadType !== ThreadType.Group) {
    await sendBotNotice(config.telegram.groupId, '⚠️ Zalo chỉ hỗ trợ bình chọn trong nhóm.', { replyTo: topicId });
    return;
  }

  try {
    const created = await withZaloRetry(
      () => api.createPoll({
        question: poll.question,
        options: poll.answers.map((a) => a.text),
        allowMultiChoices: poll.isMultiple,
        isAnonymous: !poll.isPublic,
        allowAddNewOption: poll.canAddAnswers,
        hideVotePreview: poll.hideResultsUntilClose,
      }, zaloId),
      'createPoll',
    );

    const rawOptions = (created as { options?: Array<{ vote_option_id?: number; content?: string }> }).options ?? [];
    const options: Array<{ option_id: number; content: string }> = rawOptions.map((opt, idx) => ({
      option_id: opt.vote_option_id ?? idx,
      content: opt.content ?? poll.answers[idx]?.text ?? '',
    }));

    // Mirror as a bot-owned Telegram poll so mtcute receives PollVoteUpdate/PollUpdate
    const mirrored = await sendPollMedia(
      getBotClient(),
      config.telegram.groupId,
      {
        question: poll.question,
        answers: options.map((o) => o.content),
        isAnonymous: !poll.isPublic,
        multiple: poll.isMultiple,
      },
      { threadId: topicId },
    ).catch(() => null);

    const botPollMedia = mirrored?.media?.type === 'poll' ? mirrored.media : null;
    const scoreMsg = await sendBotNotice(
      config.telegram.groupId,
      '📊 Đang tải kết quả bình chọn...',
      { replyTo: mirrored?.id ?? msg.id },
    );

    const entry = {
      pollId: created.poll_id,
      zaloGroupId: zaloId,
      tgPollMsgId: mirrored?.id ?? msg.id,
      tgOrigPollMsgId: msg.id,
      tgPollUUID: botPollMedia ? botPollMedia.id.toString() : poll.id.toString(),
      tgScoreMsgId: scoreMsg.id,
      tgThreadId: topicId,
      options,
    };
    pollStore.save(entry);
    if (threadType === 1) store.setLeft(topicId, false);
    await refreshPollScore(entry, api);
  } catch (err) {
    await sendBotNotice(config.telegram.groupId, `❌ Lỗi tạo bình chọn trên Zalo: ${String(err)}.`, { replyTo: topicId }).catch(() => undefined);
  }
}

/** Register outbound Telegram → Zalo message forwarding handler on Dispatcher. */
export function registerOutboundHandler(dp: Dispatcher, state: TelegramBridgeState): void {
  dp.onNewMessage(async (msg) => {
    if (msg.isService) return;
    if (msg.chat.id !== config.telegram.groupId) return;

    // Intercept interactive /setup text prompts before normal topic routing
    if (msg.text && !msg.media && !msg.text.startsWith('/')) {
      const handledSetup = await consumeSetupTextAndAdvance(msg.sender.id, msg.text);
      if (handledSetup) return;
    }

    if (isFromBot(msg)) return;
    if (msg.text?.startsWith('/')) return;

    // Intercept pending /info 2-minute group avatar upload before forwarding to Zalo
    if (msg.media && await consumeInfoAvatarUpload(msg, state)) return;

    const topicId = getTopicId(msg);
    if (!topicId) return;

    if (sentMsgStore.isUserBotEcho(msg.id)) return;
    await sentMsgStore.waitForUserBotSends(topicId, msg.id);
    if (sentMsgStore.isUserBotEcho(msg.id)) return;

    const entry = store.getEntryByTopic(topicId);
    if (!entry) return;

    const api = state.currentApi;
    if (!api) {
      console.warn(`[TG→Zalo] Skip outbound: Zalo API not connected (topic=${topicId})`);
      await sendBotNotice(config.telegram.groupId, '❌ Zalo chưa kết nối. Dùng /login để đăng nhập.', { replyTo: topicId }).catch(() => undefined);
      return;
    }

    const bot = getBotClient();
    const { zaloId, type: threadType } = entry;
    const replyToMsgId = getReplyToMsgId(msg);
    const media = msg.media;

    try {
      // ── 1. Plain text / WebPage preview ────────────────────────────────────
      if (!media || media.type === 'webpage') {
        const rawText = msg.text ?? '';
        if (!rawText) return;

        const { text, mentions } = prepareZaloTextAndMentions(
          rawText,
          msg.entities,
          replyToMsgId,
          zaloId,
          threadType,
        );
        const quote = getZaloQuote(replyToMsgId, zaloId);
        const chunks = splitLongText(text);

        sentMsgStore.markSending(zaloId);
        try {
          let firstZaloMsgId: string | undefined;
          for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            const chunkMentions = i === 0
              ? mentions.filter((m) => m.pos + m.len <= chunk.length)
              : undefined;
            const resp = await withZaloRetry(
              () => api.sendMessage(
                {
                  msg: chunk,
                  ...(chunkMentions && chunkMentions.length > 0 ? { mentions: chunkMentions } : {}),
                  ...(i === 0 && quote ? { quote } : {}),
                },
                zaloId,
                threadType,
              ),
              'sendMessage',
            );
            if (i === 0) {
              firstZaloMsgId = recordSentMessage(msg.id, resp, zaloId, threadType, api, chunk)[0];
              if (!firstZaloMsgId) {
                console.warn('[TG→Zalo] sendMessage returned no msgId:', JSON.stringify(resp));
              }
            }
          }
          console.log(`[TG→Zalo] Text sent: topic=${topicId} zaloMsgId=${firstZaloMsgId ?? '?'} len=${text.length}`);
        } finally {
          sentMsgStore.unmarkSending(zaloId);
        }
        return;
      }

      const rawCaption = msg.text ?? '';
      const preparedCaption = prepareZaloTextAndMentions(
        rawCaption,
        msg.entities,
        replyToMsgId,
        zaloId,
        threadType,
      );

      // ── 2. Grouped album (photo / video) ──────────────────────────────────
      if (msg.groupedIdUnique && (media.type === 'photo' || (media.type === 'video' && !media.isAnimation && !media.isLegacyGif))) {
        const isVideo = media.type === 'video';
        const fname = isVideo
          ? sanitizeFileName(media.fileName || '', `video_${msg.id}.mp4`)
          : `photo_${msg.id}.jpg`;

        const item: MediaGroupItem = {
          fileId: media.fileId,
          media: media as FileLocation,
          fname,
          fileSize: media.fileSize ?? undefined,
          caption: rawCaption || undefined,
          captionMentions: rawCaption
            ? resolveTgMentions(rawCaption, msg.entities, threadType === ThreadType.Group, zaloId)
            : undefined,
          tgMsgId: msg.id,
          isVideo,
          ...(isVideo ? {
            videoWidth: media.width || undefined,
            videoHeight: media.height || undefined,
            videoDuration: media.duration || undefined,
          } : {}),
        };

        mediaGroupStore.add(
          msg.groupedIdUnique,
          item,
          { topicId, zaloId, threadType, replyToMsgId },
          (items, meta) => {
            if (state.currentApi) {
              void flushMediaGroup(
                state.currentApi,
                items,
                meta.topicId,
                meta.zaloId,
                meta.threadType,
                meta.replyToMsgId,
              );
            }
          },
        );
        return;
      }

      // ── 3. Photo ───────────────────────────────────────────────────────────
      if (media.type === 'photo') {
        const tempPath = await downloadTelegramMediaToTemp(bot, media, `photo_${msg.id}.jpg`);
        await sendAttachmentsToZalo(
          api,
          msg,
          [tempPath],
          preparedCaption.text,
          preparedCaption.mentions,
          zaloId,
          threadType,
          replyToMsgId,
        );
        return;
      }

      // ── 4. Animation (GIF / MP4 animation) ────────────────────────────────
      if (media.type === 'video' && (media.isAnimation || media.isLegacyGif)) {
        const ext = media.mimeType?.includes('gif') ? 'gif' : 'mp4';
        const fname = sanitizeFileName(media.fileName || '', `animation_${msg.id}.${ext}`);
        const hintedLarge = (media.fileSize ?? 0) >= LARGE_MEDIA_LOG_BYTES;
        if (hintedLarge) {
          console.log(`[TG→Zalo] Animation download: topic=${topicId} file="${fname}" size=${formatBytes(media.fileSize!)}`);
        }
        const tempPath = await downloadTelegramMediaToTemp(bot, media, fname);
        const actualSize = await getFileSize(tempPath);
        const isLarge = hintedLarge || actualSize >= LARGE_MEDIA_LOG_BYTES;
        if (isLarge) {
          console.log(`[TG→Zalo] Animation upload: topic=${topicId} path=${tempPath} size=${formatBytes(actualSize)}`);
        }
        await sendAttachmentsToZalo(
          api,
          msg,
          [tempPath],
          preparedCaption.text,
          preparedCaption.mentions,
          zaloId,
          threadType,
          replyToMsgId,
          [],
          isLarge ? { kind: 'Animation', topicId, sizeBytes: actualSize } : undefined,
        );
        return;
      }

      // ── 5. Video ───────────────────────────────────────────────────────────
      if (media.type === 'video') {
        const fname = sanitizeFileName(media.fileName || '', `video_${msg.id}.mp4`);
        console.log(`[TG→Zalo] Video download: topic=${topicId} file="${fname}"${media.fileSize ? ` size=${formatBytes(media.fileSize)}` : ''}`);
        const videoPath = await downloadTelegramMediaToTemp(bot, media, fname);
        const videoSize = (await getFileSize(videoPath)) || media.fileSize || 0;
        console.log(`[TG→Zalo] Video upload: topic=${topicId} path=${videoPath} size=${formatBytes(videoSize)}`);
        const thumbPath = await extractVideoThumbnail(videoPath);

        if (thumbPath) {
          sentMsgStore.markSending(zaloId);
          try {
            const uploaded = await withZaloRetry(
              () => api.uploadAttachment([videoPath, thumbPath], zaloId, threadType),
              'uploadAttachment',
            );
            const videoUp = uploaded.find((u: { fileType: string }) => u.fileType === 'video') as { fileUrl?: string } | undefined;
            const thumbUp = uploaded.find((u: { fileType: string }) => u.fileType === 'image') as { normalUrl?: string; thumbUrl?: string; hdUrl?: string } | undefined;
            const thumbnailUrl = thumbUp?.normalUrl ?? thumbUp?.hdUrl ?? thumbUp?.thumbUrl;
            if (videoUp?.fileUrl && thumbnailUrl) {
              const resp = await withZaloRetry(
                () => api.sendVideo({
                  msg: preparedCaption.text,
                  videoUrl: videoUp.fileUrl!,
                  thumbnailUrl,
                  width: media.width || undefined,
                  height: media.height || undefined,
                  duration: media.duration ? Math.round(media.duration * 1000) : undefined,
                }, zaloId, threadType),
                'sendVideo',
              );
              recordSentMessage(
                msg.id,
                { msgIds: [resp.msgId] },
                zaloId,
                threadType,
                api,
                preparedCaption.text || '[Video]',
              );
              console.log(`[TG→Zalo] Video sent: topic=${topicId} zaloMsgId=${resp.msgId} size=${formatBytes(videoSize)}`);
              return;
            }
          } finally {
            sentMsgStore.unmarkSending(zaloId);
            await cleanTemp(videoPath, '[TG→Zalo]');
            await cleanTemp(thumbPath);
          }
        }

        // Fallback when thumbnail extraction or upload split fails
        await sendAttachmentsToZalo(
          api,
          msg,
          [videoPath],
          preparedCaption.text,
          preparedCaption.mentions,
          zaloId,
          threadType,
          replyToMsgId,
          thumbPath ? [thumbPath] : [],
          { kind: 'Video', topicId, sizeBytes: videoSize },
        );
        return;
      }

      // ── 6. Voice ───────────────────────────────────────────────────────────
      if (media.type === 'voice') {
        const fname = `voice_${msg.id}.ogg`;
        console.log(`[TG→Zalo] Voice download: topic=${topicId} file="${fname}"${media.fileSize ? ` size=${formatBytes(media.fileSize)}` : ''}`);
        const oggPath = await downloadTelegramMediaToTemp(bot, media, fname);
        let m4aPath: string | undefined;
        let sentViaVoice = false;

        try {
          m4aPath = await convertToM4a(oggPath);
          const m4aSize = await getFileSize(m4aPath);
          console.log(`[TG→Zalo] Voice upload: topic=${topicId} path=${m4aPath} size=${formatBytes(m4aSize)}`);

          sentMsgStore.markSending(zaloId);
          try {
            const voiceUrl = await uploadVoiceAttachmentWithRetry(api, m4aPath!, zaloId, threadType);
            const resp = await withZaloRetry(() => api.sendVoice({ voiceUrl }, zaloId, threadType), 'sendVoice') as {
              msgId?: string | number;
              message?: { msgId?: string | number };
            };
            const voiceMsgId = resp?.msgId ?? resp?.message?.msgId;
            if (voiceMsgId != null && String(voiceMsgId).length > 0) {
              recordSentMessage(
                msg.id,
                { msgIds: [voiceMsgId] },
                zaloId,
                threadType,
                api,
                '[Voice]',
              );
            }
            sentViaVoice = true;
            console.log(`[TG→Zalo] Voice sent: topic=${topicId} zaloMsgId=${voiceMsgId ?? '?'} size=${formatBytes(m4aSize)}`);
          } finally {
            sentMsgStore.unmarkSending(zaloId);
          }
        } catch (err) {
          console.warn('[TG→Zalo] Voice convert/send failed, falling back to attachment:', err);
          const fallbackPath = m4aPath ?? oggPath;
          const fallbackSize = await getFileSize(fallbackPath);
          await sendAttachmentsToZalo(
            api,
            msg,
            [fallbackPath],
            '',
            [],
            zaloId,
            threadType,
            replyToMsgId,
            fallbackPath === m4aPath ? [oggPath] : [],
            { kind: 'VoiceFallback', topicId, sizeBytes: fallbackSize },
          );
          return;
        } finally {
          await cleanTemp(oggPath, '[TG→Zalo]');
          if (m4aPath && sentViaVoice) await cleanTemp(m4aPath, '[TG→Zalo]');
          else if (m4aPath && !sentViaVoice) await cleanTemp(m4aPath);
        }
        return;
      }

      // ── 7. Sticker (TGS / WebM / WebP) ─────────────────────────────────────
      if (media.type === 'sticker') {
        const ext = media.sourceType === 'animated'
          ? 'tgs'
          : media.sourceType === 'video'
            ? 'webm'
            : 'webp';
        const rawStickerPath = await downloadTelegramMediaToTemp(bot, media, `sticker_${msg.id}.${ext}`);
        let convertedPath: string;
        try {
          if (media.sourceType === 'animated') {
            convertedPath = await convertTgsToGif(rawStickerPath);
          } else if (media.sourceType === 'video') {
            convertedPath = await convertWebmToGif(rawStickerPath);
          } else {
            convertedPath = await convertStickerToPng(rawStickerPath);
          }
        } finally {
          await cleanTemp(rawStickerPath);
        }
        await sendAttachmentsToZalo(
          api,
          msg,
          [convertedPath],
          '',
          [],
          zaloId,
          threadType,
          replyToMsgId,
        );
        return;
      }

      // ── 8. Document / Audio ────────────────────────────────────────────────
      if (media.type === 'document' || media.type === 'audio') {
        const fallback = media.type === 'audio' ? `audio_${msg.id}.mp3` : `file_${msg.id}`;
        const fname = sanitizeFileName(media.fileName || '', fallback);
        const kind = media.type === 'audio' ? 'Audio' : 'File';
        console.log(`[TG→Zalo] ${kind} download: topic=${topicId} file="${fname}"${media.fileSize ? ` size=${formatBytes(media.fileSize)}` : ''}`);
        const docPath = await downloadTelegramMediaToTemp(bot, media, fname);
        const docSize = await getFileSize(docPath);
        if (docSize === 0) {
          await cleanTemp(docPath, '[TG→Zalo]');
          await sendBotNotice(config.telegram.groupId, '❌ Tệp rỗng (0 bytes), không thể gửi sang Zalo.', { replyTo: topicId });
          return;
        }
        console.log(`[TG→Zalo] ${kind} upload: topic=${topicId} path=${docPath} size=${formatBytes(docSize)}`);
        await sendAttachmentsToZalo(
          api,
          msg,
          [docPath],
          preparedCaption.text,
          preparedCaption.mentions,
          zaloId,
          threadType,
          replyToMsgId,
          [],
          { kind, topicId, sizeBytes: docSize },
        );
        return;
      }

      // ── 9. Poll ────────────────────────────────────────────────────────────
      if (media.type === 'poll') {
        await handleOutboundPoll(api, msg, topicId, zaloId, threadType);
        return;
      }

      // ── 10. Location / Venue ───────────────────────────────────────────────
      if (media.type === 'location' || media.type === 'live_location' || media.type === 'venue') {
        const lat = media.type === 'venue' ? media.location.latitude : media.latitude;
        const lng = media.type === 'venue' ? media.location.longitude : media.longitude;
        const label = media.type === 'venue'
          ? `📍 ${media.title}${media.address ? ` — ${media.address}` : ''}\n`
          : '📍 Vị trí: ';
        const text = `${label}https://maps.google.com/?q=${lat},${lng}`;
        sentMsgStore.markSending(zaloId);
        try {
          const resp = await withZaloRetry(() => api.sendMessage({ msg: text }, zaloId, threadType), 'sendMessage');
          const sentIds = recordSentMessage(msg.id, resp, zaloId, threadType, api, text);
          console.log(`[TG→Zalo] Location sent: topic=${topicId} zaloMsgId=${sentIds[0] ?? '?'}`);
        } finally {
          sentMsgStore.unmarkSending(zaloId);
        }
        return;
      }

      // ── 11. Contact ────────────────────────────────────────────────────────
      if (media.type === 'contact') {
        const fullName = [media.firstName, media.lastName].filter(Boolean).join(' ').trim() || 'Liên hệ';
        const text = `👤 Danh bạ: ${fullName}\n📞 SĐT: ${media.phoneNumber}`;
        sentMsgStore.markSending(zaloId);
        try {
          const resp = await withZaloRetry(() => api.sendMessage({ msg: text }, zaloId, threadType), 'sendMessage');
          const sentIds = recordSentMessage(msg.id, resp, zaloId, threadType, api, text);
          console.log(`[TG→Zalo] Contact sent: topic=${topicId} zaloMsgId=${sentIds[0] ?? '?'}`);
        } finally {
          sentMsgStore.unmarkSending(zaloId);
        }
      }
    } catch (err) {
      console.error(`[TG→Zalo] Failed handling ${media?.type ?? 'text'} in topic ${topicId}:`, err);
      const hint = isTransientNetworkError(err) ? ' (lỗi mạng tạm thời)' : '';
      await sendBotNotice(
        config.telegram.groupId,
        `❌ Không thể gửi sang Zalo${hint}: ${String(err)}.`,
        { replyTo: topicId },
      ).catch(() => undefined);
    }
  });
}
