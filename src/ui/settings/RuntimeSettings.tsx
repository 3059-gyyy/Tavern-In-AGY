import React from 'react';
import { isWriterModel } from '../../core/types';
import { WriterModelOptions } from '../WriterModelOptions';
import { SlotActions } from '../reader/SlotActions';
import { DeleteSlotButton } from '../reader/DeleteHistoryButton';
import type { BootstrapData } from '../app-model';
import type { SettingsActions } from './useSettingsDrafts';

interface RuntimeSettingsProps {
  data: Pick<BootstrapData, 'config' | 'chatSlots' | 'activeChatSlot'>;
  activeCard: Pick<BootstrapData['cards'][number], 'name'> | null;
  actions: Pick<SettingsActions, 'callTool' | 'setStatusMsg'>;
  pendingSend: boolean;
  blockSlotChanges?: boolean;
  updateFlowLocked: boolean;
  writerSwitchLocked: boolean;
  handleSelectDirectorSubagent: (value: string) => Promise<void>;
}

export function RuntimeSettings({
  data, activeCard, actions, pendingSend, blockSlotChanges, updateFlowLocked, writerSwitchLocked, handleSelectDirectorSubagent,
}: RuntimeSettingsProps) {
  const { callTool, setStatusMsg } = actions;
  const slotsLocked = pendingSend || updateFlowLocked;
  const modelLocked = slotsLocked || writerSwitchLocked || data.config.directorSubagentType === 'self';
  const nameInput = React.useRef<HTMLInputElement>(null);
  return (
    <>
      {activeCard && (data.chatSlots?.length ?? 0) > 0 && (
        <div className="card-box">
          <div className="row slot-row">
            <strong>多周目存档管理（{activeCard.name}）</strong>
            <button
              className="btn btn-xs btn-primary"
              disabled={slotsLocked}
              onClick={async () => {
                const ok = await callTool('story_app_new_chat_slot', {});
                if (ok) setStatusMsg('已开启新周目（旧周目记录完好保留）');
              }}
            >
              + 开启新周目
            </button>
          </div>
          {(data.chatSlots ?? []).map((slot) => {
            const isCurrent = (data.activeChatSlot || 'default') === slot.slotId;
            return (
              <div key={slot.storyKey} className="row slot-row">
                <span className={isCurrent ? '' : 'muted'}>
                  {isCurrent ? '● ' : ''}
                  {slot.label}
                </span>
                <div className="slot-row-actions">
                  {!isCurrent && (
                    <button
                      className="btn btn-xs"
                      disabled={slotsLocked}
                      onClick={() =>
                        callTool('story_app_switch_chat_slot', { slotId: slot.slotId })
                      }
                    >
                      切换
                    </button>
                  )}
                  <SlotActions slot={slot} disabled={slotsLocked || Boolean(blockSlotChanges)}
                    callTool={callTool} setStatusMsg={setStatusMsg} />
                  <DeleteSlotButton slot={slot} disabled={slotsLocked} callTool={callTool} setStatusMsg={setStatusMsg} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="card-box">
        <strong>运行架构（单窗口导演模式）</strong>
        <div className="row runtime-setting-row">
          <div>
            <div>单窗口导演模式（已启用 · 推荐默认 Agent + <code>/rp</code>）</div>
            <div className="muted">
              主窗口零注入、不刷屏左侧列表；写手子智能体跨轮复用，只在用满轮数、上下文超限或故事上下文变更（换卡、换人设、改楼层、回滚）时才销毁重建。后台分析子智能体仍然用完即毁。
            </div>
          </div>
          <span className="mem-badge full" style={{ flexShrink: 0 }}>
            {data.config.directorSubagentType === 'self'
              ? '内置 self'
              : data.config.directorSubagentType === 'story-writer-enhanced'
                ? '加强版子智能体'
                : 'story-writer'}
          </span>
        </div>
        <div className="row runtime-setting-row" style={{ marginTop: 8 }}>
          <div>
            <div>写作子智能体类型</div>
            <div className="muted">
              默认使用插件纯净子智能体 <code>story-writer</code>（无破甲词、无编程助手系统提示干扰）；可选切换为加强版子智能体（同步联动写作与后台分析子体）或内置 <code>self</code>。
            </div>
          </div>
          <select
            className="input runtime-setting-select"
            value={data.config.directorSubagentType ?? 'story-writer'}
            disabled={writerSwitchLocked}
            onChange={(e) => {
              void handleSelectDirectorSubagent(e.target.value);
            }}
          >
            <option value="story-writer">插件 story-writer（默认 · 纯净隔离）</option>
            <option value="story-writer-enhanced">插件 加强版子智能体（内置破甲词）</option>
            <option value="self">内置 self（可选备选）</option>
          </select>
        </div>
        <div className="row runtime-setting-row" style={{ marginTop: 8 }}>
          <div>
            <div>子智能体落盘方式</div>
            <div className="muted">
              默认使用「纯文本直出 + Stop 钩子自动落盘」：子智能体全程零工具调用，直接流式输出纯文本正文，由本地 Stop 钩子自动落盘至侧边栏再返回极简 1 行回执；也可随时切回经典 <code>story_commit_turn</code> 工具提交。跨轮复用的写手在两种方式下都同样有效。
            </div>
          </div>
          <select
            className="input runtime-setting-select"
            value={data.config.writerCommitMode ?? 'plain_text_stop_hook'}
            disabled={pendingSend}
            onChange={async (e) => {
              const nextMode =
                e.target.value === 'mcp_tool'
                  ? 'mcp_tool'
                  : 'plain_text_stop_hook';
              const ok = await callTool('story_app_update_config', {
                writerCommitMode: nextMode,
              });
              setStatusMsg(
                ok
                  ? nextMode === 'plain_text_stop_hook'
                    ? '已切换为「纯文本直出 + Stop 钩子自动落盘」（默认 · 零工具调用）'
                    : '已切换为「MCP 工具提交（story_commit_turn）」'
                  : '切换子智能体落盘方式失败',
              );
            }}
          >
            <option value="plain_text_stop_hook">纯文本直出 + Stop 钩子自动落盘（默认 · 零工具调用）</option>
            <option value="mcp_tool">MCP 工具提交（经典 · story_commit_turn）</option>
          </select>
        </div>
        <div className="row runtime-setting-row" style={{ marginTop: 8 }}>
          <div>
            <div>写手模型档位</div>
            <div className="muted">
              默认跟随主窗口。可指定模型和思考档，或用 <code>pro</code> 等档位让宿主分配。可用模型以当前客户端和账号为准。更换后下轮重建写手。内置 <code>self</code> 始终跟随主窗口。
            </div>
          </div>
          <select
            className="input runtime-setting-select"
            value={data.config.writerModel ?? 'inherit'}
            aria-label="写手模型档位"
            disabled={modelLocked}
            onChange={(e) => {
              void callTool('story_app_update_config', { writerModel: e.target.value });
            }}
          >
            <WriterModelOptions current={data.config.writerModel} />
          </select>
          <details key={data.config.writerModel} style={{ width: '100%' }}>
            <summary>指定其他模型</summary>
            <p className="muted">按宿主显示名填写，含思考档。保存只检查格式，请在首次派发后核对实际模型。</p>
            <input className="input" aria-label="指定写手模型名称" maxLength={80} ref={nameInput}
              disabled={modelLocked} placeholder="Gemini Neon (High)" style={{ width: '100%' }} />
            <button type="button" className="btn btn-xs" disabled={modelLocked} onClick={async () => {
              const writerModel = nameInput.current?.value.trim();
              if (!isWriterModel(writerModel)) {
                setStatusMsg('请按模型名称填写，可含英文、数字、空格、点、加减号、下划线和末尾档位括号。');
                return;
              }
              const saved = await callTool('story_app_update_config', { writerModel });
              setStatusMsg(saved ? '写手模型已设为 ' + writerModel : '未能保存写手模型');
            }}>应用模型</button>
          </details>
        </div>
        <div className="row runtime-setting-row" style={{ marginTop: 8 }}>
          <div>
            <div>写手复用上限（轮）</div>
            <div className="muted">
              同一个写手子智能体最多连续服务多少轮。达到上限后，下一轮会销毁旧写手、重新派发一个干净写手（上下文全量重拼）。
            </div>
          </div>
          <select
            className="input runtime-setting-select"
            value={String(data.config.writerLeaseMaxTurns ?? 8)}
            disabled={writerSwitchLocked}
            onChange={(e) => {
              void callTool('story_app_update_config', { writerLeaseMaxTurns: Number(e.target.value) });
            }}
          >
            <option value="1">关闭复用（每轮新建）</option>
            <option value="2">2 轮</option>
            <option value="4">4 轮</option>
            <option value="8">8 轮（默认）</option>
            <option value="16">16 轮</option>
            <option value="32">32 轮</option>
          </select>
        </div>
        <div className="row runtime-setting-row" style={{ marginTop: 8 }}>
          <div>
            <div>写手复用上限（上下文）</div>
            <div className="muted">
              写手子智能体的上下文占用上限（token）。达到上限后，下一轮同样销毁重建，避免上下文越滚越厚拖慢落笔。
            </div>
          </div>
          <select
            className="input runtime-setting-select"
            value={String(data.config.writerLeaseMaxContextTokens ?? 100000)}
            disabled={writerSwitchLocked}
            onChange={(e) => {
              void callTool('story_app_update_config', {
                writerLeaseMaxContextTokens: Number(e.target.value),
              });
            }}
          >
            <option value="50000">5 万 token</option>
            <option value="100000">10 万 token（默认）</option>
            <option value="200000">20 万 token</option>
            <option value="400000">40 万 token</option>
          </select>
        </div>
      </div>
    </>
  );
}
