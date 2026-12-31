import { getActiveStoryKey, type StoryLogStore } from '../core/story-log.js';
import type { ScriptPromptScope, TavernConfig } from '../core/types.js';

/** 新建与复用写手共用暂存时刻，派发时不重新计时。 */
export function isFreshSubmission(stagedAt: number | undefined): boolean {
  return stagedAt !== undefined && Date.now() - stagedAt <= 300_000;
}

// 检查暂存、派发及写手取用三个时点。两次异步调用之间可能切档或切换同一楼的候选回复。
export function matchesPromptSnapshot(
  config: TavernConfig,
  log: StoryLogStore,
  expected: Pick<ScriptPromptScope, 'cardId' | 'chatSlot' | 'turnId'>,
): boolean {
  const cardId = config.activeCardId || 'default';
  return cardId === expected.cardId &&
    (config.activeChatSlots?.[cardId] || 'default') === expected.chatSlot &&
    log.checkLatestSnapshot(getActiveStoryKey(config), expected.turnId);
}
