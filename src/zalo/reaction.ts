/** Minimal shape shared by live and catch-up reaction payloads from zca-js. */
export interface ZcaReactionDataLike {
  msgId?: string | number;
  cliMsgId?: string | number;
  content?: {
    rMsg?: Array<{
      gMsgID?: string | number;
      cMsgID?: string | number;
      msgType?: number;
    }>;
  };
}

function normalizeMessageId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const id = String(value).trim();
  return id && id !== '0' ? id : null;
}

/**
 * Return the IDs of the message(s) targeted by a zca-js reaction event.
 *
 * Zalo mobile commonly emits `gMsgID = 0` for direct-message reactions while
 * `cMsgID` still contains the usable target ID. The outer `msgId`/`cliMsgId`
 * identify the reaction event itself on current zca-js payloads, so they are
 * used only as a compatibility fallback when `content.rMsg` is absent/empty.
 */
export function extractReactionTargetMsgIds(data: ZcaReactionDataLike | null | undefined): string[] {
  if (!data) return [];

  const ids: string[] = [];
  for (const target of data.content?.rMsg ?? []) {
    const globalId = normalizeMessageId(target.gMsgID);
    const clientId = normalizeMessageId(target.cMsgID);
    if (globalId) ids.push(globalId);
    if (clientId) ids.push(clientId);
  }

  const normalizedTargets = Array.from(new Set(ids));
  if (normalizedTargets.length > 0) return normalizedTargets;

  return Array.from(new Set([
    normalizeMessageId(data.msgId),
    normalizeMessageId(data.cliMsgId),
  ].filter((id): id is string => id !== null)));
}

export interface NativeTelegramReactionInput {
  threadType: 0 | 1;
  isSelfReaction: boolean;
  rIcon: string;
  tgReaction?: string;
  dmNativeReaction: boolean;
  userClientReady: boolean;
}

export type NativeTelegramReactionPlan =
  | { action: 'send'; actor: 'user' | 'bot'; emoji: string | null }
  | { action: 'summary'; isRemove: boolean };

/**
 * Decide how an incoming Zalo reaction event should be reflected on Telegram:
 * - In 1-1 DMs (`threadType === 0` with `dmNativeReaction`):
 *   - Self reactions (`isSelfReaction`) use the User-bot client when ready so
 *     they appear as the user's own reaction rather than the peer's bot account,
 *     and never fall back to Bot native reactions (which would impersonate the peer).
 *   - Peer reactions use the Bot client natively (including `emoji: null` on remove).
 * - In Groups (`threadType === 1`) and any non-native fallback: ALL reactions
 *   (including self reactions and removals) go through the single aggregated
 *   summary reply message (`reactionSummaryStore`) per Telegram message.
 */
export function resolveNativeTelegramReactionPlan(
  input: NativeTelegramReactionInput,
): NativeTelegramReactionPlan {
  const isRemove = !input.rIcon;

  if (input.threadType === 0 && input.dmNativeReaction) {
    if (input.isSelfReaction) {
      if (input.userClientReady) {
        if (isRemove) return { action: 'send', actor: 'user', emoji: null };
        if (input.tgReaction) return { action: 'send', actor: 'user', emoji: input.tgReaction };
      }
      return { action: 'summary', isRemove };
    }

    if (isRemove) return { action: 'send', actor: 'bot', emoji: null };
    if (input.tgReaction) return { action: 'send', actor: 'bot', emoji: input.tgReaction };
  }

  return { action: 'summary', isRemove };
}
