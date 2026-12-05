import {
    TelegramClient,
    MemoryStorage,
    getMarkedPeerId,
    type Message,
    type tl,
} from '@mtcute/node';
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'fs';
import path from 'path';
import { config } from '../config.js';
import { sentMsgStore } from '../store.js';
import {
    isSameMuteState,
    normalizePeerNotifyMute,
    normalizeTargetMuteUntil,
} from '../utils/mute.js';
import { MTCUTE_FULL_NETWORK_OPTIONS, type SendRpcWrapper } from './mediaSender.js';

let _userClient: TelegramClient | null = null;
let _userSelfId: number | null = null;
let _groupInputPeer: tl.TypeInputPeer | null = null;
const _topicMuteUntilCache = new Map<number, number>();
const _selfMuteEchoSuppress = new Map<number, { isMuted: boolean; untilMs: number }>();
const _pendingTopicMuteQueries = new Map<number, Promise<number | undefined>>();

/** Đánh dấu topic mới tạo đã ở trạng thái unmuted để tránh gọi updateNotifySettings thừa. */
export function markTopicUnmutedInCache(topicId: number): void {
    if (topicId <= 0) return;
    _topicMuteUntilCache.set(topicId, 0);
}

export interface TelegramTopicMuteEvent {
    topicId: number;
    isMuted: boolean;
    muteUntil: number;
}

let _topicMuteChangeHandler: ((event: TelegramTopicMuteEvent) => void | Promise<void>) | null = null;

export function setTelegramTopicMuteChangeHandler(
    handler: ((event: TelegramTopicMuteEvent) => void | Promise<void>) | null,
): void {
    _topicMuteChangeHandler = handler;
}

function resolveSessionFilePath(rawPath: string): string {
    try {
        if (existsSync(rawPath) && statSync(rawPath).isDirectory()) {
            return path.join(rawPath, 'user.session');
        }
    } catch { }
    if (path.basename(rawPath) === 'data' || !rawPath.endsWith('.session')) {
        return path.join(rawPath, 'user.session');
    }
    return rawPath;
}

export function isUserClientReady(): boolean {
    return _userClient !== null;
}

export function getUserClient(): TelegramClient | null {
    return _userClient;
}

export function getUserSelfId(): number | null {
    return _userSelfId;
}

export async function stopUserClient(): Promise<void> {
    if (!_userClient) return;
    const client = _userClient;
    _userClient = null;
    _userSelfId = null;
    _groupInputPeer = null;
    await client.destroy();
}

/**
 * Khởi tạo client User-bot (mtcute MTProto).
 * Sử dụng MemoryStorage + String Session file để hoạt động thuần túy trên JavaScript/TypeScript,
 * không phụ thuộc vào thư viện C++ native better-sqlite3 (tránh lỗi binding trên ARM64/Ubuntu).
 */
export async function initUserClient(): Promise<TelegramClient | null> {
    if (!config.telegram.apiId || !config.telegram.apiHash) {
        console.warn('[UserBot] TG_API_ID hoặc TG_API_HASH chưa được cung cấp trong .env. Bỏ qua khởi tạo User-bot.');
        return null;
    }

    try {
        const sessionPath = resolveSessionFilePath(config.telegram.userSessionPath);
        let savedSession: string | undefined;
        if (existsSync(sessionPath) && !statSync(sessionPath).isDirectory()) {
            try {
                const content = readFileSync(sessionPath, 'utf8').trim();
                if (content.length > 0) {
                    savedSession = content;
                }
            } catch { /* ignore read error */ }
        }

        const client = new TelegramClient({
            apiId: config.telegram.apiId,
            apiHash: config.telegram.apiHash,
            storage: new MemoryStorage(),
            network: MTCUTE_FULL_NETWORK_OPTIONS,
        });

        if (!savedSession && !process.stdin.isTTY) {
            console.warn('[UserBot] Chưa có session đăng nhập Telegram. Vui lòng chạy lệnh: "npm run login-userbot" trên terminal để đăng nhập lần đầu.');
            return null;
        }

        console.log('[UserBot] Đang kết nối User-bot MTProto...');
        const user = await client.start({
            session: savedSession,
        });

        // Xuất và lưu String Session để các lần sau tự động đăng nhập không cần nhập lại OTP
        try {
            const exported = await client.exportSession();
            mkdirSync(path.dirname(sessionPath), { recursive: true });
            writeFileSync(sessionPath, exported, 'utf8');
        } catch (saveErr) {
            console.warn('[UserBot] Không thể lưu file session:', saveErr);
        }

        _userClient = client;
        _userSelfId = user.id;
        _groupInputPeer = null;

        // Lắng nghe thay đổi mute từ Telegram (chỉ bắt các topic thuộc supergroup bridge)
        client.onRawUpdate.add(({ update }) => {
            if (update._ !== 'updateNotifySettings') return;
            if (update.peer._ !== 'notifyForumTopic') return;
            if (getMarkedPeerId(update.peer.peer) !== config.telegram.groupId) return;

            const topicId = update.peer.topMsgId;
            const normalized = normalizePeerNotifyMute(update.notifySettings);

            const suppress = _selfMuteEchoSuppress.get(topicId);
            if (suppress && Date.now() < suppress.untilMs && suppress.isMuted === normalized.isMuted) {
                _topicMuteUntilCache.set(topicId, normalized.muteUntil);
                return;
            }

            // Dedupe identical/replayed updateNotifySettings packets (Telegram often
            // delivers duplicate updates immediately and/or re-emits during sync).
            const prevMuteUntil = _topicMuteUntilCache.get(topicId);
            if (prevMuteUntil !== undefined && isSameMuteState(prevMuteUntil, normalized.muteUntil)) {
                return;
            }

            _topicMuteUntilCache.set(topicId, normalized.muteUntil);
            if (_topicMuteChangeHandler) {
                void Promise.resolve(_topicMuteChangeHandler({
                    topicId,
                    isMuted: normalized.isMuted,
                    muteUntil: normalized.muteUntil,
                })).catch(err => {
                    console.warn(`[UserBot] Lỗi xử lý mute từ Telegram cho topic ${topicId}:`, err);
                });
            }
        });

        console.log(`[UserBot] Đã đăng nhập User-bot thành công: ${user.displayName} (@${user.username || user.id})`);
        return _userClient;
    } catch (err) {
        console.error('[UserBot] Khởi động User-bot thất bại:', err);
        return null;
    }
}

async function getGroupInputPeer(): Promise<tl.TypeInputPeer> {
    if (!_userClient) throw new Error('User-bot client chưa sẵn sàng');
    if (!_groupInputPeer) {
        _groupInputPeer = await _userClient.resolvePeer(config.telegram.groupId);
    }
    return _groupInputPeer;
}

/**
 * Đọc trạng thái mute hiện tại của các forum topic trên Telegram theo batch (tối đa 100/lần)
 * để tránh gọi account.updateNotifySettings dư thừa khi khởi động.
 */
export async function fetchTelegramTopicMuteStates(topicIds: number[]): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (!_userClient || topicIds.length === 0) return result;

    const peer = await getGroupInputPeer();
    const nowSec = Math.floor(Date.now() / 1000);
    const BATCH_SIZE = 100;

    for (let i = 0; i < topicIds.length; i += BATCH_SIZE) {
        const batch = topicIds.slice(i, i + BATCH_SIZE);
        try {
            const resp = await _userClient.call({
                _: 'messages.getForumTopicsByID',
                peer,
                topics: batch,
            });
            for (const topic of resp.topics) {
                if (topic._ !== 'forumTopic') continue;
                const { muteUntil } = normalizePeerNotifyMute(topic.notifySettings, nowSec);
                result.set(topic.id, muteUntil);
                _topicMuteUntilCache.set(topic.id, muteUntil);
            }
        } catch (err) {
            console.warn('[UserBot] Lỗi đọc danh sách trạng thái mute topic:', err);
        }
    }

    return result;
}

/**
 * Tìm file document mới nhất trong supergroup khớp chính xác tên file.
 * Trả về Buffer nội dung file nếu tìm thấy, ngược lại null.
 */
export async function findLatestDocumentByName(fileName: string): Promise<Buffer | null> {
    if (!_userClient || !fileName) return null;

    const extractLatestMatch = (msgs: Message[]): Message | undefined => {
        const matches = msgs.filter(
            m => m.media?.type === 'document' && m.media.fileName === fileName,
        );
        if (matches.length === 0) return undefined;
        matches.sort((a, b) => b.id - a.id);
        return matches[0];
    };

    try {
        const searched = await _userClient.searchMessages({
            chatId: config.telegram.groupId,
            query: fileName,
            filter: { _: 'inputMessagesFilterDocument' },
            limit: 50,
        });
        let matched = extractLatestMatch(searched);

        // Fallback quét 100 document gần nhất phòng trường hợp ký tự '+' khiến search text bị lệch
        if (!matched) {
            const recentDocs = await _userClient.searchMessages({
                chatId: config.telegram.groupId,
                filter: { _: 'inputMessagesFilterDocument' },
                limit: 100,
            });
            matched = extractLatestMatch(recentDocs);
        }

        if (!matched || matched.media?.type !== 'document') return null;
        const bytes = await _userClient.downloadAsBuffer(matched.media);
        return Buffer.from(bytes);
    } catch (err) {
        console.warn(`[UserBot] Lỗi tìm file backup "${fileName}":`, err);
        return null;
    }
}

/**
 * Đồng bộ trạng thái mute của 1 topic trên Telegram theo Zalo thời gian thực.
 * Hỗ trợ cả boolean và mốc muteUntil (Unix timestamp giây; >= 2e9 = vĩnh viễn).
 * Trả về true nếu thực sự có gọi API cập nhật lên Telegram.
 */
export async function syncTelegramTopicMute(
    topicId: number,
    muteUntilOrFlag: boolean | number,
): Promise<boolean> {
    if (!_userClient) return false;

    const nowSec = Math.floor(Date.now() / 1000);
    const targetMuteUntil = normalizeTargetMuteUntil(muteUntilOrFlag, nowSec);
    let cached = _topicMuteUntilCache.get(topicId);
    if (cached === undefined) {
        let query = _pendingTopicMuteQueries.get(topicId);
        if (!query) {
            query = fetchTelegramTopicMuteStates([topicId])
                .then(states => states.get(topicId))
                .finally(() => { _pendingTopicMuteQueries.delete(topicId); });
            _pendingTopicMuteQueries.set(topicId, query);
        }
        cached = await query;
    }
    if (cached !== undefined && isSameMuteState(cached, targetMuteUntil, nowSec)) {
        return false;
    }

    const isMuted = targetMuteUntil > 0;
    const prevCached = cached;
    _selfMuteEchoSuppress.set(topicId, { isMuted, untilMs: Date.now() + 10_000 });
    _topicMuteUntilCache.set(topicId, targetMuteUntil);

    try {
        const peer = await getGroupInputPeer();
        await _userClient.call({
            _: 'account.updateNotifySettings',
            peer: {
                _: 'inputNotifyForumTopic',
                peer,
                topMsgId: topicId,
            },
            settings: targetMuteUntil === 0
                ? { _: 'inputPeerNotifySettings', silent: false, muteUntil: 0 }
                : targetMuteUntil >= 2_000_000_000
                    ? { _: 'inputPeerNotifySettings', silent: true, muteUntil: targetMuteUntil }
                    : { _: 'inputPeerNotifySettings', muteUntil: targetMuteUntil },
        });
        const label = targetMuteUntil === 0
            ? 'UNMUTED'
            : (targetMuteUntil >= 2_000_000_000 ? 'MUTED (forever)' : `MUTED until ${targetMuteUntil}`);
        console.log(`[UserBot] Đồng bộ mute topic ${topicId}: ${label}`);
        return true;
    } catch (err) {
        _selfMuteEchoSuppress.delete(topicId);
        if (prevCached === undefined) {
            _topicMuteUntilCache.delete(topicId);
        } else {
            _topicMuteUntilCache.set(topicId, prevCached);
        }
        console.warn(`[UserBot] Lỗi đồng bộ mute topic ${topicId}:`, err);
        return false;
    }
}

/**
 * Run a Telegram send operation through the User-bot client while wrapping
 * only the final send RPC in `trackUserBotSend` + echo suppression.
 */
export async function sendViaUserClient<T>(
    threadId: number,
    sender: (client: TelegramClient, wrapSend: SendRpcWrapper) => Promise<T>,
): Promise<T> {
    if (!_userClient) throw new Error('User-bot client chưa sẵn sàng');
    const client = _userClient;
    const wrapSend: SendRpcWrapper = (rpc) =>
        sentMsgStore.trackUserBotSend(threadId, async () => {
            const res = await rpc();
            if (Array.isArray(res)) {
                for (const item of res) {
                    if (item && typeof item === 'object' && 'id' in item && typeof item.id === 'number') {
                        sentMsgStore.markUserBotEcho(item.id);
                    }
                }
            } else if (res && typeof res === 'object' && 'id' in res && typeof (res as { id?: unknown }).id === 'number') {
                sentMsgStore.markUserBotEcho((res as { id: number }).id);
            }
            return res;
        });
    return sender(client, wrapSend);
}
