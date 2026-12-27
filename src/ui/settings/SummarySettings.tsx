import React from 'react';
import { resolveMemoryPluginConfig, splitTurnsByRecentFloors } from '../../core/memory-engine';
import type { MemoryPluginConfig } from '../../core/types';
import type { BootstrapData } from '../app-model';
import type { SettingsDrafts, SettingsActions } from './useSettingsDrafts';

interface SummarySettingsProps {
  memCfg: ReturnType<typeof resolveMemoryPluginConfig>;
  turns: BootstrapData['storyTurns'];
  drafts: SettingsDrafts['memory'];
  actions: Pick<SettingsActions, 'callTool' | 'setStatusMsg'>;
}

export function SummarySettings({ memCfg, turns, drafts, actions }: SummarySettingsProps) {
  const { callTool, setStatusMsg } = actions;
  const {
    memoryPromptDraft, setMemoryPromptDraft, recentFloorsDraft, setRecentFloorsDraft,
    summaryLengthDraft, setSummaryLengthDraft, editingSummaryTurnId, setEditingSummaryTurnId,
    editingSummaryDraft, setEditingSummaryDraft,
  } = drafts;
  const split = splitTurnsByRecentFloors(turns, memCfg.recentFullFloors);
  const summarizedIds = new Set(split.summarizedTurns.map((t) => t.turnId));
  const summarizedWithText = turns.filter((t) => Boolean(t.memorySummary?.trim())).length;

  const patchMemory = (patch: Partial<MemoryPluginConfig>, msg?: string) =>
    callTool('story_app_update_config', { memoryPlugin: patch }).then(() => {
      if (msg) setStatusMsg(msg);
    });

  return (
    <>
      <div className="card-box">
        <div className="row" style={{ alignItems: 'center' }}>
          <div>
            <strong>🧠 滑动窗口与逐楼小总结（第一层记忆）</strong>
            <div className="muted" style={{ marginTop: 2 }}>
              发送上下文时仅最新 {memCfg.recentFullFloors} 楼喂完整正文，更早楼层每轮一行小总结。写手每轮在正文末尾附带小总结；结构化数据库是独立的第二层，不替代这一层。
            </div>
          </div>
          <label className="st-switch" title="滑动窗口记忆开关">
            <input
              type="checkbox"
              checked={memCfg.enabled}
              onChange={(e) => {
                const enabled = e.currentTarget.checked;
                void patchMemory(
                  { enabled },
                  enabled ? '滑动窗口记忆已开启' : '滑动窗口记忆已关闭（恢复全量历史）',
                );
              }}
            />
            <span className="st-slider" />
          </label>
        </div>

        <div className="mem-stats-bar">
          <span>
            当前存档：<strong>{split.totalFloors}</strong> 楼（{turns.length} 轮）
          </span>
          <span>
            全量正文窗口：<strong>{memCfg.enabled ? split.fullFloorCount : split.totalFloors}</strong> 楼
          </span>
          <span>
            摘要压缩：<strong>{memCfg.enabled ? split.summarizedFloorCount : 0}</strong> 楼
          </span>
          <span>
            已有小总结：<strong>{summarizedWithText}/{turns.length}</strong> 轮
          </span>
        </div>
      </div>

      <div className="card-box">
        <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
          <div>
            <strong>完整正文保留楼层数</strong>
            <div className="muted">
              玩家输入与 AI 正文各算 1 楼（例如 10 楼 = 最近 5 轮完整对话）
            </div>
          </div>
          <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
            <input
              type="number"
              min={1}
              max={200}
              className="input"
              style={{ width: 72, textAlign: 'center', padding: '4px 6px' }}
              value={recentFloorsDraft}
              onChange={(e) => setRecentFloorsDraft(e.target.value)}
              onBlur={() => {
                const v = parseInt(recentFloorsDraft, 10);
                if (Number.isFinite(v)) {
                  const clamped = Math.max(1, Math.min(200, v));
                  setRecentFloorsDraft(String(clamped));
                  if (clamped !== memCfg.recentFullFloors) {
                    patchMemory({ recentFullFloors: clamped }, `完整正文窗口已设为最新 ${clamped} 楼`);
                  }
                } else {
                  setRecentFloorsDraft(String(memCfg.recentFullFloors));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
            <span className="muted">楼</span>
          </div>
        </div>
        <div className="row-actions" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
          {[6, 7, 8, 10, 12, 16, 20].map((n) => (
            <button
              key={n}
              className={`btn btn-xs ${memCfg.recentFullFloors === n ? 'btn-primary' : ''}`}
              onClick={() => patchMemory({ recentFullFloors: n }, `完整正文窗口已设为最新 ${n} 楼`)}
            >
              {n} 楼
            </button>
          ))}
        </div>

        <div className="row" style={{ alignItems: 'center', marginBottom: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
          <div>
            <strong>小总结目标字数</strong>
            <div className="muted">提示词中建议模型每轮总结的字数（默认 200 字）</div>
          </div>
          <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
            {[120, 200, 300].map((len) => (
              <button
                key={len}
                className={`btn btn-xs ${memCfg.summaryLengthHint === len ? 'btn-primary' : ''}`}
                onClick={() => patchMemory({ summaryLengthHint: len })}
              >
                {len}字
              </button>
            ))}
            <input
              type="number"
              min={50}
              max={800}
              step={20}
              className="input"
              style={{ width: 68, textAlign: 'center', padding: '4px 6px' }}
              value={summaryLengthDraft}
              onChange={(e) => setSummaryLengthDraft(e.target.value)}
              onBlur={() => {
                const v = parseInt(summaryLengthDraft, 10);
                if (Number.isFinite(v)) {
                  const clamped = Math.max(50, Math.min(800, v));
                  setSummaryLengthDraft(String(clamped));
                  if (clamped !== memCfg.summaryLengthHint) {
                    patchMemory({ summaryLengthHint: clamped });
                  }
                } else {
                  setSummaryLengthDraft(String(memCfg.summaryLengthHint));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </div>
        </div>

        <div className="row" style={{ alignItems: 'center', paddingTop: 8, borderTop: '1px solid var(--border)' }}>
          <div>
            <strong>正文阅读器内显示方式</strong>
            <div className="muted">控制每楼末尾 <code>&lt;memory_summary&gt;</code> 在正文区的展示</div>
          </div>
          <div className="row-actions" style={{ gap: 6 }}>
            <button
              className={`btn btn-xs ${memCfg.summaryDisplayMode !== 'hide' ? 'btn-primary' : ''}`}
              onClick={() => patchMemory({ summaryDisplayMode: 'fold' })}
            >
              折叠小条
            </button>
            <button
              className={`btn btn-xs ${memCfg.summaryDisplayMode === 'hide' ? 'btn-primary' : ''}`}
              onClick={() => patchMemory({ summaryDisplayMode: 'hide' })}
            >
              正文内隐藏
            </button>
          </div>
        </div>

        <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
          <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
            <strong>自定义摘要提示词（可选）</strong>
            <button
              className="btn btn-xs btn-primary"
              onClick={() =>
                patchMemory({ customPrompt: memoryPromptDraft }, '记忆摘要提示词已保存')
              }
            >
              保存提示词
            </button>
          </div>
          <div className="muted" style={{ marginBottom: 6 }}>
            留空将使用内置标准中文约束（支持 <code>{'{{length}}'}</code> 占位符引用目标字数）。
          </div>
          <textarea
            className="textarea"
            style={{ minHeight: 68 }}
            placeholder="留空则使用内置标准约束：要求模型在每轮末尾输出约 {{length}} 字的 <memory_summary>...</memory_summary> 客观剧情小总结。"
            value={memoryPromptDraft}
            onChange={(e) => setMemoryPromptDraft(e.target.value)}
          />
        </div>
      </div>

      <div className="card-box">
        <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
          <strong>📜 逐楼记忆时间线（{turns.length} 轮）</strong>
          <span className="muted">可手动修改或为历史旧楼补写小总结</span>
        </div>
        {turns.length === 0 ? (
          <div className="muted">当前存档还没有楼层记录，开始演绎后每轮摘要会自动汇总在这里。</div>
        ) : (
          <div className="mem-timeline">
            {turns.map((t) => {
              const isCompressed = memCfg.enabled && summarizedIds.has(t.turnId);
              const isEditingMem = editingSummaryTurnId === t.turnId;
              return (
                <div key={t.turnId} className="mem-turn-item">
                  <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <strong>#{t.index}</strong>
                      <span className={`mem-badge ${isCompressed ? 'compressed' : 'full'}`}>
                        {isCompressed ? '已摘要压缩' : '全量正文窗口'}
                      </span>
                      {!t.memorySummary?.trim() && (
                        <span className="mem-badge missing">待补写（自动摘录降级）</span>
                      )}
                    </div>
                    <div className="row-actions" style={{ gap: 4 }}>
                      {isEditingMem ? (
                        <>
                          <button
                            className="btn btn-xs btn-primary"
                            onClick={async () => {
                              const ok = await callTool('story_app_edit_turn_summary', {
                                turnId: t.turnId,
                                memorySummary: editingSummaryDraft,
                              });
                              if (ok) {
                                setEditingSummaryTurnId(null);
                                setStatusMsg(`已保存第 #${t.index} 楼记忆摘要`);
                              }
                            }}
                          >
                            保存
                          </button>
                          <button
                            className="btn btn-xs"
                            onClick={() => setEditingSummaryTurnId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          className="btn btn-xs"
                          onClick={() => {
                            setEditingSummaryTurnId(t.turnId);
                            setEditingSummaryDraft(t.memorySummary ?? '');
                          }}
                        >
                          {t.memorySummary?.trim() ? '编辑' : '补写'}
                        </button>
                      )}
                    </div>
                  </div>
                  {isEditingMem ? (
                    <textarea
                      className="textarea"
                      style={{ minHeight: 72 }}
                      placeholder="输入本楼约 200 字客观剧情小总结..."
                      value={editingSummaryDraft}
                      onChange={(e) => setEditingSummaryDraft(e.target.value)}
                    />
                  ) : (
                    <div className="mem-turn-text">
                      {t.memorySummary?.trim() || (
                        <span className="muted">
                          暂无独立摘要；超出全量窗口时将自动截取本楼精简要点喂给模型。
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
