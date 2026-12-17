import { BotKeyboard } from '@mtcute/node';
import { ThreadType } from 'zca-js';
import { store, type ZaloFriend, type ZaloGroup } from '../store.js';
import { escapeHtml, truncate } from '../utils/format.js';
import { buildTopicUrl } from './handlerContext.js';
import { buildPaginationRow } from './infoPanel.js';

export const SEARCH_PAGE_SIZE = 5;
export const SEARCH_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SEARCH_SESSIONS = 100;
const BUTTON_NAME_MAX_LEN = 30;

export interface SearchResultItem {
  kind: 'friend' | 'group';
  id: string;
  name: string;
}

export interface SearchSession {
  id: string;
  query: string;
  items: SearchResultItem[];
  createdAt: number;
}

export interface RenderedSearchView {
  html: string;
  replyMarkup: ReturnType<typeof BotKeyboard.inline>;
  page: number;
  totalPages: number;
}

const _searchSessions = new Map<string, SearchSession>();
let _sessionSeq = 0;

function pruneExpiredSessions(now = Date.now()): void {
  for (const [id, session] of _searchSessions) {
    if (now - session.createdAt > SEARCH_SESSION_TTL_MS) {
      _searchSessions.delete(id);
    }
  }
  while (_searchSessions.size >= MAX_SEARCH_SESSIONS) {
    const oldestKey = _searchSessions.keys().next().value;
    if (!oldestKey) break;
    _searchSessions.delete(oldestKey);
  }
}

/** Create and store a short-lived search session for inline pagination callbacks. */
export function createSearchSession(params: {
  query: string;
  friends: ReadonlyArray<ZaloFriend>;
  groups: ReadonlyArray<ZaloGroup>;
}): SearchSession {
  const now = Date.now();
  pruneExpiredSessions(now);

  const rand = Math.random().toString(36).slice(2, 6);
  const seq = (++_sessionSeq).toString(36);
  const id = `${rand}${seq}`;

  const items: SearchResultItem[] = [
    ...params.friends.map((f) => ({
      kind: 'friend' as const,
      id: f.userId,
      name: f.displayName,
    })),
    ...params.groups.map((g) => ({
      kind: 'group' as const,
      id: g.groupId,
      name: g.name,
    })),
  ];

  const session: SearchSession = {
    id,
    query: params.query,
    items,
    createdAt: now,
  };
  _searchSessions.set(id, session);
  return session;
}

/** Retrieve an active search session if present and unexpired. */
export function getSearchSession(id: string): SearchSession | null {
  const session = _searchSessions.get(id);
  if (!session) return null;
  if (Date.now() - session.createdAt > SEARCH_SESSION_TTL_MS) {
    _searchSessions.delete(id);
    return null;
  }
  return session;
}

/** Delete a search session when dismissed. */
export function deleteSearchSession(id: string): void {
  _searchSessions.delete(id);
}

/** Clear all in-memory search sessions (used in tests). */
export function clearSearchSessions(): void {
  _searchSessions.clear();
}

/** Build one page of `/search` header text + 1-button-per-row list + pagination + cancel buttons. */
export function renderSearchPage(session: SearchSession, page = 0): RenderedSearchView {
  const totalItems = session.items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / SEARCH_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(Math.trunc(page), totalPages - 1));
  const start = safePage * SEARCH_PAGE_SIZE;
  const pageItems = session.items.slice(start, start + SEARCH_PAGE_SIZE);

  const html = `🔍 <b>Đã tìm thấy ${totalItems} kết quả cho</b> "<i>${escapeHtml(session.query)}</i>":`;
  const rows: Parameters<typeof BotKeyboard.inline>[0] = [];

  for (const item of pageItems) {
    const isFriend = item.kind === 'friend';
    const threadType = isFriend ? ThreadType.User : ThreadType.Group;
    const existingTopic = store.getTopicByZalo(item.id, threadType);
    const icon = isFriend ? '👤' : '👥';
    const shortName = truncate(item.name.trim(), BUTTON_NAME_MAX_LEN);
    const btnLabel = `${icon} ${shortName}${existingTopic !== undefined ? ' ✅' : ''}`;
    const cbData = `${isFriend ? 'sc' : 'sg'}:${item.id}`;

    rows.push([
      existingTopic !== undefined
        ? BotKeyboard.url(btnLabel, buildTopicUrl(existingTopic))
        : BotKeyboard.callback(btnLabel, cbData),
    ]);
  }

  const navRow = buildPaginationRow(safePage, totalPages, (targetPage) => `sp:${session.id}:${targetPage}`);
  if (navRow.length > 0) rows.push(navRow);
  rows.push([BotKeyboard.callback('❌ Hủy', `sx:${session.id}`)]);

  return {
    html,
    replyMarkup: BotKeyboard.inline(rows),
    page: safePage,
    totalPages,
  };
}
