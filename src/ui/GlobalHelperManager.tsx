import React, { useId, useRef, useState } from 'react';
import { isHelperScriptImportJson, parseHelperScriptImportJson } from '../core/tavern-helper-compat';
import type { BootstrapData } from './app-model';

export type GlobalHelper = NonNullable<BootstrapData['globalHelperScripts']>[number];

interface Props {
  scripts: GlobalHelper[];
  busy: boolean;
  onImport: (file: File) => Promise<boolean>;
  onToggle: (script: GlobalHelper, enabled: boolean) => void;
  onSetWriterAdapter?: (script: GlobalHelper, adapter: 'twintail' | null) => void;
  onDelete: (script: GlobalHelper) => void;
}

// A standalone file can contain folders or legacy tuples. Never activate new
// code merely because the author marked it enabled, even on an ID match.
export function prepareGlobalHelperImport(text: string, filename: string): string {
  const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isHelperScriptImportJson(raw)) throw new Error('请选择独立的助手脚本 JSON，而不是预设或正则文件。');
  const items = parseHelperScriptImportJson(raw, filename.replace(/\.json$/i, ''), { preserveMissingId: true });
  return JSON.stringify(items.map(script => ({ ...script, enabled: false })));
}

export function GlobalHelperList({ scripts, busy, onToggle, onDelete, onSetWriterAdapter }:
  Pick<Props, 'scripts' | 'busy' | 'onToggle' | 'onSetWriterAdapter'> & Partial<Pick<Props, 'onDelete'>>) {
  const selected = scripts.find(script => script.writerAdapter === 'twintail');
  return (
    <div className="st-prompt-list">
      {onSetWriterAdapter && scripts.length > 0 && (
        <label className="regex-import-choice">
          写手输入 · 双马尾文本适配
          <select className="input" aria-label="写手输入适配脚本" disabled={busy}
            style={{ minWidth: 0, width: '100%', textOverflow: 'ellipsis' }}
            value={selected?.id ?? ''} onChange={event => {
              const next = scripts.find(script => script.id === event.currentTarget.value);
              if (next) onSetWriterAdapter(next, 'twintail');
              else if (selected) onSetWriterAdapter(selected, null);
            }}>
            <option value="">原文</option>
            {scripts.map(script => (
              <option key={script.id} value={script.id}>
                {script.index + 1}. {script.name}{script.enabled ? '' : '（已停用）'}
              </option>
            ))}
          </select>
          <span className="muted">
            {selected && !selected.enabled && '适配已暂停，请启用所选脚本。'}
            请只选可信脚本。切换时可能重载助手，所选脚本启用后可访问侧栏窗口。仅改写侧栏导演模式的当前输入，不转发工具、流式回复或网络请求。
          </span>
        </label>
      )}
      {scripts.map(script => (
        <div key={script.id} className={`st-prompt-row regex-rule-row${script.enabled ? '' : ' disabled'}`}>
          <div className="st-prompt-left">
            <span className="st-prompt-name" title={script.name}>{script.name}</span>
          </div>
          <div className="st-prompt-right">
            <label className="st-switch">
              <input type="checkbox" disabled={busy} checked={script.enabled}
                aria-label={`启用全局助手 ${script.name}`} onChange={e => onToggle(script, e.currentTarget.checked)} />
              <span className="st-slider" />
            </label>
            {onDelete && <button type="button" className="btn btn-xs btn-danger" disabled={busy}
              aria-label={`移除全局助手 ${script.name}`} onClick={() => onDelete(script)}>移除</button>}
          </div>
        </div>
      ))}
    </div>
  );
}

export function GlobalHelperManager({ scripts, busy, onImport, onToggle, onDelete, onSetWriterAdapter }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<File | GlobalHelper | null>(null);
  const deleting = pending && 'index' in pending ? pending : null;
  const stillCurrent = !deleting || scripts.some(s => s.id === deleting.id && s.contentHash === deleting.contentHash);
  return (
    <div className="regex-manager">
      <div className="regex-manager-header">
        <button type="button" className="section-header regex-manager-title" aria-expanded={open}
          aria-controls={listId} onClick={() => setOpen(!open)}>
          <span className="st-prompt-name">{open ? '▾' : '▸'} 全局助手脚本</span>
          <span className="muted">{scripts.filter(s => s.enabled).length}/{scripts.length}</span>
        </button>
        <button type="button" className="btn btn-xs" disabled={busy} onClick={() => input.current?.click()}>
          + 导入助手 JSON
        </button>
        <input ref={input} type="file" accept=".json,application/json" hidden disabled={busy}
          onChange={e => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (file) setPending(file);
          }} />
      </div>
      {pending && (
        <div className="regex-import-choice" role="group" aria-label="确认全局助手操作">
          <div>{deleting
            ? stillCurrent ? `从所有角色中移除「${deleting.name}」？` : '脚本已变更，请重新选择。'
            : `导入「${pending.name}」？相同 ID（无 ID 时按名称）将更新。导入的脚本默认关闭，需重新选择才能改写输入。`}</div>
          <div className="regex-manager-actions">
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => setPending(null)}>取消</button>
            <button type="button" className={`btn btn-xs${deleting ? ' btn-danger' : ''}`} disabled={busy || !stillCurrent}
              onClick={async () => {
                setPending(null);
                if ('index' in pending) onDelete(pending);
                else if (await onImport(pending)) setOpen(true);
              }}>
              {deleting ? '确认移除' : '确认导入'}
            </button>
          </div>
        </div>
      )}
      <div id={listId} hidden={!open}>
        <div className="muted">启用后适用于所有角色，能读取和修改对话数据。请只启用可信脚本。</div>
        <GlobalHelperList scripts={scripts} busy={busy || !!pending} onToggle={onToggle} onDelete={setPending}
          onSetWriterAdapter={onSetWriterAdapter} />
      </div>
    </div>
  );
}
