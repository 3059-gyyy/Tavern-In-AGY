import type { ChatSlotSummary, ScopedVariablesBuckets, TavernConfig } from './types.js';

export const CHAT_SLOT_NAME_LIMIT = 60;

export function normalizeChatSlotName(name: string): string {
  return Array.from(name.replace(/[\r\n\t]+/g, ' ').trim()).slice(0, CHAT_SLOT_NAME_LIMIT).join('');
}

export function duplicateSlotName(position: number, names: (string | undefined)[]): string {
  const base = Array.from(names[position - 1] || `存档 ${position}`);
  const used = new Set(names);
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' 副本' : ` 副本 ${n}`;
    const name = base.slice(0, CHAT_SLOT_NAME_LIMIT - suffix.length).join('').trimEnd() + suffix;
    if (!used.has(name)) return name;
  }
}

// 普通世界书属于共享资源，只复制绑定。每个存档的分析世界书由 duplicateStoryData 独立保存。
export function slotMetadataPatch(config: TavernConfig, target: string, source?: string): Partial<TavernConfig> {
  const patch: Partial<TavernConfig> = {};
  for (const field of ['activeGreetingIndices', 'chatLorebookIdsByStoryKey'] as const) {
    const map: Record<string, string | number> = { ...config[field] };
    if (source && Object.hasOwn(map, source)) map[target] = map[source];
    else if (Object.hasOwn(map, target)) delete map[target];
    else continue;
    Object.assign(patch, { [field]: map });
  }
  return patch;
}

// 复制与删除沿用同一组按 storyKey 隔离的变量。角色、预设与全局变量始终共享。
export function updateSlotVariables(
  scoped: ScopedVariablesBuckets | undefined, target: string, copy?: { source: string; turnIds: Map<string, string> },
) {
  if (!scoped) return false;
  let changed = false;
  // 复制正文会重建候选 ID。只迁移能在副本中定位的消息，章节仍由读取时的内容校验决定。
  const history = scoped.pairedHistoryByStoryKey;
  if (copy && history?.[copy.source]) {
    const book = structuredClone(history[copy.source]);
    book.leaves = book.leaves.flatMap(leaf => {
      const turnId = copy.turnIds.get(leaf.turnId);
      return turnId ? [{ ...leaf, turnId }] : [];
    });
    history[target] = book;
    changed = true;
  } else if (history && Object.hasOwn(history, target)) {
    delete history[target];
    changed = true;
  }
  for (const field of ['chatByStoryKey', 'metadataByStoryKey', 'messageFieldsByStoryKey', 'scriptByStoryKey'] as const) {
    const bucket = scoped[field];
    if (!bucket) continue;
    if (copy && Object.hasOwn(bucket, copy.source)) {
      bucket[target] = structuredClone(bucket[copy.source]);
    } else if (!copy && Object.hasOwn(bucket, target)) {
      delete bucket[target];
    } else continue;
    changed = true;
  }
  // 只重映射消息键，保留开场白索引与脚本自定义内容。
  const messages = scoped.messageFieldsByStoryKey?.[target];
  if (copy && messages) {
    for (const [id, next] of copy.turnIds) {
      for (const role of ['assistant', 'user']) {
        const key = JSON.stringify([role, id]);
        if (!Object.hasOwn(messages, key)) continue;
        messages[JSON.stringify([role, next])] = messages[key];
        delete messages[key];
      }
    }
  }
  return changed;
}

// 完整读取和正文增量回执共用同一份展示数据，避免清空前显示的轮数和校验版本不一致。
export function chatSlotSummary(
  position: number, slotId: string, storyKey: string, turnCount: number, updatedAt: string, revision?: string, customName?: string,
): ChatSlotSummary {
  const name = customName || `存档 ${position}`;
  return { slotId, storyKey, turnCount, updatedAt, revision, customName, label: `${name} · ${turnCount}轮` };
}
