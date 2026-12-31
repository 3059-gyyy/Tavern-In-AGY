import { useLayoutEffect, useMemo } from 'react';
import type { ScriptInjectedPrompt } from '../../core/types';
import type { createHostSlashCommandRegistry } from './host-slash-commands';
import type { BootstrapData } from '../app-model';
import type { ChatRow } from '../chat-rows';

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

// 扩展的隐藏范围只在扩展视图里生效。翻页与切档会重新绑定 extra，
// 这里不写存档的隐藏字段，也不根据宿主小结替扩展创建消息字段。
type ExecuteSlash = ReturnType<typeof createHostSlashCommandRegistry>['executeSlashCommandsWithOptions'];
export function useExtensionHistory(options: {
  scope: string; rows: ChatRow[]; buffer: ChatRow[]; execute: ExecuteSlash;
  current: () => { data: BootstrapData | null; name?: string; settings: Fields } | undefined;
  runtime: { hasGenerationInterceptors(name: string): boolean };
  flush: () => Promise<void>;
}) {
  const { scope, buffer, execute, current, runtime, flush } = options;
  const hidden = useMemo(() => new WeakSet<ChatRow>(), [scope]);
  function active() {
    const view = current();
    return !!view && acceptsBookWindow(view.data, view.settings.baibai_book, view.name) &&
      runtime.hasGenerationInterceptors('bbs_generateInterceptor');
  }
  function sync(rows: ChatRow[]) {
    const enabled = active();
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
  function flushBeforeSend(prompts: ScriptInjectedPrompt[]) {
    if (!prompts.some(p => p.native && p.id === 'st:baibai_book_memory_history') || !active()) return;
    // 新分组可能还在防抖队列里，沿用原队列和版本检查。
    return flush().catch(error => console.warn('摘要配对未保存，沿用原历史', error));
  }
  return { sync, executeSlash, flushBeforeSend };
}
