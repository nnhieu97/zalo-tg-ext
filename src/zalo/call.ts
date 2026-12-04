export type ZaloCallKind = 'missed' | 'answered' | 'group';

export interface ZaloCallEvent {
  kind: ZaloCallKind;
  isOutgoing: boolean;
  isVideo: boolean;
  durationSec?: number;
  reason?: number;
}

const CALL_ACTION_KINDS: Readonly<Record<string, ZaloCallKind>> = {
  'recommened.misscall':  'missed',
  'recommended.misscall': 'missed',
  'recommened.calltime':  'answered',
  'recommended.calltime': 'answered',
  'recommened.groupcall': 'group',
  'recommended.groupcall': 'group',
};

const OUTGOING_MISSED_BY_REASON: Readonly<Record<number, (mediaLabel: string) => string>> = {
  0: () => 'Người nhận không liên lạc được',
  1: mediaLabel => `Cuộc gọi ${mediaLabel} Người nhận bận`,
  3: mediaLabel => `Người nhận từ chối cuộc gọi ${mediaLabel}`,
  4: mediaLabel => `Bạn đã hủy cuộc gọi ${mediaLabel}`,
};

const INCOMING_MISSED_BY_REASON: Readonly<Record<number, (mediaLabel: string) => string>> = {
  3: mediaLabel => `Bạn đã từ chối cuộc gọi ${mediaLabel}`,
};

function parseParamsObject(rawParams: unknown): Record<string, unknown> {
  if (typeof rawParams === 'string') {
    const trimmed = rawParams.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return rawParams && typeof rawParams === 'object' ? (rawParams as Record<string, unknown>) : {};
}

function parseBooleanFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
  }
  return undefined;
}

function parseVideoFlag(value: unknown): boolean {
  if (value === 1) return true;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'video';
  }
  return false;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

/**
 * Parse a Zalo `chat.recommended` call notification payload.
 * Returns `null` if `action` is not a recognized Zalo call action.
 */
export function parseZaloCallEvent(
  action: unknown,
  rawParams: unknown,
  isSelf: boolean,
): ZaloCallEvent | null {
  if (typeof action !== 'string') return null;
  const kind = CALL_ACTION_KINDS[action.trim().toLowerCase()];
  if (!kind) return null;

  const params = parseParamsObject(rawParams);
  const explicitCaller = parseBooleanFlag(params.isCaller);

  return {
    kind,
    isOutgoing: explicitCaller ?? isSelf,
    isVideo: parseVideoFlag(params.calltype ?? params.callType),
    durationSec: parseNonNegativeInt(params.duration),
    reason: parseNonNegativeInt(params.reason),
  };
}

/** Format non-negative seconds into concise Vietnamese duration text. */
export function formatCallDuration(durationSec: number): string {
  const safe = Math.max(0, Math.floor(durationSec));
  if (safe < 60) return `${safe} giây`;

  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  return hours > 0
    ? `${hours} giờ ${minutes} phút ${seconds} giây`
    : `${minutes} phút ${seconds} giây`;
}

/** Format a parsed Zalo call event into user-facing Vietnamese text matching Zalo. */
export function formatZaloCallText(event: ZaloCallEvent): string {
  const icon = event.isVideo ? '📹' : '📞';
  const mediaLabel = event.isVideo ? 'video' : 'thoại';

  if (event.kind === 'group') {
    const base = event.isVideo ? 'Cuộc gọi video nhóm' : 'Cuộc gọi nhóm';
    const text = event.durationSec !== undefined && event.durationSec > 0
      ? `${base} (${formatCallDuration(event.durationSec)})`
      : base;
    return `${icon} ${text}`;
  }

  if (event.kind === 'missed') {
    if (event.isOutgoing) {
      const byReason = event.reason !== undefined ? OUTGOING_MISSED_BY_REASON[event.reason] : undefined;
      const text = byReason
        ? byReason(mediaLabel)
        : `Cuộc gọi ${mediaLabel} đi (${formatCallDuration(event.durationSec ?? 0)})`;
      return `${icon} ${text}`;
    }

    const byReason = event.reason !== undefined ? INCOMING_MISSED_BY_REASON[event.reason] : undefined;
    const text = byReason ? byReason(mediaLabel) : `Bạn bị nhỡ cuộc gọi ${mediaLabel}`;
    return `${icon} ${text}`;
  }

  const directionLabel = event.isOutgoing ? 'đi' : 'đến';
  const base = `Cuộc gọi ${mediaLabel} ${directionLabel}`;
  const text = event.durationSec !== undefined
    ? `${base} (${formatCallDuration(event.durationSec)})`
    : base;
  return `${icon} ${text}`;
}
