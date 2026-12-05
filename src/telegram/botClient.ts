import { TelegramClient } from '@mtcute/node';
import { Dispatcher } from '@mtcute/dispatcher';
import path from 'node:path';
import { config } from '../config.js';
import { JsonTelegramStorage } from './jsonStorage.js';
import { MTCUTE_FULL_NETWORK_OPTIONS } from './mediaSender.js';

export const BOT_COMMANDS = [
  { command: 'login',          description: 'Đăng nhập Zalo bằng QR (Web API)' },
  { command: 'loginweb',       description: 'Đăng nhập Zalo bằng QR (Web API, giống /login)' },
  { command: 'loginapp',       description: 'Đăng nhập Zalo bằng QR (PC App API)' },
  { command: 'search',         description: 'Tìm tên, nhóm hoặc số điện thoại' },
  { command: 'group_info',     description: 'Xem thông tin & thành viên nhóm Zalo hiện tại' },
  { command: 'group_infoall',  description: 'Xem toàn bộ thành viên nhóm Zalo hiện tại' },
  { command: 'recall',         description: 'Thu hồi tin nhắn đã gửi sang Zalo' },
  { command: 'topic',          description: 'Quản lý topic: list | info | delete' },
  { command: 'history',        description: 'Nạp lịch sử chat nhóm vào topic hiện tại' },
  { command: 'autoreply',      description: 'Tự trả lời DM khi offline: on | off | status' },
  { command: 'addgroup',       description: 'Tạo nhóm Zalo mới từ topic hiện tại' },
  { command: 'addfriend',      description: 'Gửi lời mời kết bạn Zalo' },
  { command: 'friendrequests', description: 'Xem & duyệt lời mời kết bạn đang chờ' },
  { command: 'joingroup',      description: 'Tham gia nhóm Zalo qua link mời' },
  { command: 'leavegroup',     description: 'Rời nhóm Zalo của topic hiện tại' },
  { command: 'status',         description: 'Xem trạng thái kết nối & thống kê bridge' },
  { command: 'restart',        description: 'Khởi động lại bridge (chỉ admin)' },
  { command: 'setup',          description: 'Cấu hình biến env qua wizard (chỉ admin)' },
  { command: 'admin',          description: 'Admin panel: trạng thái, cache, tra mapping' },
  { command: 'update',         description: 'Kiểm tra bản cập nhật mới cho bridge' },
  { command: 'seed',           description: 'Xem mã seed giải mã backup Zalo' },
] as const;

let _botClient: TelegramClient | null = null;
let _botDispatcher: Dispatcher | null = null;

export function getBotStoragePath(): string {
  return path.resolve(config.dataDir, 'bot-storage.json');
}

export function createBotClient(): { client: TelegramClient; dp: Dispatcher } {
  if (_botClient && _botDispatcher) {
    return { client: _botClient, dp: _botDispatcher };
  }
  if (!config.telegram.apiId || !config.telegram.apiHash) {
    throw new Error('TG_API_ID và TG_API_HASH là bắt buộc để khởi tạo mtcute botClient.');
  }

  const storage = new JsonTelegramStorage(getBotStoragePath());
  const client = new TelegramClient({
    apiId: config.telegram.apiId,
    apiHash: config.telegram.apiHash,
    storage,
    network: MTCUTE_FULL_NETWORK_OPTIONS,
  });

  const dp = Dispatcher.for(client);
  dp.onError((err) => {
    console.error('[Telegram] Update handler failed:', err);
    return true;
  });

  _botClient = client;
  _botDispatcher = dp;
  return { client, dp };
}

export function getBotClient(): TelegramClient {
  if (!_botClient) {
    return createBotClient().client;
  }
  return _botClient;
}

export function getBotDispatcher(): Dispatcher {
  if (!_botDispatcher) {
    return createBotClient().dp;
  }
  return _botDispatcher;
}

export async function startBotClient(): Promise<void> {
  const { client } = createBotClient();
  await client.start({ botToken: config.telegram.token });
}

export async function syncBotCommands(): Promise<void> {
  const client = getBotClient();
  await client.setMyCommands({
    commands: BOT_COMMANDS.map((c) => ({
      _: 'botCommand',
      command: c.command,
      description: c.description,
    })),
  });
}

export async function isTelegramGroupAdmin(
  userId: number,
  client: Pick<TelegramClient, 'getChatMember'> = getBotClient(),
): Promise<boolean> {
  try {
    const member = await client.getChatMember({
      chatId: config.telegram.groupId,
      userId,
    });
    return member?.status === 'creator' || member?.status === 'admin';
  } catch {
    return false;
  }
}

export async function stopBotClient(): Promise<void> {
  if (!_botClient) return;
  const client = _botClient;
  _botClient = null;
  _botDispatcher = null;
  await client.destroy();
}
