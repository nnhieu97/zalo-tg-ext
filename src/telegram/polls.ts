import type { Dispatcher } from '@mtcute/dispatcher';
import { pollStore } from '../store.js';
import { zaloApiWithRetry } from '../utils/zaloRetry.js';
import { doLockPoll, refreshPollScore, type TelegramBridgeState } from './handlerContext.js';

/** Register Telegram poll state and vote sync handlers on the mtcute Dispatcher. */
export function registerPolls(dp: Dispatcher, state: TelegramBridgeState): void {
  dp.onPollUpdate(async (upd) => {
    if (!upd.poll.isClosed || !state.currentApi) return;
    const entry = pollStore.getByTgPollUUID(upd.pollId.toString());
    if (!entry) return;
    try {
      await doLockPoll(entry, state.currentApi);
    } catch (err) {
      console.error('[TG→Zalo] Failed to lock poll on Zalo:', err);
    }
  });

  dp.onPollVote(async (upd) => {
    const entry = pollStore.getByTgPollUUID(upd.pollId.toString());
    if (!entry || !state.currentApi) return;

    const optionIds = upd.chosenIndexes
      .map((idx) => entry.options[idx]?.option_id)
      .filter((id): id is number => id !== undefined);
    if (optionIds.length === 0) return;

    try {
      await zaloApiWithRetry(() => state.currentApi!.votePoll(entry.pollId, optionIds));
      await refreshPollScore(entry, state.currentApi);
    } catch (err) {
      console.error('[TG→Zalo] Failed to sync poll vote to Zalo:', err);
    }
  });
}
