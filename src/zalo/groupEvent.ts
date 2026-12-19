import { escapeHtml } from '../utils/format.js';
import { isTransientNetworkError } from '../utils/zaloRetry.js';
import type { ZaloAPI } from './types.js';

export type GroupMembershipActionType = 'join' | 'leave' | 'remove_member' | 'block_member';

export interface GroupMembershipMember {
  id?: string;
  dName?: string;
}

export interface GroupMembershipPlan {
  groupsCacheAction: 'upsertFromInfo' | 'increment' | 'decrement' | 'remove';
  storeAction: 'none' | 'setLeft' | 'clearLeft' | 'remove';
  notifHtml: string | null;
}

/**
 * Verify whether a group has been disbanded on Zalo via `getGroupInfo`.
 * Transient network errors return `false` so mappings are never dropped on a blip.
 */
export async function isGroupDispersedOnZalo(
  api: Pick<ZaloAPI, 'getGroupInfo'>,
  groupId: string,
): Promise<boolean> {
  try {
    const info = await api.getGroupInfo(groupId) as {
      gridInfoMap?: Record<string, unknown>;
      removedsGroup?: unknown[];
    } | null | undefined;
    if (!info) return false;
    if (Array.isArray(info.removedsGroup) && info.removedsGroup.map(String).includes(groupId)) {
      return true;
    }
    return !info.gridInfoMap?.[groupId];
  } catch (err) {
    if (isTransientNetworkError(err)) return false;
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== undefined && code !== null) return true;
    return /not found|không tồn tại|invalid|disperse|giải tán/i.test(msg);
  }
}

type LeaveLikeActionType = Exclude<GroupMembershipActionType, 'join'>;

const OWN_LEAVE_TEXT: Record<LeaveLikeActionType, string> = {
  leave: '🚪 Bạn đã rời nhóm.',
  remove_member: '🚫 Bạn đã bị xóa khỏi nhóm.',
  block_member: '🔒 Bạn đã bị chặn khỏi nhóm.',
};

const OTHER_LEAVE_ACTION: Record<LeaveLikeActionType, { icon: string; verb: string }> = {
  leave: { icon: '➖', verb: 'đã rời nhóm' },
  remove_member: { icon: '🚫', verb: 'đã bị xóa khỏi nhóm' },
  block_member: { icon: '🔒', verb: 'đã bị chặn khỏi nhóm' },
};

/**
 * Classify `group_event` membership changes (join / leave / remove / block / disperse)
 * consistently for both Group Creator and Member accounts.
 */
export function classifyGroupMembershipEvent(input: {
  type: GroupMembershipActionType;
  members: ReadonlyArray<GroupMembershipMember>;
  ownUid: string;
  isDispersed: boolean;
  wasAlreadyLeft: boolean;
}): GroupMembershipPlan {
  const { type, members, ownUid, isDispersed, wasAlreadyLeft } = input;
  const involvesOwn = Boolean(ownUid && members.some((m) => String(m.id ?? '') === ownUid));
  const names = members.map((m) => m.dName?.trim() || '?').join(', ') || 'Ai đó';

  if (type === 'join') {
    return {
      groupsCacheAction: involvesOwn ? 'upsertFromInfo' : 'increment',
      storeAction: involvesOwn ? 'clearLeft' : 'none',
      notifHtml: involvesOwn
        ? (wasAlreadyLeft ? '<i>➕ Bạn đã được thêm lại vào nhóm.</i>' : '<i>➕ Bạn đã tham gia nhóm.</i>')
        : `<i>➕ <b>${escapeHtml(names)}</b> đã tham gia nhóm.</i>`,
    };
  }

  if (type === 'leave' && isDispersed) {
    return {
      groupsCacheAction: 'remove',
      storeAction: 'remove',
      notifHtml: '<i>⚠️ Trưởng nhóm đã giải tán nhóm.</i>',
    };
  }

  if (involvesOwn) {
    return {
      groupsCacheAction: 'remove',
      storeAction: 'setLeft',
      notifHtml: type === 'leave' && wasAlreadyLeft ? null : `<i>${OWN_LEAVE_TEXT[type]}</i>`,
    };
  }

  const { icon, verb } = OTHER_LEAVE_ACTION[type];
  return {
    groupsCacheAction: 'decrement',
    storeAction: 'none',
    notifHtml: `<i>${icon} <b>${escapeHtml(names)}</b> ${verb}.</i>`,
  };
}
