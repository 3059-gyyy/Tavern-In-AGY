import React, { type Ref } from 'react';
import type { TabKey } from '../app-model';
import { OpeningFloor, type OpeningProps } from './OpeningFloor';
import { TurnList, type TurnListProps } from './TurnList';
import type { FloorView } from './floor-view';

interface ReaderStreamProps {
  visible: boolean;
  view: FloorView;
  opening: Omit<OpeningProps, 'visible' | 'showOpeningChrome'> & { hasOpening: boolean };
  history: {
    hiddenFloors: number;
    visibleFloorLimit: number;
    loadingEarlier: boolean;
    loadEarlierFloors: () => void;
  };
  turns: TurnListProps;
  pendingSend: string | null;
  hasSubmission: boolean;
  restorePendingInput: () => void;
  chatEndRef: Ref<HTMLDivElement>;
  setTab: (tab: TabKey) => void;
}

// 只挂载当前可见的楼层列表。切出正文时 OpeningFloor 仍需保留脚本挂载点，
// 放在独立的稳定位置，不能随翻页、等待提示或编辑器一起卸载。
export function ReaderStream({
  visible, view, opening, history, turns, pendingSend, hasSubmission, restorePendingInput, chatEndRef, setTab,
}: ReaderStreamProps) {
  const { data, activeCard } = view;
  const keepMessages = visible || Boolean(view.extensionRows);
  const { hiddenFloors, visibleFloorLimit, loadingEarlier, loadEarlierFloors } = history;
  return (
    <div className="st-chat-park-anchor">
    <div id={view.extensionRows ? "chat" : undefined} className="chat-stream" style={visible ? undefined : { display: 'none' }}>
      {visible && !activeCard && (
        <div className="story-paper">
          <div className="story-prose">
            <p>欢迎来到暖墨书房。请先前往顶部「角色」与「预设」页导入角色卡与社区预设，即可在此直接落笔开演。</p>
          </div>
          <div className="row" style={{ justifyContent: 'flex-start' }}>
            <button className="btn btn-primary" onClick={() => setTab('cards')}>
              去导入角色卡
            </button>
            <button className="btn" onClick={() => setTab('presets')}>
              去导入社区预设
            </button>
          </div>
        </div>
      )}

      {visible && hiddenFloors > 0 && (
        <button
          className="load-more-floors-btn"
          disabled={loadingEarlier}
          onClick={loadEarlierFloors}
        >
          ↑ 点击加载更早的 {Math.min(visibleFloorLimit, hiddenFloors)} 楼（还有 {hiddenFloors} 楼未显示）
        </button>
      )}

      <OpeningFloor
        view={view}
        {...opening}
        visible={visible}
        showOpeningChrome={keepMessages && hiddenFloors === 0 && opening.hasOpening}
      />
      {keepMessages && <TurnList view={view} turns={turns} />}
      {visible && (
        <>
          {pendingSend && (
            <>
              <div className="user-bubble">
                <span className="muted">{data.config.userName || 'User'}：</span>
                {pendingSend}
              </div>
              <div className="story-paper">
                <div className="muted">🕯️ {activeCard?.name ?? '角色'} 正在落笔构思中……（若主界面已回复完，可点右上角「刷新」）</div>
                <button className="btn btn-xs" type="button" onClick={() => void restorePendingInput()}>
                  {hasSubmission ? '取消等待并恢复输入' : '结束侧栏等待'}
                </button>
              </div>
            </>
          )}
          <div ref={chatEndRef} />
        </>
      )}
    </div>
    </div>
  );
}
