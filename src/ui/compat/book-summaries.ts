import type { BootstrapData } from '../app-model';
import type { ChatRow, ChatRowView } from '../chat-rows';

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : undefined;

export function acceptsBookWindow(data: BootstrapData | null, settings: unknown, name?: string) {
  const cfg = data?.config.memoryPlugin;
  const book = fields(settings);
  if (!cfg?.enabled || !cfg.pairedHistory || !data?.storyRevision || data.panelPreview ||
      data.pendingSwipe || !name || !book || book.enabled !== true || book.autoSummaryEnabled !== true ||
      !Array.isArray(book.excludedChars) || book.excludedChars.includes(name)) return false;
  return !!data.managedExtensions?.some(e => e.enabled && e.generateInterceptor === 'bbs_generateInterceptor');
}

// Only editions advertising preset import in summary-only mode can consume a text-only
// v1 leaf. Never infer those capabilities from the extension directory or version.
export function acceptsBookSummaries(settings: unknown) {
  const book = fields(settings);
  return book?.summaryOnlyMode === true && book.preferPresetSummary === true;
}

// Rebinding restores extra, not is_system. Only clear flags this bridge set.
export function restoreBookWindow(rows: ChatRow[], hidden: WeakSet<ChatRow>, active: boolean) {
  for (const row of rows) {
    if (!active && hidden.delete(row)) row.is_system = false;
    if (active && !row.is_system && fields(row.extra)?.bbs_hidden === true) {
      row.is_system = true;
      hidden.add(row);
    }
  }
}

// The helper slash API operates on a separate chat array. Mirror only the native
// book's marked ranges on the extension view; never set a story turn's hidden flag.
export function applyBookWindow(rows: ChatRow[], hidden: WeakSet<ChatRow>, command: string) {
  const match = /^\/(hide|unhide) (\d+)(?:-(\d+))?$/.exec(command);
  if (!match) return false;
  const hide = match[1] === 'hide';
  const start = Number(match[2]), end = Number(match[3] ?? match[2]);
  if (end < start || end >= rows.length) return false;
  const range = rows.slice(start, end + 1);
  if (!range.every(row => hide
      ? fields(row.extra)?.bbs_hidden === true && (!row.is_system || hidden.has(row))
      : hidden.has(row) && !fields(row.extra)?.bbs_hidden)) return false;
  for (const row of range) {
    row.is_system = hide;
    if (hide) hidden.add(row);
    else hidden.delete(row);
  }
  return true;
}

// The story log stores <memory_summary> separately. Provide the same leaf the extension
// would have imported from prose, before either generation listener starts a request.
export function supplyBookSummaries(view: ChatRowView, turns: BootstrapData['storyTurns'],
  metadata: Fields, uuid: () => string) {
  const history = fields(metadata.baibai_book)?.summaries;
  if (history != null && (!Array.isArray(history) || history.some(s => fields(s)?.imported))) return 0;
  const byId = new Map(turns.map(t => [t.turnId, t]));
  let count = 0;
  view.targets.forEach((target, i) => {
    if (target?.kind !== 'assistant') return;
    const t = byId.get(target.turnId);
    const row = view.rows[i];
    const text = t?.memorySummary?.trim();
    if (!t || t.hidden || t.userOnly || target.index !== t.index || !text || text.length > 16000 ||
        row.is_user || row.is_system || row.mes !== t.narrative || row.swipe_id !== 0 ||
        row.swipes?.length !== 1 || row.swipes[0] !== row.mes || /<summary\b/i.test(row.mes)) return;
    const extra = row.extra == null ? {} : fields(row.extra);
    if (!extra || 'bbs_leaf' in extra || extra.bbs_omit || extra.bbs_internal_notice || extra.tavern_hidden_turn) return;
    row.extra = { ...extra, bbs_leaf: {
      id: 'leaf_' + uuid(), text, delta: {}, createdAt: Date.now(), swipe: 0,
      v: 1, source: 'preset', sourceSummary: text,
    } };
    count++;
  });
  return count;
}
