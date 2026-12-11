import type { ZaloAPI } from '../zalo/types.js';
import { registerUpdaterCallbacks } from '../updater.js';
import { registerTopicsBackupCallbacks } from '../zalo/topicsBackup.js';
import { getBotDispatcher } from './botClient.js';
import { registerCallbacks } from './callbacks.js';
import { registerCommands } from './commands.js';
import type { TelegramBridgeState } from './handlerContext.js';
import { registerOutboundHandler } from './outbound.js';
import { registerPolls } from './polls.js';
import { registerReactions } from './reactions.js';
import { registerSetupWizardCallbacks } from './setupWizard.js';

/**
 * Wire all Telegram → Zalo bot handlers onto the unified mtcute Dispatcher.
 * Returns a setter so src/index.ts can inject the Zalo API after auto-login.
 */
export function setupTelegramHandler(
  initialApi: ZaloAPI | null,
  onZaloLogin: (api: ZaloAPI) => void | Promise<void>,
): (api: ZaloAPI) => void {
  const dp = getBotDispatcher();
  const state: TelegramBridgeState = {
    currentApi: initialApi,
    onZaloLogin,
  };

  // Register prefix callback handlers first
  registerUpdaterCallbacks(dp);
  registerSetupWizardCallbacks(dp);
  registerTopicsBackupCallbacks(dp);

  // Register commands BEFORE the catch-all outbound handler so /commands
  // match first and do not leak through as regular text messages.
  registerCommands(dp, state);
  registerCallbacks(dp, state);
  registerReactions(dp, state);
  registerPolls(dp, state);
  registerOutboundHandler(dp, state);

  return (api: ZaloAPI) => {
    state.currentApi = api;
  };
}
