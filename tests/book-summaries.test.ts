import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StoryLogStore } from '../src/core/story-log.js';
import { describe, expect, it } from 'vitest';
import { captureExtensionHistory, pairedSpans } from '../src/core/st-history.js';
import { createDefaultConfig, type ScopedVariablesBuckets, type StoryTurn } from '../src/core/types.js';
import type { BootstrapData } from '../src/ui/app-model.js';
import { buildChatRows } from '../src/ui/chat-rows.js';
import {
  acceptsBookWindow, applyBookWindow, restoreBookWindow, supplyBookSummaries,
} from '../src/ui/compat/book-summaries.js';
import { createMessageFields } from '../src/ui/compat/message-fields.js';

const config = { ...createDefaultConfig(), memoryPlugin: { enabled: true, pairedHistory: true, recentFullFloors: 4 } };
const settings = { enabled: true, autoSummaryEnabled: true, summaryOnlyMode: true, excludedChars: [] };
const data = { config, storyRevision: 'r', managedExtensions: [
  { enabled: true, generateInterceptor: 'bbs_generateInterceptor' },
] } as unknown as BootstrapData;
const turns = [1, 2].map(index => ({ turnId: 't' + index, index, userMessage: 'request',
  narrative: 'reply ' + index, memorySummary: 'facts ' + index })) as StoryTurn[];
const createView = () => buildChatRows({ characterName: 'C', userName: 'U', activeGreetingIndex: 0,
  turns, greetings: [], savedSnapshots: new Map(), recentSnapshots: new Map() });
const prompt = (text: string) => [{ native: true, id: 'st:baibai_book_memory_history',
  depth: 9999, role: 'system' as const, position: 'in_chat',
  content: 'note\n[历史剧情摘要]\n【time】' + text + '\n〔end〕' }];

describe('managed book compatibility', () => {
  it('requires an active book and opt-in', () => {
    expect(acceptsBookWindow(data, settings, 'C')).toBe(true);
    expect(acceptsBookWindow(data, { ...settings, excludedChars: ['C'] }, 'C')).toBe(false);
    expect(acceptsBookWindow({ ...data, managedExtensions: [] }, settings, 'C')).toBe(false);
    expect(acceptsBookWindow({ ...data, config: createDefaultConfig() }, settings, 'C')).toBe(false);
    expect(acceptsBookWindow(data, { ...settings, autoSummaryEnabled: false }, 'C')).toBe(false);
  });
  it('preserves manual leaves and leaves missing summaries to the extension', () => {
    const { rows } = createView();
    const first = { bbs_leaf: { text: 'manual' }, bbs_hidden: true };
    rows[1].extra = first;
    const hidden = new WeakSet<typeof rows[number]>();
    restoreBookWindow(rows, hidden, true);
    restoreBookWindow(rows, hidden, false);
    expect(rows[1].extra).toBe(first);
    expect(rows[3].extra).toBeUndefined();
    expect(rows[3].mes).toBe('reply 2');
  });
  it('keeps the story untouched and respects manual leaves, imported history, edits and hidden turns', () => {
    const view = createView();
    const first = { bbs_leaf: { text: 'manual' } };
    view.rows[1].extra = first;
    const enabled = { ...settings, preferPresetSummary: true };
    const add = (options: unknown = enabled) => supplyBookSummaries(options, view, turns, () => ({}), () => 'uuid');
    expect(add(settings)).toBe(0);
    expect(add({ ...enabled, summaryOnlyMode: false })).toBe(0);
    expect(add({ ...enabled, preferPresetSummary: 'true' })).toBe(0);
    expect(view.rows[3].extra).toBeUndefined();
    expect(supplyBookSummaries(enabled, view, turns, () => ({ baibai_book: { summaries: [{ imported: true }] } }), () => '')).toBe(0);
    view.rows[3].mes = 'edit';
    expect(add()).toBe(0);
    view.rows[3].mes = 'reply 2';
    expect(supplyBookSummaries(enabled, view, turns.map(t => ({ ...t, hidden: true })), () => ({}), () => '')).toBe(0);
    const before = structuredClone(turns);
    expect(add()).toBe(1);
    expect(turns).toEqual(before);
    expect(add()).toBe(0);
    expect(view.rows[1].extra).toBe(first);
    expect(view.rows[3]).toMatchObject({ mes: 'reply 2', extra: { bbs_leaf: { text: 'facts 2', source: 'preset', sourceSummary: 'facts 2', swipe: 0 } } });
  });
  it('mirrors marked ranges only and never removes a foreign hide', () => {
    const { rows } = createView();
    const hidden = new WeakSet<typeof rows[number]>();
    const apply = (cmd: string) => applyBookWindow(rows, hidden, cmd);
    rows[0].extra = { bbs_hidden: true };
    expect(apply('/hide 0-1')).toBe(false);
    rows[1].extra = { bbs_hidden: true };
    expect(apply('/hide 0-4')).toBe(false);
    expect(apply('/hide 0 | /send anything')).toBe(false);
    expect(apply('/hide 0-1')).toBe(true);
    expect(rows.map(r => r.is_system)).toEqual([true, true, false, false]);
    rows[0].extra = rows[1].extra = {};
    expect(apply('/unhide 0-1')).toBe(true);
    rows[0].is_system = true;
    expect(apply('/unhide 0')).toBe(false);
    expect(rows[0].is_system).toBe(true);
    rows[1].extra = { bbs_hidden: true };
    const restored = new WeakSet<typeof rows[number]>();
    restoreBookWindow(rows, restored, false);
    expect(rows[1].is_system).toBe(false);
    restoreBookWindow(rows, restored, true);
    expect(rows[1].is_system).toBe(true);
    rows[1].extra = {};
    expect(applyBookWindow(rows, restored, '/unhide 1')).toBe(true);
    rows[1].extra = { bbs_hidden: true };
    restoreBookWindow(rows, restored, true);
    restoreBookWindow(rows, restored, false);
    expect(rows.map(r => r.is_system)).toEqual([true, false, false, false]);
  });
  it('suppresses only the older overlap of a supplied parent crossing the eight-summary boundary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tavern-book-'));
    try {
      const story = Array.from({ length: 22 }, (_, i) => ({
        ...turns[0], index: i + 1, turnId: 'id' + i, narrative: 'response ' + i, memorySummary: 'fact(' + i + ')',
      }));
      const log = new StoryLogStore(dir);
      const render = (supplied: boolean) => log.formatForForkResume(story, 'C', 'U', {
        memoryPlugin: config.memoryPlugin, pairedSpans: [{ start: 1, end: 20, supplied, text: 'parent' }],
      });
      const paired = render(true);
      expect(paired).not.toContain('fact(11)');
      expect(paired).toContain('fact(12)');
      expect(paired).toContain('fact(19)');
      expect(paired).toContain('response 20');
      expect(render(false)).toContain('fact(0)');
      expect(render(false)).not.toContain('parent');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('recognizes supplied leaves before the first merge, including an asynchronous gap fill', () => {
    const view = createView();
    const fields = createMessageFields();
    fields.bind(view);
    const incomplete = [turns[0], { ...turns[1], memorySummary: undefined }];
    view.rows[1].extra = { bbs_leaf: { id: 'leaf_a', text: 'facts 1', swipe: 0 } };
    view.rows[3].extra = { bbs_leaf: { id: 'b', text: 'native response' } };
    const { changes } = fields.snapshot()();
    const records = Object.fromEntries(changes.map(c => [c.key, c.value!]));
    const scoped: ScopedVariablesBuckets = { messageFieldsByStoryKey: { a: records } };
    captureExtensionHistory(scoped, 'a', incomplete, 0, changes);
    const plan = pairedSpans(config, scoped, 'a', incomplete, prompt('facts 1\n\nnative response'));
    expect(plan.spans.map(s => s.start)).toEqual([1, 2]);
    expect(pairedSpans(config, scoped, 'a', incomplete, prompt('facts 1\ncontinuation')).spans).toEqual([]);
    expect(pairedSpans(config, scoped, 'a', turns, prompt('native response')).spans).toEqual([]);
    const open = { extra: { bbs_leaf: { id: 'open', swipe: 0, text: 'start' } } };
    records[JSON.stringify(['greeting', 0])] = open;
    scoped.metadataByStoryKey = { a: { baibai_book: { summaries: [
      { id: 'p', childIds: ['open', 'leaf_a', 'b'], level: 1, text: 'merged\nmore' },
    ] } } };
    captureExtensionHistory(scoped, 'a', incomplete, 0, []);
    const merged = () => pairedSpans(config, scoped, 'a', incomplete, prompt('merged\nmore')).spans;
    expect(merged()).toEqual([{ start: 1, end: 2, text: 'merged\nmore', supplied: true }]);
    const local = () => pairedSpans(config, scoped, 'a', incomplete).spans;
    expect(local()).toEqual([{ start: 1, end: 2, text: 'merged\nmore', supplied: false }]);
    open.extra.bbs_leaf.swipe = 1;
    expect(local()).toEqual([]);
    expect(merged()).toEqual([]);
  });
});
