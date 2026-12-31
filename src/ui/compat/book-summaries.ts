import { useLayoutEffect, useMemo } from 'react';
import { prepareExtensionGeneration } from './extension-generation';
import type { useChatMetadata } from '../useChatMetadata';
import type { createHostSlashCommandRegistry } from './host-slash-commands';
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

// 只有明确声明并启用预设小结的扩展才能消费此格式。仅填空位，已有摘要、
// 手工修改和原始正文由各自的写入方维护。不能凭版本号或安装目录推断能力。
export function supplyBookSummaries(settings: unknown, view: ChatRowView, turns: BootstrapData['storyTurns'],
  read: () => Fields, uuid: () => string) {
  const book = fields(settings);
  if (book?.summaryOnlyMode !== true || book.preferPresetSummary !== true) return 0;
  const history = fields(read().baibai_book)?.summaries;
  if (history != null && (!Array.isArray(history) || history.some(s => fields(s)?.imported))) return 0;
  const byId = new Map(turns.map(t => [t.turnId, t]));
  let count = 0;
  view.targets.forEach((target, i) => {
    if (target?.kind !== 'assistant') return;
    const t = byId.get(target.turnId);
    const row = view.rows[i];
    const text = t?.memorySummary?.trim();
    if (!row || !t || t.hidden || t.userOnly || target.index !== t.index || !text || text.length > 16000 ||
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

// 隐藏范围只在扩展视图生效，切档和重载时从已保存的消息附加字段恢复。
type ExecuteSlash = ReturnType<typeof createHostSlashCommandRegistry>['executeSlashCommandsWithOptions'];
export function useExtensionHistory(options: {
  scope: string; rows: ChatRow[]; buffer: ChatRow[]; execute: ExecuteSlash;
  current: () => { data: BootstrapData | null; view: ChatRowView; name?: string; settings: Fields } | undefined;
  runtime: { hasGenerationInterceptors(name: string): boolean };
  metadata: Pick<ReturnType<typeof useChatMetadata>, 'read' | 'flushPending'>;
  uuid: () => string;
}) {
  const { scope, buffer, execute, current, runtime, metadata, uuid } = options;
  const hidden = useMemo(() => new WeakSet<ChatRow>(), [scope]);
  function active() {
    const state = current();
    if (state?.data && acceptsBookWindow(state.data, state.settings.baibai_book, state.name) &&
        runtime.hasGenerationInterceptors('bbs_generateInterceptor')) return state;
  }
  function sync(rows: ChatRow[]) {
    const enabled = !!active();
    if (enabled || wasActive.current) restoreBookWindow(rows, hidden, enabled);
    wasActive.current = enabled;
  }
  const wasActive = useMemo(() => ({ current: false }), [scope]);
  useLayoutEffect(() => { sync(options.rows); });

  const executeSlash: ExecuteSlash = async (...args) => {
    if (!args[1] && active() && applyBookWindow(buffer, hidden, args[0])) {
      return { pipe: '', isAborted: false, isError: false };
    }
    return execute(...args);
  };
  async function prepare(args: Parameters<typeof prepareExtensionGeneration>[0], checkCurrent: () => void) {
    checkCurrent();
    const state = args.type === 'normal' && active();
    // 先交给扩展，再触发 GENERATION_STARTED，否则扩展已经发起补摘请求。
    const supplied = state && state.data && supplyBookSummaries(
      state.settings.baibai_book, state.view, state.data.storyTurns, metadata.read, uuid,
    );
    const prompts = await prepareExtensionGeneration(args);
    checkCurrent();
    // 新分组可能还在防抖队列里，沿用原队列和版本检查。
    if ((supplied || prompts.some(p => p.native && p.id === 'st:baibai_book_memory_history')) && active()) {
      await metadata.flushPending().catch(error => console.warn('摘要配对未保存，沿用原历史', error));
    }
    return prompts;
  }
  return { sync, executeSlash, prepare };
}
