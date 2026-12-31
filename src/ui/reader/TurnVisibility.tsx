import React, { useRef, useState } from 'react';
import type { AppToolCall, BootstrapData, HistoryPage, StoryTurnItem } from '../app-model';

type Selection = { range: string } | { turnId: string; index: number };
export type ChangeVisibility = (selection: Selection, hidden: boolean) => Promise<boolean>;

const hint = '隐藏整轮发言和回复，重建聊天历史时跳过。已有主窗对话、记忆和表格会保留。';

export function useTurnVisibility(
  data: BootstrapData | null, callTool: AppToolCall, setStatusMsg: (text: string) => void,
  blocked: () => boolean,
) {
  const writing = useRef(false);
  const [saving, setSaving] = useState(false);
  const change: ChangeVisibility = async (selection, hidden) => {
    if (writing.current || blocked()) return false;
    const cardId = data?.config.activeCardId;
    const revision = data?.storyRevision;
    if (!cardId || !revision) {
      setStatusMsg('请先刷新存档再操作');
      return false;
    }
    writing.current = true;
    setSaving(true);
    try {
      const result = await callTool('story_app_set_hidden_turns', {
        ...('range' in selection ? selection : { turnIds: [selection.turnId] }),
        hidden, expected: { cardId, chatSlot: data.activeChatSlot || 'default', revision },
      });
      if (!result) return false;
      const count = result.hiddenChangedCount;
      if (!count) {
        setStatusMsg('所选楼层无需更改');
        return false;
      }
      const label = 'index' in selection ? `第 #${selection.index} 楼` : ` ${count} 楼`;
      setStatusMsg(hidden ? `已隐藏${label}，重建历史时跳过` : `已恢复${label}，重建历史时将包含这些内容`);
      return true;
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };
  return { writing, saving, change };
}

// 回执只附带最近的正文。翻到旧页操作时，按后端实际修改的楼号同步，保留已展开的页。
export function updateEarlierVisibility(page: HistoryPage | null, indices: number[], hidden: boolean) {
  if (!page || !indices.length) return page;
  const changed = new Set(indices);
  return { ...page, turns: page.turns.map(t => changed.has(t.index) ? { ...t, hidden } : t) };
}

export function TurnVisibilityButton({ turn, disabled, change }: {
  turn: StoryTurnItem; disabled: boolean; change: ChangeVisibility;
}) {
  return (
    <button type="button" className="btn btn-xs" title={hint} disabled={disabled}
      onClick={() => void change({ turnId: turn.turnId, index: turn.index }, !turn.hidden)}>
      {turn.hidden ? '取消隐藏' : '隐藏该楼层'}
    </button>
  );
}

export function TurnVisibilityRange({ count, disabled, change }: {
  count: number; disabled: boolean; change: ChangeVisibility;
}) {
  const [range, setRange] = useState('');
  async function apply(hidden: boolean) {
    if (await change({ range: range.trim() }, hidden)) setRange('');
  }
  return (
    <div className="turn-visibility">
      <span>隐藏楼层{count > 0 && <span className="muted"> · 已隐藏 {count} 楼</span>}</span>
      <div className="turn-visibility-row">
        <input className="input" type="text" value={range} disabled={disabled} aria-label="隐藏楼层范围"
          maxLength={256} placeholder="如 1-10, 15" onChange={e => setRange(e.target.value)} />
        <button type="button" className="btn composer-tool-btn" disabled={disabled || !range.trim()}
          onClick={() => void apply(true)}>隐藏</button>
        <button type="button" className="btn composer-tool-btn" disabled={disabled || !range.trim()}
          onClick={() => void apply(false)}>恢复</button>
      </div>
      <span className="muted">{hint}</span>
    </div>
  );
}
