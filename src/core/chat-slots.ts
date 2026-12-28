import type { ChatSlotSummary } from './types.js';

// 完整读取和正文增量回执共用同一份展示数据，避免清空前显示的轮数和校验版本不一致。
export function chatSlotSummary(
  position: number, slotId: string, storyKey: string, turnCount: number, updatedAt: string, revision?: string,
): ChatSlotSummary {
  return { slotId, storyKey, turnCount, updatedAt, revision, label: `存档 ${position} · ${turnCount}轮` };
}
