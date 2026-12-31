// ST 侧只做格式适配。配对记录不包含扩展设置，也不反向创建或改写扩展的摘要。
import type { ScriptInjectedPrompt, ScopedVariablesBuckets, StoryTurn, TavernConfig } from './types.js';
import {
  boundedHistory, digest, historyStamp, pairingEnabled, resolveHistorySpans,
  type HistoryGroup, type HistoryLeaf, type HistorySpan, type PairedHistory,
} from './paired-history.js';

type Fields = Record<string, unknown>;
const record = (v: unknown): Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const validId = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256;
const validText = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 16000;

function parents(rows: unknown, native = false): HistoryGroup[] {
  if (!Array.isArray(rows) || rows.length > 4096) return [];
  const result: HistoryGroup[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    const { id, level, childIds, text, imported } = record(row);
    if (!validId(id) || ids.has(id)) return [];
    ids.add(id);
    if ((native && imported) || !validText(text) || typeof level !== 'number' || !Number.isSafeInteger(level) ||
        level < 1 || level > 32 || !Array.isArray(childIds) || !childIds.length ||
        childIds.length > 4096 || !childIds.every(validId)) continue;
    result.push({ id, level, childIds, text: text.trim() });
  }
  return result.sort((a, b) => a.level - b.level);
}

const omitted = (extra: Fields) => extra.bbs_omit || extra.bbs_internal_notice || extra.tavern_hidden_turn;
export function hasNativeGroups(metadata: unknown) {
  const groups = record(record(metadata).baibai_book).summaries;
  return Array.isArray(groups) && groups.length > 0;
}

export function isBookHidden(extra: unknown) {
  const value = record(extra);
  return value.bbs_hidden === true && !omitted(value) && !value.type;
}

function openingLeafId(extra: unknown, greeting: number) {
  const fields = record(extra);
  const leaf = record(fields.bbs_leaf);
  if (validId(leaf.id) && validText(leaf.text) && !leaf.seed && !omitted(fields) &&
      (leaf.swipe ?? 0) === greeting) return leaf.id;
}

function readLeaf(t: StoryTurn, extra: Fields, swipe: unknown): HistoryLeaf | undefined {
  const leaf = record(extra.bbs_leaf);
  if (t.userOnly || t.hidden || omitted(extra) ||
      !Number.isSafeInteger(swipe) || Number(swipe) < 0 || (leaf.swipe ?? 0) !== swipe ||
      !validId(leaf.id) || !validText(leaf.text) || leaf.seed ||
      (t.memorySummary !== undefined && leaf.text.trim() !== t.memorySummary.trim())) return;
  return { id: leaf.id, index: t.index, turnId: t.turnId, stamp: historyStamp(t), summary: digest(leaf.text.trim()) };
}

type StRow = { extra?: unknown; swipe_id?: unknown; mes?: unknown; is_user?: unknown; swipes?: unknown };

// 使用同一次 JSONL 解析的结果，不再把含 <memory_summary> 的原始文本与已拆出小结的正文比较。
export function importedHistory(
  metadata: unknown, first: StRow, sources: { users: StRow[]; reply: StRow | null }[],
  parsed: StoryTurn[], target: StoryTurn[], greeting: number, opening: string,
) {
  const header = record(metadata);
  const portable = record(header.tavern_paired_history);
  const own = portable.version === 1 && portable.greeting === greeting && Array.isArray(portable.leaves);
  const groups = own ? parents(portable.parents) : parents(record(header.baibai_book).summaries, true);
  if (!groups.length || first.mes !== opening || (first.swipe_id ?? 0) !== greeting) return;
  const leaves: HistoryLeaf[] = [];
  if (own) {
    for (const item of portable.leaves as unknown[]) {
      const { id, index, stamp, summary } = record(item);
      if (!validId(id) || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1 ||
          typeof stamp !== 'string' || typeof summary !== 'string' || !/^[a-f0-9]{64}$/.test(summary)) return;
      const t = target[index - 1], incoming = parsed[index - 1];
      if (!t || !incoming || t.userOnly || t.hidden || incoming.userOnly || incoming.hidden ||
          stamp !== historyStamp(t) || stamp !== historyStamp(incoming)) continue;
      leaves.push({ id, index, turnId: t.turnId, stamp, summary });
    }
  } else {
    for (const incoming of parsed) {
      const t = target[incoming.index - 1];
      const { users, reply: msg } = sources[incoming.index - 1];
      if (!msg || !t || incoming.hidden || users.some(user => omitted(record(user.extra))) ||
          incoming.userMessage !== t.userMessage || incoming.narrative !== t.narrative) continue;
      const swipe = msg.swipe_id ?? 0;
      if (Array.isArray(msg.swipes) && msg.swipes[Number(swipe)] !== msg.mes) continue;
      const leaf = readLeaf(t, record(msg.extra), swipe);
      if (leaf && (!incoming.memorySummary || digest(incoming.memorySummary.trim()) === leaf.summary)) leaves.push(leaf);
    }
  }
  const openingId = own ? portable.openingId : openingLeafId(first.extra, greeting);
  return boundedHistory({ source: 'import', greeting, leaves, parents: groups,
    openingId: validId(openingId) ? openingId : undefined });
}

type MessageChange = { key: string; previous: Fields | null; value: Fields | null };

export function hasHistoryChanges(scoped: ScopedVariablesBuckets, key: string, messages?: MessageChange[]) {
  return scoped.pairedHistoryByStoryKey?.[key]?.source === 'extension' ||
    !!scoped.metadataByStoryKey?.[key]?.baibai_book || !!messages?.some(m => 'bbs_leaf' in record(m.value?.extra));
}

// Only trust new leaf writes from the revision displayed by the sender. A metadata-only
// update must never rebind an old leaf to edited prose or a different reply.
export function captureExtensionHistory(
  scoped: ScopedVariablesBuckets, key: string, turns: StoryTurn[], greeting: number,
  changed: MessageChange[],
) {
  const records = scoped.messageFieldsByStoryKey?.[key];
  if (!records) return;
  const previous = scoped.pairedHistoryByStoryKey?.[key];
  if (previous?.source === 'import') return;
  const fresh = new Set(changed.filter(c => {
    const id = record(record(c.value?.extra).bbs_leaf).id;
    return validId(id) && id !== record(record(c.previous?.extra).bbs_leaf).id;
  }).map(c => c.key));
  const old = new Map(previous?.greeting === greeting
    ? previous.leaves.map(l => [l.id, l]) : []);
  if (!fresh.size && !old.size) return;
  const leaves: HistoryLeaf[] = [];
  for (const t of turns) {
    const id = JSON.stringify(['assistant', t.turnId]);
    const extra = record(records[id]?.extra);
    const player = record(records[JSON.stringify(['user', t.turnId])]?.extra);
    if (omitted(player)) continue;
    const leaf = readLeaf(t, extra, 0);
    if (!leaf) continue;
    const known = old.get(leaf.id);
    if (known ? known.turnId === leaf.turnId && known.stamp === leaf.stamp && known.summary === leaf.summary : fresh.has(id)) leaves.push(leaf);
  }
  const groups = parents(record(scoped.metadataByStoryKey?.[key]?.baibai_book).summaries, true);
  const next = boundedHistory({ source: 'extension', greeting, leaves, parents: groups });
  if (next) (scoped.pairedHistoryByStoryKey ??= {})[key] = next;
  else if (scoped.pairedHistoryByStoryKey) delete scoped.pairedHistoryByStoryKey[key];
}

// 第一组可能从开场白开始。扩展消息里的开场白候选随时能切换，重建历史、导出和去重都要重新核对。
export function pairedHistoryFor(scoped: ScopedVariablesBuckets | undefined, key: string) {
  const book = scoped?.pairedHistoryByStoryKey?.[key];
  if (book?.source !== 'extension') return book;
  const opening = scoped?.messageFieldsByStoryKey?.[key]?.[JSON.stringify(['greeting', book.greeting])];
  return { ...book, openingId: openingLeafId(opening?.extra, book.greeting) };
}

export const pairedHistoryKey = 'st:baibai_book_memory_history';
const otherKeys = new Set(['st:baibai_book_memory_state', 'st:baibai_book_time_tag', 'st:baibai_book_vector_recall']);
function nativeHistory(p: ScriptInjectedPrompt) {
  return p.native && p.id === pairedHistoryKey && !p.should_scan && p.position === 'in_chat' &&
    p.role === 'system' && p.depth === 9999 && !!p.content.trim();
}

export function pairedSpans(config: TavernConfig, scoped: ScopedVariablesBuckets | undefined, key: string,
  turns: StoryTurn[], prompts?: ScriptInjectedPrompt[]): { spans: HistorySpan[]; delivered?: string } {
  const none = { spans: [] };
  if (!pairingEnabled(config)) return none;
  const book = pairedHistoryFor(scoped, key);
  if (!book?.leaves?.length || book.greeting !== (config.activeGreetingIndices?.[key] ?? 0)) return none;
  const scripts = prompts?.filter(p => p.content?.trim() && !(p.native && otherKeys.has(p.id))) ?? [];
  // Unknown scripts may supply their own history. Never remove them or add another set of parents.
  const known = scripts.filter(nativeHistory);
  if (scripts.length && known.length !== 1) return none;
  const injected = known[0];
  // Native history separates nodes with blank lines. A line inside a multi-line
  // summary is not evidence for a separate node. Accept legacy single-line lists too.
  const body = injected?.content.replace(/\r\n/g, '\n').trim() ?? '';
  const framed = body.match(/(?:^|\n)\[历史剧情摘要\]\n([\s\S]+)\n〔[^\n]+$/);
  const nodes = framed || body.includes('\n\n') ? (framed?.[1] ?? body).split(/\n\n+/) : body.split('\n');
  const rows = new Set(nodes.flatMap(node => {
    const value = node.trim();
    return [value, value.replace(/^【[^】\n]*】/, '')];
  }));

  const nativeTexts = injected && new Map([...rows].map(text => [digest(text), text]));
  const { spans } = resolveHistorySpans(book, turns, nativeTexts);
  return { spans, delivered: injected && spans.length ? digest(injected) : undefined };
}

// Only an identical, already delivered history prompt on this writer can be skipped.
// Changed history, scanning, state, time, recall and all other extension keys stay intact.
export function deltaPrompts(prompts: ScriptInjectedPrompt[] | undefined, delivered?: string) {
  return delivered ? prompts?.filter(p => !nativeHistory(p) || digest(p) !== delivered) : prompts;
}
