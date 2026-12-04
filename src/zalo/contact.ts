import { escapeHtml } from '../utils/format.js';
import { ZALO_MSG_TYPES } from './types.js';

export interface ZaloContactCard {
  uid?: string;
  name?: string;
  phone?: string;
  qrUrl?: string;
  profileUrl?: string;
}

const CONTACT_CARD_ACTIONS = new Set([
  'recommened.user',
  'recommended.user',
  'recommened.contact',
  'recommended.contact',
  'recommened.card',
  'recommended.card',
]);

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return undefined;
}

function isBareZaloHomeUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/(?:www\.)?zalo\.me\/?$/i.test(url.trim());
}

function extractPhoneCandidate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  // Match phone-like strings such as 0886251918, +84886251918, 84 886 251 918
  if (/^\+?\d[\d\s.-]{7,18}\d$/.test(trimmed)) return trimmed;
  return undefined;
}

/**
 * Parse a Zalo contact card from either `chat.forward` (msgType 6 / contactUid)
 * or `chat.recommended` (`recommened.user` / bare `https://zalo.me/` card).
 * Returns `null` if the message is not a contact card.
 */
export function parseZaloContactCard(
  msgType: string,
  rawContent: unknown,
  media: unknown,
): ZaloContactCard | null {
  const contentObj = asRecord(rawContent);
  const mediaObj = asRecord(media);
  const paramsObj = asRecord(mediaObj.params ?? contentObj.params);

  const action = firstNonEmptyString(mediaObj.action, contentObj.action)?.toLowerCase();
  const href = firstNonEmptyString(mediaObj.href, contentObj.href);
  const title = firstNonEmptyString(
    mediaObj.title,
    contentObj.title,
    paramsObj.contactName,
    paramsObj.displayName,
    paramsObj.dName,
    paramsObj.zaloName,
    paramsObj.name,
    paramsObj.fullName,
  );
  const desc = firstNonEmptyString(mediaObj.description, mediaObj.desc, contentObj.description, contentObj.desc);

  const uid = firstNonEmptyString(
    contentObj.contactUid,
    mediaObj.contactUid,
    paramsObj.contactUid,
    paramsObj.uid,
    paramsObj.userId,
    paramsObj.user_id,
    action && CONTACT_CARD_ACTIONS.has(action) ? paramsObj.id : undefined,
  );
  const phone = firstNonEmptyString(
    contentObj.phone,
    contentObj.phoneNumber,
    mediaObj.phone,
    mediaObj.phoneNumber,
    paramsObj.phone,
    paramsObj.phoneNumber,
    paramsObj.phone_number,
    paramsObj.mobile,
    paramsObj.tel,
    paramsObj.sdt,
    extractPhoneCandidate(desc),
  );
  const qrUrl = firstNonEmptyString(
    contentObj.qrCodeUrl,
    mediaObj.qrCodeUrl,
    paramsObj.qrCodeUrl,
    paramsObj.qr_code_url,
    paramsObj.qrUrl,
    paramsObj.qr_url,
    paramsObj.qrcodeUrl,
    paramsObj.qr,
  );

  const isChatForwardContact = msgType === ZALO_MSG_TYPES.CONTACT || Boolean(firstNonEmptyString(contentObj.contactUid, mediaObj.contactUid));
  const isRecommendedContact = msgType === ZALO_MSG_TYPES.LINK && (
    (action !== undefined && CONTACT_CARD_ACTIONS.has(action))
    || Boolean(paramsObj.contactUid)
    || Boolean(qrUrl)
    || Boolean(phone)
    || (isBareZaloHomeUrl(href) && (Boolean(title) || Object.keys(paramsObj).length > 0))
  );

  if (!isChatForwardContact && !isRecommendedContact) return null;

  const profileUrl = href && !isBareZaloHomeUrl(href) ? href : undefined;
  return {
    ...(uid ? { uid } : {}),
    ...(title ? { name: title } : {}),
    ...(phone ? { phone } : {}),
    ...(qrUrl ? { qrUrl } : {}),
    ...(profileUrl ? { profileUrl } : {}),
  };
}

/** Format a Zalo contact card into clean Telegram HTML. */
export function formatZaloContactCardHtml(card: ZaloContactCard): string {
  const lines = ['👤 <b>Danh thiếp</b>'];
  if (card.name) lines.push(`Tên: <b>${escapeHtml(card.name)}</b>`);
  if (card.phone) lines.push(`SĐT: <code>${escapeHtml(card.phone)}</code>`);
  if (card.uid) lines.push(`Zalo ID: <code>${escapeHtml(card.uid)}</code>`);
  if (card.profileUrl) lines.push(`Zalo: <a href="${escapeHtml(card.profileUrl)}">${escapeHtml(card.profileUrl)}</a>`);
  return lines.join('\n');
}
