/** Minimal shape shared by live `Undo` and replayed `old_messages` payloads from zca-js. */
export interface ZcaUndoDataLike {
  content?: unknown;
}

function normalizeMessageId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const id = String(value).trim();
  return id && id !== '0' ? id : null;
}

function uniqueValidIds(values: readonly unknown[]): string[] {
  return Array.from(new Set(
    values.map(normalizeMessageId).filter((id): id is string => id !== null),
  ));
}

function parseUndoContentObject(rawContent: unknown): Record<string, unknown> | null {
  let content = rawContent;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      content = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  return content as Record<string, unknown>;
}

/**
 * Return true when a Zalo message payload represents a recall (`undo`) event
 * carrying `content.deleteMsg`. `zca-js` emits `'undo'` for live events, while
 * reconnect `old_messages` wraps the same payload as a regular message.
 */
export function isUndoMessagePayload(data: ZcaUndoDataLike | null | undefined): boolean {
  if (!data) return false;
  const content = parseUndoContentObject(data.content);
  return content !== null && Object.prototype.hasOwnProperty.call(content, 'deleteMsg');
}

/**
 * Extract candidate recalled message IDs (`globalMsgId`, `cliMsgId`) from a
 * Zalo undo payload in priority order, deduplicated and excluding `'0'`.
 */
export function extractUndoTargetMsgIds(data: ZcaUndoDataLike | null | undefined): string[] {
  const content = data ? parseUndoContentObject(data.content) : null;
  return content ? uniqueValidIds([content.globalMsgId, content.cliMsgId]) : [];
}

/** Minimal shape of an item inside a Zalo `chat.delete` event's `content` array. */
export interface ZcaAdminDeleteItemLike {
  uidFrom?:        string;
  clientDelMsgId?: string | number;
  globalDelMsgId?: string | number;
  destId?:         string | number;
}

/**
 * Extract candidate deleted message IDs (`globalDelMsgId`, `clientDelMsgId`, `destId`)
 * from a `chat.delete` item, returning `[]` for local clear-chat (`deleteChat`) events.
 */
export function extractAdminDeleteTargetMsgIds(
  item: ZcaAdminDeleteItemLike | null | undefined,
  threadType: 0 | 1,
  zaloId: string,
): string[] {
  if (!item) return [];
  const globalId = normalizeMessageId(item.globalDelMsgId);
  const destId   = normalizeMessageId(item.destId);

  // Ignore local conversation-clear ("Xoá trò chuyện" / deleteChat) where globalDelMsgId === null
  if (!globalId && (threadType === 0 || destId === zaloId)) return [];

  return uniqueValidIds([globalId, item.clientDelMsgId, destId]);
}
