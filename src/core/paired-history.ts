import { createHash } from 'node:crypto';
import type { ScriptInjectedPrompt, ScopedVariablesBuckets, StoryTurn, TavernConfig } from './types.js';

type Fields = Record<string, unknown>;
type Leaf = { id: string; index: number; stamp: string; summary: string };
type Parent = { id: string; level: number; childIds: string[]; text: string };
export type PairedHistory = {
  greeting: number; leaves: Leaf[]; parents: Parent[]; source: 'import' | 'extension';
};
export type HistorySpan = { start: number; end: number; text: string; supplied: boolean };
const record = (v: unknown): Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const validId = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256;
const validText = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 16000;
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

export function pairingEnabled(config: TavernConfig) {
  return config.memoryPlugin?.enabled === true && config.memoryPlugin.pairedHistory === true;
}

// A turn ID survives in-place edits. Bind the selected reply and the exact summary as well.
function stamp(t: StoryTurn) {
  return digest([t.turnId, t.index, t.userMessage, t.narrative, t.memorySummary]);
}

function parents(metadata: Fields): Parent[] {
  const rows = record(metadata.baibai_book).summaries;
  if (!Array.isArray(rows) || rows.length > 4096) return [];
  const result: Parent[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    const { id, level, childIds, text, imported } = record(row);
    if (!validId(id) || ids.has(id)) return [];
    ids.add(id);
    if (imported || !validText(text) || typeof level !== 'number' || !Number.isSafeInteger(level) ||
        level < 1 || level > 32 || !Array.isArray(childIds) || !childIds.length ||
        childIds.length > 4096 || !childIds.every(validId)) continue;
    result.push({ id, level, childIds, text: text.trim() });
  }
  return result.sort((a, b) => a.level - b.level);
}

function readLeaf(t: StoryTurn, extra: Fields, swipe: unknown): Leaf | undefined {
  const leaf = record(extra.bbs_leaf);
  if (t.userOnly || t.hidden || extra.bbs_omit || extra.bbs_internal_notice || extra.tavern_hidden_turn ||
      !Number.isSafeInteger(swipe) || Number(swipe) < 0 || (leaf.swipe ?? 0) !== swipe ||
      !validId(leaf.id) || !validText(leaf.text) || leaf.seed ||
      (t.memorySummary !== undefined && leaf.text.trim() !== t.memorySummary.trim())) return;
  return { id: leaf.id, index: t.index, stamp: stamp(t), summary: digest(leaf.text.trim()) };
}

function bounded(book: PairedHistory) {
  if (!book.leaves.length || JSON.stringify(book).length > 256_000) return;
  const ids = [...book.leaves, ...book.parents].map(n => n.id);
  if (new Set(ids).size === ids.length) return book;
}

// Called only for an opted-in import. Do not copy raw third-party metadata into the script runtime.
export function importedHistory(metadata: unknown, rows: { extra?: unknown; swipe_id?: unknown; mes?: unknown;
  is_user?: unknown; swipes?: unknown }[], turns: StoryTurn[], greeting: number, opening: string) {
  const groups = parents(record(metadata));
  if (!groups.length || rows[0]?.mes !== opening || (rows[0]?.swipe_id ?? 0) !== greeting) return;
  const leaves: Leaf[] = [];
  let cursor = 1;
  for (const t of turns) {
    const user = rows[cursor]?.is_user === true ? rows[cursor++] : undefined;
    const msg = rows[cursor++];
    if (!msg || msg.is_user || user?.mes !== t.userMessage || msg.mes !== t.narrative ||
        record(user?.extra).bbs_omit || record(user?.extra).bbs_internal_notice) break;
    const swipe = msg.swipe_id ?? 0;
    if (Array.isArray(msg.swipes) && msg.swipes[Number(swipe)] !== msg.mes) continue;
    const leaf = readLeaf(t, record(msg.extra), swipe);
    if (leaf) leaves.push(leaf);
  }
  return bounded({ source: 'import', greeting, leaves, parents: groups });
}

// Only trust new leaf writes from the revision displayed by the sender. A metadata-only
// update must never rebind an old leaf to edited prose or a different reply.
export function captureExtensionHistory(
  scoped: ScopedVariablesBuckets, key: string, turns: StoryTurn[], greeting: number,
  changed: { key: string; previous: Fields | null; value: Fields | null }[],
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
  const leaves: Leaf[] = [];
  for (const t of turns) {
    const id = JSON.stringify(['assistant', t.turnId]);
    const extra = record(records[id]?.extra);
    const player = record(records[JSON.stringify(['user', t.turnId])]?.extra);
    if (player.bbs_omit || player.bbs_internal_notice || player.tavern_hidden_turn) continue;
    const leaf = readLeaf(t, extra, 0);
    if (!leaf) continue;
    const known = old.get(leaf.id);
    if (known ? known.stamp === leaf.stamp && known.summary === leaf.summary : fresh.has(id)) leaves.push(leaf);
  }
  const groups = parents(scoped.metadataByStoryKey?.[key] ?? {});
  const next = bounded({ source: 'extension', greeting, leaves, parents: groups });
  if (next) (scoped.pairedHistoryByStoryKey ??= {})[key] = next;
  else if (scoped.pairedHistoryByStoryKey) delete scoped.pairedHistoryByStoryKey[key];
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
  const book = scoped?.pairedHistoryByStoryKey?.[key];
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
  const supplied = (text: string) => rows.has(text.replace(/\r\n/g, '\n'));
  const nativeTexts = new Map([...rows].map(text => [digest(text), text]));
  const spans: HistorySpan[] = [];
  const ranges = new Map<string, { start: number; end: number; level: number }>();
  // The opening can be the first child of an automatic merge. Only account for
  // it as part of an existing native prompt, never synthesize an opening summary.
  if (injected && book.source === 'extension') {
    const opening = scoped?.messageFieldsByStoryKey?.[key]?.[JSON.stringify(['greeting', book.greeting])];
    const extra = record(opening?.extra);
    const leaf = record(extra.bbs_leaf);
    if (validId(leaf.id) && validText(leaf.text) && !leaf.seed && !extra.bbs_omit &&
        !extra.bbs_internal_notice && !extra.tavern_hidden_turn && (leaf.swipe ?? 0) === book.greeting &&
        !book.leaves.some(l => l.id === leaf.id) && !book.parents.some(p => p.id === leaf.id)) {
      ranges.set(leaf.id, { start: 0, end: 0, level: 0 });
    }
  }
  for (const leaf of book.leaves) {
    const t = turns[leaf.index - 1];
    if (!t || t.hidden || t.userOnly || stamp(t) !== leaf.stamp) continue;
    ranges.set(leaf.id, { start: t.index, end: t.index, level: 0 });
    const text = t.memorySummary?.trim() || nativeTexts.get(leaf.summary);
    if (injected && text && supplied(text) && digest(text) === leaf.summary) {
      spans.push({ start: t.index, end: t.index, text, supplied: true });
    }
  }
  const texts = new Set<string>();
  const claimed = new Set<string>();
  for (const parent of book.parents) {
    // This is a forest. Competing parents must not silently select one another's children.
    if (parent.childIds.some(id => claimed.has(id))) return none;
    for (const id of parent.childIds) claimed.add(id);
    const children = parent.childIds.flatMap(id => ranges.get(id) ?? []).sort((a, b) => a.start - b.start);
    if (!children.length || children.length !== parent.childIds.length ||
        Math.max(...children.map(c => c.level)) + 1 !== parent.level ||
        children.some((c, i) => i > 0 && children[i - 1].end + 1 !== c.start)) continue;
    const start = children[0].start, end = children[children.length - 1].end;
    ranges.set(parent.id, { start, end, level: parent.level });
    if (!end || (!start && end === 1) || (injected && !supplied(parent.text))) continue;
    if (texts.has(parent.text)) return none;
    texts.add(parent.text);
    spans.push({ start: Math.max(1, start), end, text: parent.text, supplied: !!injected });
  }
  return { spans, delivered: injected && spans.length ? digest(injected) : undefined };
}

// Only an identical, already delivered history prompt on this writer can be skipped.
// Changed history, scanning, state, time, recall and all other extension keys stay intact.
export function deltaPrompts(prompts: ScriptInjectedPrompt[] | undefined, delivered?: string) {
  return delivered ? prompts?.filter(p => !nativeHistory(p) || digest(p) !== delivered) : prompts;
}
