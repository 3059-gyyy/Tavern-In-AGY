import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateSlotVariables } from '../src/core/chat-slots.js';
import { deltaPrompts, pairedSpans } from '../src/core/st-history.js';
import { parseSillyTavernChatJsonl } from '../src/core/st-chat-importer.js';
import { serializeSillyTavernChat } from '../src/core/st-chat-exporter.js';
import { estimateContextTokens, StoryLogStore } from '../src/core/story-log.js';
import { createDefaultConfig, type StoryTurn } from '../src/core/types.js';

const leaf = (i: number) => ({ id: 'l' + i, text: '小结' + i + '。' + '摘'.repeat(196), swipe: 0 });
const group = (n: number) => ({
  id: 'p' + n, level: 1, childIds: Array.from({ length: 8 }, (_, i) => leaf(8 * n + i + 1).id),
  text: '父组' + n + '。' + '合'.repeat(396),
});
function sample() {
  const summaries = Array.from({ length: 5 }, (_, n) => group(n));
  return {
    header: { chat_metadata: { baibai_book: { summaries } } },
    messages: Array.from({ length: 42 }, (_, i) => [
      { is_user: true, mes: '输入' + (i + 1) },
      { is_user: false, mes: '原文' + (i + 1) + '。' + '文'.repeat(500),
        extra: { bbs_leaf: leaf(i + 1), tavern_memory_summary: leaf(i + 1).text } },
    ] as const),
  };
}
function parse(s = sample(), enabled = true) {
  return parseSillyTavernChatJsonl([s.header, { mes: '开始' }, ...s.messages.flat()]
    .map(x => JSON.stringify(x)).join('\n'), { greetings: ['开始'], pairedHistory: enabled });
}

describe('paired multi-turn history', () => {
  let dir: string;
  let log: StoryLogStore;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-paired-'));
    log = new StoryLogStore(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const memoryPlugin = { enabled: true, pairedHistory: true, recentFullFloors: 4 };
  const config = { ...createDefaultConfig(), activeCardId: 'a', memoryPlugin };
  function render(parsed = parse(), turns: StoryTurn[] = parsed.turns, key = 'a', bytes?: number) {
    const scoped = parsed.pairedHistory ? { pairedHistoryByStoryKey: { a: parsed.pairedHistory } } : {};
    const { spans } = pairedSpans(config, scoped, key, turns);
    return log.formatForForkResume(turns, 'Guide', 'User', { memoryPlugin, pairedSpans: spans, maxContextBytes: bytes });
  }
  it('has byte-identical fallback without a book, with the option off or in another slot', () => {
    const data = sample();
    data.header.chat_metadata.baibai_book.summaries = [];
    const before = parse(data, false);
    const baseline = log.formatForForkResume(before.turns, 'Guide', 'User', {
      memoryPlugin: { enabled: true, recentFullFloors: 4 },
    });
    expect(parse(data).pairedHistory).toBeUndefined();
    expect(parse(sample(), false).pairedHistory).toBeUndefined();
    expect(render(parse(data))).toBe(baseline);
    expect(render(parse(sample(), false))).toBe(baseline);
    expect(render(parse(), undefined, 'b')).toBe(baseline);
    expect(render(parse(), undefined, 'a', 2200)).toBe(render(before, undefined, 'a', 2200));
  });
  it('replaces 32 old rows once, retaining the newest 8 summaries and 2 complete turns', () => {
    const input = parse();
    const base = render({ ...input, pairedHistory: undefined });
    const paired = render(input);
    for (let n = 0; n < 4; n++) expect(paired.split(group(n).text)).toHaveLength(2);
    expect(paired).not.toContain(group(4).text);
    for (let n = 1; n <= 42; n++) {
      expect(paired.includes(leaf(n).text)).toBe(n > 32 && n <= 40);
      expect(paired.includes('原文' + n + '。')).toBe(n > 40);
    }
    console.log('Paired history tokens', estimateContextTokens(base), estimateContextTokens(paired));
    expect(estimateContextTokens(paired)).toBeLessThan(estimateContextTokens(base) / 2);
  });
  it('matches the normalized message after extracting an inline summary without accepting changed prose', () => {
    const data = sample();
    const row = { ...data.messages[0][1] };
    data.messages[0] = [data.messages[0][0], row];
    row.mes += '\n<memory_summary>' + leaf(1).text + '</memory_summary>';
    delete (row.extra as Record<string, unknown>).tavern_memory_summary;
    const parsed = parse(data);
    expect(render(parsed)).toContain(group(0).text);
    const pair = () => parseSillyTavernChatJsonl(
      [data.header, { mes: '开始' }, ...data.messages.flat()].map(x => JSON.stringify(x)).join('\n'),
      { greetings: ['开始'], matchTurns: parsed.turns, pairedHistory: true },
    );
    expect(render(pair(), parsed.turns)).toContain(group(0).text);
    row.mes = '修改' + row.mes;
    expect(render(pair(), parsed.turns)).not.toContain(group(0).text);
    expect(render(pair(), parsed.turns)).toContain(group(1).text);
  });
  it('uses the importer’s turn boundaries across consecutive player messages', () => {
    const data = sample();
    const rows = data.messages.flat();
    rows.splice(1, 0, { is_user: true, mes: '第二段输入' });
    const parsed = parseSillyTavernChatJsonl(
      [data.header, { mes: '开始' }, ...rows].map(x => JSON.stringify(x)).join('\n'),
      { greetings: ['开始'], pairedHistory: true },
    );
    expect(parsed.turns[0].userMessage).toBe('输入1\n\n第二段输入');
    expect(render(parsed)).toContain(group(0).text);
    expect(render(parsed)).toContain(group(1).text);
  });
  it('remaps copied replies and drops the deleted slot without changing the source', () => {
    const input = parse();
    log.replaceTurns('a', input.turns);
    const copy = log.duplicateSlot('a', 'a');
    const books: Record<string, NonNullable<typeof input.pairedHistory>> = { a: input.pairedHistory! };
    const scoped = { pairedHistoryByStoryKey: books };
    updateSlotVariables(scoped, copy.storyKey, { source: 'a', turnIds: copy.turnIds });
    const turns = log.readTurns(copy.storyKey);
    expect(turns[0].turnId).not.toBe(input.turns[0].turnId);
    expect(pairedSpans(config, scoped, copy.storyKey, turns).spans).toHaveLength(5);
    expect(pairedSpans(config, scoped, copy.storyKey, input.turns).spans).toEqual([]);
    turns[0].hidden = true;
    expect(pairedSpans(config, scoped, copy.storyKey, turns).spans).toHaveLength(4);
    updateSlotVariables(scoped, copy.storyKey);
    expect(Object.keys(books)).toEqual(['a']);
    expect(render(input)).toContain(group(0).text);
  });
  it('recognizes a compressed opening and matching rows only on opt-in, including a round trip', () => {
    const data = sample();
    data.header.chat_metadata.baibai_book.summaries[0].childIds.unshift('intro');
    const greeting = { mes: '开始', extra: { bbs_leaf: { id: 'intro', text: '开场' } } };
    const rows = [greeting, ...data.messages.flat()].map((row, i) => i > 16 ? row : {
      ...row, is_system: true, extra: { ...('extra' in row ? row.extra : {}), bbs_hidden: true },
    });
    const raw = [data.header, ...rows].map(x => JSON.stringify(x)).join('\n');
    const options = { greetings: ['开始'], pairedHistory: true };
    expect(parseSillyTavernChatJsonl(raw, { greetings: ['开始'] }).skippedSystemCount).toBe(17);
    const parsed = parseSillyTavernChatJsonl(raw, options);
    expect(parsed.turns).toHaveLength(42);
    expect(render(parsed)).toContain(group(0).text);
    const text = serializeSillyTavernChat({
      turns: parsed.turns, characterName: 'C', userName: 'U', greetingIndex: 0, greetings: ['开始'],
      pairedHistory: parsed.pairedHistory,
    });
    expect(render(parseSillyTavernChatJsonl(text, options))).toContain(group(0).text);
    const foreign = raw.replace('"bbs_hidden":true', '"bbs_hidden":false');
    expect(parseSillyTavernChatJsonl(foreign, options).skippedSystemCount).toBe(1);
  });
  it('exports only verified chapters and rebinds them to the new turn IDs on import', () => {
    const parsed = parse();
    parsed.turns[0].narrative = '改过的第一轮';
    const text = serializeSillyTavernChat({
      turns: parsed.turns, characterName: 'C', userName: 'U', greetingIndex: 0, greetings: ['开始'],
      pairedHistory: parsed.pairedHistory,
    });
    const restored = (raw = text) => parseSillyTavernChatJsonl(raw, { greetings: ['开始'], pairedHistory: true });
    expect(text).not.toContain(group(0).text);
    expect(text).not.toContain('bbs_leaf');
    expect(render(restored())).toContain(group(1).text);
    expect(render(restored(text.replace('原文9。', '新内容。')))).not.toContain(group(1).text);
    expect(parseSillyTavernChatJsonl(text, { greetings: ['开始'] }).pairedHistory).toBeUndefined();
  });
  it('preserves unknown injections and keeps time, scan and recall prompts independent', () => {
    const { turns, pairedHistory } = parse();
    const scoped = { pairedHistoryByStoryKey: { a: pairedHistory! } };
    const history = { id: 'st:baibai_book_memory_history', native: true, role: 'system' as const,
      position: 'in_chat', depth: 9999, content: group(0).text + '\n' + leaf(33).text };
    const other = ['time_tag', 'vector_recall', 'memory_state'].map(id =>
      ({ ...history, id: 'st:baibai_book_' + id, content: id }));
    const prompts = [history, ...other];
    const plan = pairedSpans(config, scoped, 'a', turns, prompts);
    expect(plan.spans).toHaveLength(2);
    const text = log.formatForForkResume(turns, 'Guide', 'User', { memoryPlugin, pairedSpans: plan.spans });
    expect(text).not.toContain(group(0).text);
    expect(text).not.toContain(leaf(1).text);
    expect(text).not.toContain(leaf(33).text);
    expect(text).toContain(leaf(34).text);
    expect(deltaPrompts(prompts, plan.delivered)).toEqual(other);
    for (const p of [{ ...history, should_scan: true }, { ...history, id: 'other' }, { ...history, depth: 0 }]) {
      expect(pairedSpans(config, scoped, 'a', turns, [p]).spans).toHaveLength(0);
      expect(deltaPrompts([p], plan.delivered)).toEqual([p]);
    }
    expect(pairedSpans({ ...config, activeGreetingIndices: { a: 1 } }, scoped, 'a', turns).spans).toHaveLength(0);
    expect(pairedSpans({ ...config, memoryPlugin: { ...memoryPlugin, pairedHistory: false } }, scoped, 'a', turns).spans).toHaveLength(0);
  });
  it.each(['narrative', 'userMessage', 'turnId', 'memorySummary', 'hidden'] as const)(
    'falls back only for the affected interval on %s changes', field => {
      const input = parse();
      const turns = structuredClone(input.turns);
      Object.assign(turns[1], { [field]: field === 'hidden' ? true : 'changed' });
      const text = render(input, turns);
      expect(text).not.toContain(group(0).text);
      expect(text).toContain(leaf(1).text);
      expect(text).toContain(group(1).text);
    });
  it('uses a complete subtree, rejects wrong swipes, malformed groups and oversized text', () => {
    const s = sample();
    const list = s.header.chat_metadata.baibai_book.summaries;
    list.push({ id: 'root', level: 2, childIds: ['p1', 'p0'], text: 'higher summary' });
    expect(render(parse(s))).toContain('higher summary');
    list.at(-1)!.childIds = ['p0', 'p2'];
    expect(render(parse(s))).not.toContain('higher summary');
    list.at(-1)!.childIds = ['p0', 'p0'];
    expect(render(parse(s))).not.toContain('higher summary');
    list.pop();
    s.messages[1][1].extra.bbs_leaf.swipe = 1;
    list[1].text = '大'.repeat(4000);
    expect(render(parse(s))).toContain(leaf(1).text);
    expect(render(parse(s))).toContain(leaf(9).text);
    list[1].id = list[0].id;
    expect(parse(s).pairedHistory).toBeUndefined();
  });
});
