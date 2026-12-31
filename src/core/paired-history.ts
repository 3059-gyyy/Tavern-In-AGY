import { createHash } from 'node:crypto';
import type { StoryTurn, TavernConfig } from './types.js';

export type HistoryLeaf = { id: string; index: number; turnId: string; stamp: string; summary: string };
export type HistoryGroup = { id: string; level: number; childIds: string[]; text: string };
export type PairedHistory = {
  greeting: number; openingId?: string; leaves: HistoryLeaf[]; parents: HistoryGroup[]; source: 'import' | 'extension';
};
export type HistorySpan = { start: number; end: number; text: string; supplied: boolean };
export const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

export function pairingEnabled(config: TavernConfig) {
  return config.memoryPlugin?.enabled === true && config.memoryPlugin.pairedHistory === true;
}

// 同一候选可原地编辑，同一正文也可在不同候选里出现。内容和候选 ID 分开校验，
// 仅在明确复制存档或重新导入时，才允许保留内容指纹并映射新 ID。
export function historyStamp(t: StoryTurn) {
  return digest([t.index, t.userMessage || '', t.narrative, t.memorySummary?.trim() || '']);
}

export function boundedHistory(book: PairedHistory) {
  if (!book.leaves.length || JSON.stringify(book).length > 256_000) return;
  const ids = [...book.leaves, ...book.parents].map(n => n.id);
  if (book.openingId) ids.push(book.openingId);
  const indices = new Set(book.leaves.map(l => l.index));
  if (new Set(ids).size === ids.length && indices.size === book.leaves.length) return book;
}

function matches(leaf: HistoryLeaf, turn?: StoryTurn): turn is StoryTurn {
  return !!turn && !turn.hidden && !turn.userOnly && leaf.turnId === turn.turnId && leaf.stamp === historyStamp(turn);
}

// 只接受同一存档内连续且子项完整的分组。外部已提供摘要时，只抵扣能逐段核实的内容。
// 没有外部注入时，交给历史组装器按近期窗口与原有预算挑选合适的层级。
export function resolveHistorySpans(
  book: PairedHistory, turns: StoryTurn[], supplied?: ReadonlyMap<string, string>,
) {
  const spans: HistorySpan[] = [];
  const parents: HistoryGroup[] = [];
  type Range = { start: number; end: number; level: number };
  const ranges = new Map<string, Range>();
  const { openingId } = book;
  if (openingId && !book.leaves.some(l => l.id === openingId) && !book.parents.some(p => p.id === openingId)) {
    ranges.set(openingId, { start: 0, end: 0, level: 0 });
  }
  for (const leaf of book.leaves) {
    const t = turns[leaf.index - 1];
    if (!matches(leaf, t)) continue;
    ranges.set(leaf.id, { start: t.index, end: t.index, level: 0 });
    const text = supplied?.get(leaf.summary);
    if (text) spans.push({ start: t.index, end: t.index, text, supplied: true });
  }
  const texts = new Set<string>();
  const claimed = new Set<string>();
  for (const parent of book.parents) {
    const children: Range[] = [];
    for (const id of parent.childIds) {
      // 同一项不能属于两个组，也不能在组内重复计数。
      if (claimed.has(id)) return { spans: [], parents: [] };
      claimed.add(id);
      const range = ranges.get(id);
      if (range) children.push(range);
    }
    children.sort((a, b) => a.start - b.start);
    if (!children.length || children.length !== parent.childIds.length ||
        Math.max(...children.map(c => c.level)) + 1 !== parent.level ||
        children.some((c, i) => i > 0 && children[i - 1].end + 1 !== c.start)) continue;
    const start = children[0].start, end = children[children.length - 1].end;
    ranges.set(parent.id, { start, end, level: parent.level });
    if (!end || (!start && end === 1) || (supplied && !supplied.has(digest(parent.text)))) continue;
    if (texts.has(parent.text)) return { spans: [], parents: [] };
    texts.add(parent.text);
    parents.push(parent);
    spans.push({ start: Math.max(1, start), end, text: parent.text, supplied: !!supplied });
  }
  return { spans, parents };
}

// 导出时逐组重验，排除已删除、被隐藏、编辑过或已换候选的旧剧情。
// 文件不携带本机 turnId、插件设置或未被章节引用的消息附加字段。
export function exportHistorySnapshot(book: PairedHistory | undefined, turns: StoryTurn[], greeting: number) {
  if (!book || book.greeting !== greeting) return;
  const { parents } = resolveHistorySpans(book, turns);
  if (!parents.length) return;
  const used = new Set(parents.flatMap(p => p.childIds));
  const leaves = book.leaves.filter(l => used.has(l.id)).map(({ id, index, stamp, summary }) => ({ id, index, stamp, summary }));
  const openingId = book.openingId && used.has(book.openingId) ? book.openingId : undefined;
  return { version: 1, greeting, openingId, leaves, parents };
}
