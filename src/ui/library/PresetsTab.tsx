import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { BootstrapData, PresetPromptSummary, PresetSummary } from '../app-model';
import { callAppTool } from '../app-rpc';
import { useContextPreview, type ContextPreviewProps } from '../useContextPreview';
import { GlobalHelperManager } from '../GlobalHelperManager';
import type { LibraryActions, useScriptLibrary } from './useScriptLibrary';

// 页签切换后保留搜索、折叠位置和未保存的条目。编辑器 DOM 仍随页签卸载。
export function usePresetEditor() {
  const [presetSearch, setPresetSearch] = useState('');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [showPresetHelperList, setShowPresetHelperList] = useState<boolean>(false);
  const [editingPrompt, setEditingPrompt] = useState<{ presetId: string; identifier: string } | null>(null);
  const [editingPromptContent, setEditingPromptContent] = useState<string>('');
  const [editingPromptRole, setEditingPromptRole] = useState<'system' | 'user' | 'assistant'>('system');
  return {
    presetSearch, setPresetSearch, collapsedSections, setCollapsedSections,
    showPresetHelperList, setShowPresetHelperList, editingPrompt, setEditingPrompt,
    editingPromptContent, setEditingPromptContent, editingPromptRole, setEditingPromptRole,
  };
}

function SlotPreview({ item, close, ...props }: ContextPreviewProps & {
  item: PresetPromptSummary;
  close: () => void;
}) {
  const preview = useContextPreview(props, item.identifier);
  const empty = item.enabled ? '（当前插槽为空）' : '（此插槽已关闭）';
  return (
    <div className="prompt-inline-editor">
      <div className="row">
        <span className="muted">插槽只读预览</span>
        <button type="button" className="btn btn-xs" onClick={close}>关闭</button>
      </div>
      <span className="muted">
        按当前存档模拟新会话，未执行 EJS 模板。新输入、临时注入和文本过滤可能改变结果。
      </span>
      <textarea
        aria-label={item.name + '预览'}
        className="textarea"
        readOnly
        rows={8}
        value={!props.data.config.activeCardId ? '请先选择角色卡。' :
          !preview ? '正在读取…' : preview.error || preview.slotContent || empty}
      />
    </div>
  );
}

interface PresetsProps {
  actions: LibraryActions;
  editor: ReturnType<typeof usePresetEditor>;
  scripts: ReturnType<typeof useScriptLibrary>;
  data: BootstrapData;
  activePreset: PresetSummary | null;
}

export function PresetsTab({ actions, editor, scripts, data, activePreset }: PresetsProps) {
  const { appRef, callTool, setStatusMsg } = actions;
  const {
    presetSearch, setPresetSearch, collapsedSections, setCollapsedSections,
    showPresetHelperList, setShowPresetHelperList, editingPrompt, setEditingPrompt,
    editingPromptContent, setEditingPromptContent, editingPromptRole, setEditingPromptRole,
  } = editor;
  const {
    handlePresetUpload, importGlobalHelpers, runScriptMutation, renderRegexManager, regexBusy,
    pendingRegexImport, setPendingRegexImport,
  } = scripts;

  // 编辑中可以同时查阅插槽，预览开合不能丢弃普通条目尚未保存的草稿。
  const [previewSlot, setPreviewSlot] = useState<{ presetId: string; identifier: string } | null>(null);
  const promptRequest = useRef(0);
  useEffect(() => () => { promptRequest.current++; }, [activePreset?.id]);

  const groupedPresetSections = useMemo(() => {
    if (!activePreset) return [];
    const query = presetSearch.trim().toLowerCase();
    const groups: Array<{ title: string; id: string; items: PresetPromptSummary[] }> = [];
    let current = { title: '通用模块', id: '__default__', items: [] as PresetPromptSummary[] };

    for (const item of activePreset.prompts) {
      if (item.isSectionHeader) {
        if (current.items.length > 0) groups.push(current);
        current = { title: item.name, id: item.identifier, items: [] };
        continue;
      }
      if (
        query &&
        !item.name.toLowerCase().includes(query) &&
        !item.identifier.toLowerCase().includes(query)
      ) {
        continue;
      }
      current.items.push(item);
    }
    if (current.items.length > 0) groups.push(current);
    return groups;
  }, [activePreset, presetSearch]);

  return (
    <div className="card-box">
      <div className="row">
        <strong>社区预设（Prompt Manager）</strong>
        <label className="btn btn-primary">
          + 导入 JSON
          <input type="file" accept=".json" hidden disabled={regexBusy} onChange={handlePresetUpload} />
        </label>
      </div>
      {data.presets.length > 0 && (
        <div className="row">
          <select
            className="input"
            value={data.config.activePresetId ?? ''}
            disabled={regexBusy}
            onChange={(e) =>
              callTool('story_app_update_config', {
                activePresetId: e.target.value || null,
              })
            }
          >
            <option value="">（不使用预设，仅角色卡默认拼装）</option>
            {data.presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}（{p.prompts.length} 条 / 正则 {p.regexCount}）
              </option>
            ))}
          </select>
          {activePreset && (
            <button
              className="btn btn-danger"
              disabled={regexBusy}
              onClick={() => callTool('story_app_delete_asset', { kind: 'preset', id: activePreset.id })}
            >
              删
            </button>
          )}
        </div>
      )}

      {pendingRegexImport?.scope === 'preset' && !pendingRegexImport.targetId && !activePreset && (
        <div className="regex-import-choice">
          <div>已识别 <strong>{pendingRegexImport.fileName}</strong> 中的 {pendingRegexImport.count} 条正则。请先导入或激活一个预设，再选择导入方式。</div>
          <div className="regex-manager-actions">
            <button type="button" className="btn btn-xs" onClick={() => setPendingRegexImport(null)}>取消</button>
          </div>
        </div>
      )}

      {renderRegexManager('全局正则脚本', { scope: 'global' }, data.globalRegexRevision, data.globalRegexScripts)}

      {data.globalHelperScripts && (
        <GlobalHelperManager
          scripts={data.globalHelperScripts}
          busy={regexBusy || !!data.panelPreview}
          onImport={importGlobalHelpers}
          onToggle={scripts.toggleGlobalHelper}
          onSetWriterAdapter={scripts.setWriterAdapter}
          onDelete={({ id, index }) => void runScriptMutation(async () => {
            if (await callTool('story_app_delete_global_helper', { id, index })) setStatusMsg('已移除全局助手。');
          })}
        />
      )}

      {activePreset && (
        <>
          <div className="muted">采样参数由 AGY 宿主托管。点击提示词名称可编辑正文，点击插槽可预览。</div>

          {renderRegexManager(
            `预设正则脚本（${activePreset.name}）`,
            { scope: 'preset', targetId: activePreset.id },
            activePreset.regexRevision,
            activePreset.regexScripts,
          )}

          {activePreset.helperScripts && activePreset.helperScripts.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div
                className="section-header"
                onClick={() => setShowPresetHelperList((v) => !v)}
              >
                <span>
                  {showPresetHelperList ? '▾' : '▸'} 预设助手脚本（Helper Scripts）
                </span>
                <span className="muted">
                  {activePreset.helperScripts.filter((s) => s.enabled).length}/{activePreset.helperScripts.length}
                </span>
              </div>
              {showPresetHelperList && (
                <div className="st-prompt-list">
                  {activePreset.helperScripts.map((s) => (
                    <div
                      key={s.index}
                      className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                    >
                      <div className="st-prompt-left">
                        <span className="st-star">⚙</span>
                        <span className="st-prompt-name" title={s.name}>
                          {s.name}
                        </span>
                        <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                      </div>
                      <div className="st-prompt-right">
                        <label className="st-switch">
                          <input
                            type="checkbox"
                            checked={s.enabled}
                            onChange={(e) =>
                              callTool('story_app_toggle_preset_helper', {
                                presetId: activePreset.id,
                                index: s.index,
                                enabled: e.target.checked,
                              })
                            }
                          />
                          <span className="st-slider" />
                        </label>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <input
            className="input"
            placeholder="搜索预设条目名称或 ID..."
            value={presetSearch}
            onChange={(e) => setPresetSearch(e.target.value)}
          />
          {groupedPresetSections.map((sec) => {
            const collapsed = Boolean(collapsedSections[sec.id]);
            const enabledInSec = sec.items.filter((i) => i.enabled).length;
            return (
              <div key={sec.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div
                  className="section-header"
                  onClick={() =>
                    setCollapsedSections((prev) => ({ ...prev, [sec.id]: !prev[sec.id] }))
                  }
                >
                  <span>
                    {collapsed ? '▸' : '▾'} {sec.title}
                  </span>
                  <span className="muted">
                    {enabledInSec}/{sec.items.length}
                  </span>
                </div>
                {!collapsed && (
                  <div className="st-prompt-list">
                    {sec.items.map((item) => {
                      const estTokens =
                        item.charLength > 0 ? Math.max(1, Math.round(item.charLength / 2.5)) : 0;
                      const opened = item.marker ? previewSlot : editingPrompt;
                      const isOpen = opened?.presetId === activePreset.id && opened.identifier === item.identifier;
                      return (
                        <div key={item.identifier}>
                          <div className={`st-prompt-row ${item.enabled ? '' : 'disabled'}`}>
                            <div
                              className="st-prompt-left"
                              style={{ cursor: 'pointer' }}
                              onClick={async () => {
                                const request = ++promptRequest.current;
                                const next = { presetId: activePreset.id, identifier: item.identifier };
                                if (item.marker) {
                                  setPreviewSlot(isOpen ? null : next);
                                  return;
                                }
                                if (isOpen) {
                                  setEditingPrompt(null);
                                  return;
                                }
                                const app = appRef.current;
                                if (!app) return;
                                const res = await callAppTool(app, 'story_app_get_preset_prompt', {
                                  presetId: activePreset.id,
                                  identifier: item.identifier,
                                });
                                const sc = res?.structuredContent as
                                  | { item?: { content: string; role: 'system' | 'user' | 'assistant' } }
                                  | undefined;
                                if (request === promptRequest.current && sc?.item) {
                                  setEditingPrompt(next);
                                  setEditingPromptContent(sc.item.content);
                                  setEditingPromptRole(sc.item.role);
                                }
                              }}
                            >
                              <span className="st-star">{item.marker ? '▤' : '✳'}</span>
                              <span className="st-prompt-name" title={item.identifier}>
                                {item.name}
                              </span>
                              {item.marker ? <span className="badge">插槽</span> : null}
                              {item.role !== 'system' ? <span className="badge">{item.role}</span> : null}
                            </div>
                            <div className="st-prompt-right">
                              <label className="st-switch">
                                <input
                                  type="checkbox"
                                  checked={item.enabled}
                                  onChange={(e) =>
                                    callTool('story_app_toggle_preset_prompt', {
                                      presetId: activePreset.id,
                                      identifier: item.identifier,
                                      enabled: e.target.checked,
                                    })
                                  }
                                />
                                <span className="st-slider" />
                              </label>
                              <span className="st-token-num">{estTokens > 0 ? estTokens : '-'}</span>
                            </div>
                          </div>
                          {isOpen && item.marker && (
                            <SlotPreview item={item} data={data} appRef={appRef} close={() => setPreviewSlot(null)} />
                          )}
                          {isOpen && !item.marker && (
                            <div className="prompt-inline-editor">
                              <div className="row">
                                <span className="muted">角色（Role）</span>
                                <select
                                  className="input"
                                  style={{ width: 120 }}
                                  value={editingPromptRole}
                                  onChange={(e) =>
                                    setEditingPromptRole(
                                      e.target.value as 'system' | 'user' | 'assistant',
                                    )
                                  }
                                >
                                  <option value="system">system</option>
                                  <option value="user">user</option>
                                  <option value="assistant">assistant</option>
                                </select>
                              </div>
                              <textarea
                                className="textarea"
                                style={{ minHeight: 120 }}
                                value={editingPromptContent}
                                onChange={(e) => setEditingPromptContent(e.target.value)}
                              />
                              <div className="row" style={{ justifyContent: 'flex-end' }}>
                                <button
                                  className="btn btn-xs"
                                  onClick={() => setEditingPrompt(null)}
                                >
                                  取消
                                </button>
                                <button
                                  className="btn btn-xs btn-primary"
                                  onClick={async () => {
                                    const ok = await callTool('story_app_edit_preset_prompt', {
                                      presetId: activePreset.id,
                                      identifier: item.identifier,
                                      content: editingPromptContent,
                                      role: editingPromptRole,
                                    });
                                    if (ok) {
                                      setEditingPrompt(null);
                                      setStatusMsg(`已保存预设条目「${item.name}」`);
                                    }
                                  }}
                                >
                                  保存条目
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
