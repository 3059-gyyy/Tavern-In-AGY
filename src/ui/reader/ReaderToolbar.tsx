import React, { type ChangeEventHandler } from 'react';
import { callAppTool } from '../app-rpc';
import type { AppClient, AppToolCall, BootstrapData, StoryTurnItem } from '../app-model';
import { ReaderIcon, ReaderMenu } from '../ReaderMenu';
import { stageUploadTextWithApp } from '../upload';
import { SlotActions } from './SlotActions';
import { DeleteSlotButton } from './DeleteHistoryButton';
import { ContextEstimate } from './ContextEstimate';
import { TurnVisibilityRange, type ChangeVisibility } from './TurnVisibility';
import type { ReaderControls } from './reader-controls';

export interface ToolbarProps {
  data: Pick<BootstrapData, 'config' | 'chatSlots' | 'activeChatSlot' | 'storyTurns' | 'storyRevision' | 'panelPreview' | 'hiddenTurnCount'>;
  changeVisibility: ChangeVisibility;
  appRef: React.RefObject<AppClient | null>;
  hasCard: boolean;
  statusMsg: string;
  setStatusMsg: (message: string) => void;
  callTool: AppToolCall;
  handleImportChatHistory: ChangeEventHandler<HTMLInputElement>;
  prepareReplay: (turn: StoryTurnItem | undefined) => void;
  handleSelectDirectorSubagent: (value: string) => void;
  switchingWriter: boolean;
  extensionMenu?: boolean;
}

export function ReaderToolbar({
  data, appRef, hasCard, changeVisibility, statusMsg, setStatusMsg, callTool, handleImportChatHistory, prepareReplay,
  handleSelectDirectorSubagent, switchingWriter, extensionMenu, visible = true, companionMode, controls, onRestore,
}: ToolbarProps & { visible?: boolean; companionMode: boolean; controls: ReaderControls; onRestore: () => void }) {
  const { canMessage, rollingBack } = controls;
  const activeSlot = data.chatSlots?.find(slot => slot.slotId === (data.activeChatSlot || 'default'));
  const activeSlotLabel = activeSlot?.label || '存档';
  const [exporting, setExporting] = React.useState(false);
  const [pairing, setPairing] = React.useState(false);
  const pairHistory: ChangeEventHandler<HTMLInputElement> = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    const app = appRef.current;
    if (!file || !app || !activeSlot || !data.storyRevision || pairing) return;
    setPairing(true);
    try {
      const staged = await stageUploadTextWithApp(app, await file.text(), '配对摘要', setStatusMsg);
      if (!staged) return;
      const result = await callAppTool(app, 'story_app_pair_history', {
        storyKey: activeSlot.storyKey, revision: data.storyRevision, ...staged,
      });
      const count = (result.structuredContent as { matched?: number } | undefined)?.matched;
      if (result.isError || !count) throw Error(result.content?.find(x => x.type === 'text')?.text || '未匹配到摘要');
      setStatusMsg('已匹配 ' + count + ' 组摘要，新写手仅使用窗口外符合条件的组');
    } catch (error) {
      setStatusMsg('配对失败，' + (error instanceof Error ? error.message : String(error)));
    } finally {
      setPairing(false);
    }
  };
  async function exportChat() {
    const app = appRef.current;
    if (!app || !activeSlot || exporting) return;
    setExporting(true);
    try {
      const action = companionMode ? 'story_app_export_chat_history' : 'story_app_save_chat_history';
      const result = await callAppTool(app, action, { storyKey: activeSlot.storyKey });
      const file = result.structuredContent as { savedPath?: string; jsonl?: string; filename?: string } | undefined;
      if (result.isError || !file) {
        const error = result.content?.find(item => item.type === 'text');
        throw new Error(error?.text || '未收到导出文件');
      }
      if (file.savedPath) {
        setStatusMsg(`聊天记录已保存到 ${file.savedPath}`);
      } else if (file.jsonl && file.filename) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([file.jsonl], { type: 'application/x-ndjson' }));
        link.download = file.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
        setStatusMsg(`已请求下载 ${file.filename}`);
      } else {
        throw new Error('未收到导出文件');
      }
    } catch (error) {
      setStatusMsg(`导出聊天记录失败，${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setExporting(false);
    }
  }

  const writerLabel = data.config.directorSubagentType === 'self'
    ? 'self'
    : !data.config.writerModel || data.config.writerModel === 'inherit' ? '跟随主窗' : data.config.writerModel;
  const writerReuse = data.config.writerLeaseMaxTurns !== 1;
  const enableRegexBeautify = data.config.enableRegexBeautify !== false;
  const writerDisabled = controls.waiting || switchingWriter;
  return (
    <div className="composer-toolbar">
      <div className="composer-toolbar-group">
        {companionMode && controls.showRestore && (
          <button className="btn composer-tool-btn" onClick={onRestore}>← 恢复原回复</button>
        )}
        {hasCard && (
          <ReaderMenu kind="save" inline={companionMode} title={`存档 · ${activeSlotLabel}`} label={activeSlotLabel}>
            {!!data.chatSlots?.length && (
              <label className="reader-field">
                {!companionMode && <span>当前存档</span>}
                <select
                  className="input composer-tool-select"
                  aria-label="当前存档"
                  style={companionMode ? { minWidth: 96 } : undefined}
                  value={data.activeChatSlot || 'default'}
                  disabled={controls.blockSlots}
                  onChange={(e) =>
                    callTool('story_app_switch_chat_slot', { slotId: e.target.value }).then(ok => {
                      if (ok) setStatusMsg('已切换至选定存档');
                    })
                  }
                  title="切换该角色卡的历史聊天存档（旧记录全部保留）"
                >
                  {(data.chatSlots ?? []).map((slot) => (
                    <option key={slot.slotId} value={slot.slotId}>
                      {slot.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {activeSlot && <SlotActions key={activeSlot.storyKey}
              slot={activeSlot} disabled={controls.blockVisibility} callTool={callTool} setStatusMsg={setStatusMsg} />}
            <button
              className="btn composer-tool-btn"
              disabled={controls.blockSlots}
              onClick={async () => {
                const ok = await callTool('story_app_new_chat_slot', {});
                if (ok) setStatusMsg('已开启新存档（旧记录完好保留，随时可在下拉栏切回）');
              }}
              title="保留旧聊天记录，新建一个干净存档并重置初始状态"
            >
              {companionMode ? '+ 新存档' : '新建存档'}
            </button>
            <label
              className={`btn composer-tool-btn${controls.blockSlots ? ' is-disabled' : ''}`}
              title="导入 SillyTavern 导出的 .jsonl 聊天记录（当前存档非空时自动创建新存档，绝不覆盖旧记录）"
            >
              {companionMode ? '导入ST记录' : '导入 ST 记录'}
              <input
                type="file"
                accept={companionMode ? undefined : '.jsonl,.ndjson,.txt,application/x-ndjson,text/plain'}
                disabled={controls.blockSlots}
                style={{ display: 'none' }}
                onChange={handleImportChatHistory}
              />
            </label>
            {data.config.memoryPlugin?.enabled && data.config.memoryPlugin.pairedHistory && activeSlot &&
              data.storyRevision && !!data.storyTurns.length && (
                <label className="btn composer-tool-btn" title="从 ST 导出文件匹配已有摘要，成功后更新配对，不导入或修改聊天">
                  {pairing ? '配对中…' : '配对摘要'}
                  <input type="file" accept={companionMode ? undefined : '.jsonl,.ndjson,.txt'}
                    disabled={controls.blockSlots || pairing} hidden onChange={pairHistory} />
                </label>
              )}
            <button className="btn composer-tool-btn" disabled={controls.blockSlots || exporting || !activeSlot}
              title="导出当前存档的完整 SillyTavern 聊天记录（.jsonl）" onClick={exportChat}>
              {exporting ? '导出中…' : '导出 ST 记录'}
            </button>
            {activeSlot && <DeleteSlotButton slot={activeSlot} disabled={controls.blockSlots}
              callTool={callTool} setStatusMsg={setStatusMsg} />}
            <TurnVisibilityRange key={JSON.stringify([data.config.activeCardId, data.activeChatSlot, data.storyRevision])}
              count={data.hiddenTurnCount ?? 0} change={changeVisibility}
              disabled={controls.blockVisibility || !data.storyRevision || !data.storyTurns.length} />
          </ReaderMenu>
        )}
        <button
          className="btn composer-tool-btn composer-replay"
          disabled={controls.blockSend || (data.storyTurns?.length ?? 0) === 0}
          onClick={() => prepareReplay(data.storyTurns.at(-1))}
          title={canMessage ? '撤回最新一楼并将原指令填回输入框，按 Enter 重发' : '在已绑定对话的可写酒馆中重发'}
        >
          {companionMode ? '↻ ' : <ReaderIcon name="replay" />}
          {rollingBack ? '撤回中...' : '重Roll本楼'}
        </button>
        {extensionMenu !== undefined && (
          <button type="button" id="extensionsMenuButton" className="reader-menu-trigger composer-extensions"
            title="扩展菜单" aria-label="扩展菜单" popoverTarget="reader-extensions" hidden={!extensionMenu}>
            <ReaderIcon name="extensions" />
            <span>扩展<span className="extension-menu-suffix">菜单</span></span>
            <ReaderIcon name="down" />
          </button>
        )}
      </div>

      <div className="composer-toolbar-group">
        <ReaderMenu kind="writer" inline={companionMode} title={`写手 · ${writerLabel}`}
          label={<>写手<span className="writer-model"> · {writerLabel}</span></>}>
          <label className="reader-field">
            {!companionMode && <span>写手类型</span>}
            <select
              className="input composer-tool-select"
              aria-label="写作子智能体类型"
              value={data.config.directorSubagentType ?? 'story-writer'}
              disabled={writerDisabled}
              onChange={(e) => {
                void handleSelectDirectorSubagent(e.target.value);
              }}
              title="切换写作子智能体（同步联动后台分析子体）：纯净默认版 / 加强破甲版 / 内置 self"
            >
              <option value="story-writer">纯净子体</option>
              <option value="story-writer-enhanced">加强破甲</option>
              <option value="self">内置 self</option>
            </select>
          </label>
          <label className="reader-field">
            {!companionMode && <span>写手模型</span>}
            <select
              className="input composer-tool-select"
              aria-label="写手模型档位"
              value={data.config.writerModel ?? 'inherit'}
              disabled={writerDisabled || data.config.directorSubagentType === 'self'}
              onChange={(e) => {
                void callTool('story_app_update_config', { writerModel: e.target.value });
              }}
              title="写手子智能体的模型档位：inherit 跟随主窗口模型（默认）；内置 self 始终跟随主窗口，不受此项影响"
            >
              {['inherit', 'pro', 'flash', 'flash_lite'].map(model => (
                <option key={model} value={model}>
                  {companionMode && '写手 · '}{model === 'inherit' ? '跟随主窗' : model}
                </option>
              ))}
            </select>
          </label>
          <div className="reader-field">
            {!companionMode && <span>跨轮复用</span>}
            <button
              className="btn composer-tool-btn"
              aria-label="跨轮复用"
              aria-pressed={writerReuse}
              disabled={writerDisabled}
              onClick={() => {
                const currentMax = data.config.writerLeaseMaxTurns ?? 8;
                const nextMax = currentMax === 1 ? 8 : 1;
                void callTool('story_app_update_config', { writerLeaseMaxTurns: nextMax });
              }}
              title={
                !writerReuse
                  ? '当前已关闭写手复用（每轮新建干净写手）。点击开启跨轮复用（默认 8 轮，可在 设置 → 运行与存档 调整上限）'
                  : `当前已开启写手跨轮复用（上限 ${(data.config.writerLeaseMaxTurns ?? 8) === 0 ? '不限' : `${data.config.writerLeaseMaxTurns ?? 8} 轮`}）。点击关闭并切回每轮新建`
              }
            >
              {companionMode ? (writerReuse ? '复用：开' : '复用：关') : (writerReuse ? '开启' : '关闭')}
            </button>
          </div>
          <div className="reader-field">
            {!companionMode && <span>正则美化</span>}
            <button
              className="btn composer-tool-btn"
              aria-label="正则美化"
              aria-pressed={enableRegexBeautify}
              onClick={() =>
                callTool('story_app_update_config', {
                  enableRegexBeautify: !enableRegexBeautify,
                })
              }
              title="切换全局、预设和角色卡的正则美化（已持久化）"
            >
              {companionMode ? (enableRegexBeautify ? '正则：开' : '正则：关') : (enableRegexBeautify ? '开启' : '关闭')}
            </button>
          </div>
        </ReaderMenu>
      </div>
      {!companionMode && (
        <div className="composer-status">
          <span className="composer-message" title={statusMsg}>{statusMsg}</span>
          {visible && hasCard && <ContextEstimate appRef={appRef} data={data} />}
        </div>
      )}
    </div>
  );
}
