import { expect, it } from 'vitest';
import { parseLorebookJson } from '../src/core/lorebook-engine';
import { applyNativeWorldInfo, applyNativeWorldInfoEntry, nativeWorldInfo, nativeWorldInfoEntry } from '../src/core/world-info';
import { applyEntryDraft, entryDraft, hasEntryChanges, type EntryDraft } from '../src/ui/WorldbookEntryEditor';

function edit(entry: Record<string, unknown>, patch: Partial<EntryDraft>) {
  const initial = entryDraft(entry);
  return { key: '7', initial, draft: { ...initial, ...patch } };
}

it('round trips embedded placement, zero values and extension fields through the native editor', () => {
  const book = parseLorebookJson({ entries: [{
    id: 7, position: 'before_char', insertion_order: 80, content: 'chapter',
    extensions: { position: 4, role: 2, depth: 3, custom: true },
  }] });
  const [row] = book.entries;
  const native = nativeWorldInfoEntry(row).entries['7'];
  expect(entryDraft(native)).toMatchObject({ position: 4, role: 2, depth: '3', order: '80' });
  const updated = applyEntryDraft(native, edit(native, { role: 1, depth: '0', order: '0' }));
  const saved = applyNativeWorldInfoEntry(book, row, { entries: { 7: updated } });
  expect(saved).toMatchObject({ position: 'in_chat', role: 'user', depth: 0, order: 0 });
  const read = nativeWorldInfoEntry(saved).entries['7'];
  expect(read).toMatchObject({ insertion_order: 0, extensions: { position: 4, role: 1, depth: 0, custom: true } });
  expect(applyEntryDraft(read, edit(read, { position: 0 }))).toMatchObject({ position: 0, extensions: { position: 0 } });
  expect(native.extensions).toEqual({ position: 4, role: 2, depth: 3, custom: true });
});

it('shows the effective depth and preserves unsupported native positions until explicitly changed', () => {
  const book = parseLorebookJson({ entries: { 7: { position: 5, content: 'first' }, 8: { position: 4 } } });
  const { entries } = nativeWorldInfo(book);
  expect(entryDraft(entries['8']).depth).toBe('0');
  const entry = entries['7'];
  expect(entryDraft(entry).position).toBe(5);
  expect(applyEntryDraft(entry, edit(entry, { comment: 'renamed' }))).toEqual({ ...entry, comment: 'renamed' });
  const changed = applyEntryDraft(entry, edit(entry, { position: 1, order: '10' }));
  const saved = applyNativeWorldInfo(book, { entries: { ...entries, 7: changed } });
  expect(nativeWorldInfo(saved).entries['7']).toMatchObject({ position: 1, order: 10 });
  expect(nativeWorldInfo(saved).entries['8']).toEqual(entries['8']);
  const atDepth = applyEntryDraft(entry, edit(entry, { position: 4 }));
  expect(atDepth).toMatchObject({ position: 4, depth: 0, role: 0, extensions: { position: 4, depth: 0, role: 0 } });
});

it('rejects invalid numeric edits without losing inactive fields or blocking unrelated edits', () => {
  const entry = { position: 4, depth: 5, order: -1 };
  for (const value of ['', '-2', '1.5', '1e3', '9007199254740992']) {
    expect(() => applyEntryDraft(entry, edit(entry, { depth: value }))).toThrow(/深度/);
    expect(() => applyEntryDraft(entry, edit(entry, { order: value }))).toThrow(/顺序/);
  }
  expect(applyEntryDraft(entry, edit(entry, { position: 1, depth: '' }))).toMatchObject({ position: 1, depth: 5, order: -1 });
  expect(hasEntryChanges(edit({ position: 0 }, { depth: '6', role: 2 }))).toBe(false);
});
