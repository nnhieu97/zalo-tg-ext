import type { Dispatcher, MessageContext } from '@mtcute/dispatcher';
import type { FileLocation } from '@mtcute/node';
import path from 'path';
import { stat } from 'fs/promises';
import { ThreadType, type SendMessageResponse } from 'zca-js';
import type { ZaloAPI } from '../zalo/types.js';
import { config } from '../config.js';
import {
  mediaGroupStore,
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
} from '../utils/media.js';
import { isTransientNetworkError, zaloApiWithRetry } from '../utils/zaloRetry.js';
import { getBotClient } from './botClient.js';
import { consumeSetupTextAndAdvance } from './setupWizard.js';
import { downloadTelegramMediaToTemp, sendPollMedia } from './mediaSender.js';
import {
  buildReplyAutoMention,
  getReplyToMsgId,
  getTopicId,
  getZaloQuote,
  isFromBot,
  refreshPollScore,
  resolveTgMentions,
  sendBotPlain,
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

/** Track sent Zalo message ID(s) in sentMsgStore. */
function recordSentMessage(
  tgMsgId: number,
  resp: SendMessageResponse | null | undefined,
  zaloId: string,
  threadType: 0 | 1,
): void {
  const msgIds: (string | number)[] = [];
  if (resp?.message?.msgId !== undefined) msgIds.push(resp.message.msgId);
  for (const att of resp?.attachment ?? []) {
    if (att?.msgId !== undefined) msgIds.push(att.msgId);
  }
  if (msgIds.length > 0) {
    sentMsgStore.save(tgMsgId, { msgIds, zaloId, threadType });
  }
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
): Promise<void> {
  const quote = getZaloQuote(replyToMsgId, zaloId);
  const cleanup = () => {
    for (const p of [...filePaths, ...extraCleanPaths]) cleanTemp(p);
  };

  sentMsgStore.markSending(zaloId);
  try {
    const resp = await zaloApiWithRetry(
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
    );
    recordSentMessage(msg.id, resp, zaloId, threadType);
  } finally {
    sentMsgStore.unmarkSending(zaloId);
    cleanup();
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
  try {
    for (const item of items) {
      if (!item.media) continue;
      const p = await downloadTelegramMediaToTemp(bot, item.media, item.fname);
      downloaded.push(p);
    }
    if (downloaded.length === 0) return;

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
      const resp = await zaloApiWithRetry(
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
      );
      const primaryTgId = firstWithCaption?.tgMsgId ?? items[0]?.tgMsgId;
      if (primaryTgId) recordSentMessage(primaryTgId, resp, zaloId, threadType);
    } finally {
      sentMsgStore.unmarkSending(zaloId);
    }
  } catch (err) {
    console.error('[TG→Zalo] Album flush failed:', err);
    await sendBotPlain(config.telegram.groupId, `❌ Lỗi gửi album sang Zalo: ${String(err)}`, { replyTo: topicId }).catch(() => undefined);
  } finally {
    for (const p of downloaded) cleanTemp(p);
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
    await sendBotPlain(config.telegram.groupId, '⚠️ Zalo chỉ hỗ trợ bình chọn trong nhóm.', { replyTo: topicId });
    return;
  }

  try {
    const created = await zaloApiWithRetry(
      () => api.createPoll({
        question: poll.question,
        options: poll.answers.map((a) => a.text),
        allowMultiChoices: poll.isMultiple,
        isAnonymous: !poll.isPublic,
        allowAddNewOption: poll.canAddAnswers,
        hideVotePreview: poll.hideResultsUntilClose,
      }, zaloId),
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
    const scoreMsg = await sendBotPlain(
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
    await refreshPollScore(entry, api);
  } catch (err) {
    await sendBotPlain(config.telegram.groupId, `❌ Lỗi tạo bình chọn trên Zalo: ${String(err)}`, { replyTo: topicId }).catch(() => undefined);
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

    const topicId = getTopicId(msg);
    if (!topicId) return;

    if (sentMsgStore.isUserBotEcho(msg.id)) return;
    await sentMsgStore.waitForUserBotSends(topicId);
    if (sentMsgStore.isUserBotEcho(msg.id)) return;

    const entry = store.getEntryByTopic(topicId);
    if (!entry) return;

    const api = state.currentApi;
    if (!api) {
      await sendBotPlain(config.telegram.groupId, '❌ Zalo chưa kết nối. Dùng /login để đăng nhập.', { replyTo: topicId }).catch(() => undefined);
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
          for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            const chunkMentions = i === 0
              ? mentions.filter((m) => m.pos + m.len <= chunk.length)
              : undefined;
            const resp = await zaloApiWithRetry(
              () => api.sendMessage(
                {
                  msg: chunk,
                  ...(chunkMentions && chunkMentions.length > 0 ? { mentions: chunkMentions } : {}),
                  ...(i === 0 && quote ? { quote } : {}),
                },
                zaloId,
                threadType,
              ),
            );
            if (i === 0) recordSentMessage(msg.id, resp, zaloId, threadType);
          }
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
        const tempPath = await downloadTelegramMediaToTemp(bot, media, fname);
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

      // ── 5. Video ───────────────────────────────────────────────────────────
      if (media.type === 'video') {
        const fname = sanitizeFileName(media.fileName || '', `video_${msg.id}.mp4`);
        const videoPath = await downloadTelegramMediaToTemp(bot, media, fname);
        const thumbPath = await extractVideoThumbnail(videoPath);

        if (thumbPath) {
          sentMsgStore.markSending(zaloId);
          try {
            const uploaded = await zaloApiWithRetry(
              () => api.uploadAttachment([videoPath, thumbPath], zaloId, threadType),
            );
            const videoUp = uploaded.find((u: { fileType: string }) => u.fileType === 'video') as { fileUrl?: string } | undefined;
            const thumbUp = uploaded.find((u: { fileType: string }) => u.fileType === 'image') as { normalUrl?: string; thumbUrl?: string; hdUrl?: string } | undefined;
            const thumbnailUrl = thumbUp?.normalUrl ?? thumbUp?.hdUrl ?? thumbUp?.thumbUrl;
            if (videoUp?.fileUrl && thumbnailUrl) {
              const resp = await zaloApiWithRetry(
                () => api.sendVideo({
                  msg: preparedCaption.text,
                  videoUrl: videoUp.fileUrl!,
                  thumbnailUrl,
                  width: media.width || undefined,
                  height: media.height || undefined,
                  duration: media.duration ? Math.round(media.duration * 1000) : undefined,
                }, zaloId, threadType),
              );
              sentMsgStore.save(msg.id, { msgIds: [resp.msgId], zaloId, threadType });
              return;
            }
          } finally {
            sentMsgStore.unmarkSending(zaloId);
            cleanTemp(videoPath);
            cleanTemp(thumbPath);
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
        );
        return;
      }

      // ── 6. Voice ───────────────────────────────────────────────────────────
      if (media.type === 'voice') {
        const oggPath = await downloadTelegramMediaToTemp(bot, media, `voice_${msg.id}.ogg`);
        const m4aPath = await convertToM4a(oggPath);
        cleanTemp(oggPath);

        sentMsgStore.markSending(zaloId);
        try {
          const uploaded = await zaloApiWithRetry(
            () => api.uploadAttachment([m4aPath], zaloId, threadType),
          );
          const voiceUrl = (uploaded[0] as { fileUrl?: string } | undefined)?.fileUrl;
          if (voiceUrl) {
            const resp = await zaloApiWithRetry(() => api.sendVoice({ voiceUrl }, zaloId, threadType));
            sentMsgStore.save(msg.id, { msgIds: [resp.msgId], zaloId, threadType });
            return;
          }
        } finally {
          sentMsgStore.unmarkSending(zaloId);
          cleanTemp(m4aPath);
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
          cleanTemp(rawStickerPath);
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
        const docPath = await downloadTelegramMediaToTemp(bot, media, fname);
        const info = await stat(docPath).catch(() => null);
        if (info && info.size === 0) {
          cleanTemp(docPath);
          await sendBotPlain(config.telegram.groupId, '❌ Tệp rỗng (0 bytes), không thể gửi sang Zalo.', { replyTo: topicId });
          return;
        }
        await sendAttachmentsToZalo(
          api,
          msg,
          [docPath],
          preparedCaption.text,
          preparedCaption.mentions,
          zaloId,
          threadType,
          replyToMsgId,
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
          const resp = await zaloApiWithRetry(() => api.sendMessage({ msg: text }, zaloId, threadType));
          recordSentMessage(msg.id, resp, zaloId, threadType);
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
          const resp = await zaloApiWithRetry(() => api.sendMessage({ msg: text }, zaloId, threadType));
          recordSentMessage(msg.id, resp, zaloId, threadType);
        } finally {
          sentMsgStore.unmarkSending(zaloId);
        }
      }
    } catch (err) {
      console.error(`[TG→Zalo] Failed handling ${media?.type ?? 'text'} in topic ${topicId}:`, err);
      const hint = isTransientNetworkError(err) ? ' (lỗi mạng tạm thời)' : '';
      await sendBotPlain(
        config.telegram.groupId,
        `❌ Không thể gửi sang Zalo${hint}: ${String(err)}`,
        { replyTo: topicId },
      ).catch(() => undefined);
    }
  });
}
