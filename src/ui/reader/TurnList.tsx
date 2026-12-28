import React, { type ComponentProps } from 'react';
import type { FloorWindowSplit } from '../../core/memory-engine';
import { applyRegexScripts } from '../../core/regex-engine';
import type { RegexScript } from '../../core/types';
import type { StoryTurnItem } from '../app-model';
import { FloorRenderer } from '../FloorRenderer';
import { ReaderMenu } from '../ReaderMenu';
import { StoryFloor } from '../StoryFloor';
import { DeleteHistoryButton } from './DeleteHistoryButton';
import { EditIcon } from './EditIcon';
import type { FloorView } from './floor-view';
import type { ReaderControls } from './reader-controls';

export interface TurnListProps {
  latestReplyRef: React.Ref<HTMLDivElement>;
  entries: FloorWindowSplit<StoryTurnItem>['fullEntries'];
  recentCount: number;
  companionMode: boolean;
  controls: ReaderControls;
  hasDraft: boolean;
  userDisplayRegexScripts: RegexScript[];
  floorStatMap: ReadonlyMap<string, Record<string, unknown>>;
  storedChat: ReadonlyArray<{ is_user: boolean; tavernTurnIndex?: number }>;
  loadFloorSnapshot: ComponentProps<typeof StoryFloor>['loadSnapshot'];
  submitPlayerEdit: (turn: StoryTurnItem, later: number) => void;
  prepareReplay: (turn: StoryTurnItem) => void;
}

export function TurnList({ view, turns }: { view: FloorView; turns: TurnListProps }) {
  const { data, activeCard, renderer, callTool, setStatusMsg, onEdited, onFill } = view;
  const { editingNarrativeId, playerEdit, playerEditor, setPlayerEdit, setEditingTurnId, editingDraft, setEditingDraft } = view.edits;
  const {
    entries, recentCount, companionMode, controls, hasDraft, userDisplayRegexScripts,
    floorStatMap, storedChat, loadFloorSnapshot, submitPlayerEdit, prepareReplay,
  } = turns;
  const { canMessage, rollingBack } = controls;
  // 加载历史页只扩展列表。允许自动挂载脚本的窗口仍按原始最近楼层计算。
  const iframeLimit = Math.min(10, recentCount);
  return entries.map(({ turn: t, includeUserFull }, idx, arr) => {
    const isEditing = editingNarrativeId === t.turnId;
    const editingPlayer = playerEdit?.turnId === t.turnId;
    const later = arr.length - idx - 1;
    const depth = later;
    const assistantId = view.extensionRows?.get('assistant:' + t.turnId);
    const userId = view.extensionRows?.get('user:' + t.turnId);
    const userDisplayName = t.userName || data.config.legacyUserName || data.config.userName || 'User';
    const userBlock = userId != null ? view.blocks?.get(userId) : undefined;
    const replyBlock = assistantId != null ? view.blocks?.get(assistantId) : undefined;
    const userText = userBlock?.text ?? t.userMessage ?? '';
    const userRegexHit =
      includeUserFull &&
      renderer.enableRegex &&
      userText.length > 0 &&
      userDisplayRegexScripts.length > 0 &&
      applyRegexScripts(userText, userDisplayRegexScripts, {
        placement: 1,
        target: 'display',
        depth,
        macroCtx: {
          char: activeCard?.name ?? '角色',
          user: userDisplayName,
          vars: {},
          statData: floorStatMap.get(t.turnId) ?? data.statData ?? {},
        },
      }) !== userText;
    const removeFloor = (
      <DeleteHistoryButton key={data.storyRevision ?? data.storyTurns.at(-1)?.turnId}
        label={later ? '删除本楼及之后' : '删除本楼'}
        detail={later ? `将删除第 #${t.index} 楼及后续 ${later} 楼。` : `将删除第 #${t.index} 楼。`}
        disabled={controls.blockSlots || Boolean(data.pendingSwipe) || Boolean(editingNarrativeId)}
        onConfirm={async () => {
          const ok = await callTool('story_app_rollback_turn', {
            turnId: t.turnId, inclusive: false,
            expected: {
              cardId: data.config.activeCardId, chatSlot: data.activeChatSlot || 'default',
              lastTurnId: data.storyTurns.at(-1)?.turnId, userMessage: t.userMessage ?? '', revision: data.storyRevision,
            },
          });
          if (ok) setStatusMsg(`已删除第 #${t.index} 楼${later ? '及后续楼层' : ''}`);
        }}
      />
    );
    return (
      <React.Fragment key={t.turnId}>
        {includeUserFull && (editingPlayer && playerEdit ? (
          <div className="user-bubble" ref={playerEditor}>
            <div className="muted">{userDisplayName} · 第 #{t.index} 楼</div>
            <textarea
              className="textarea" aria-label="我的发言" autoFocus rows={5}
              value={playerEdit.text} disabled={rollingBack}
              onChange={e => setPlayerEdit({ ...playerEdit, text: e.target.value, confirm: false })}
              onKeyDown={e => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) setPlayerEdit(null);
              }}
            />
            {playerEdit.confirm && (
              <div role="alert">将撤回本楼和后续 {later} 楼，确认后立即重新生成。</div>
            )}
            <div className="row">
              <span className="muted">
                {hasDraft ? '请先保存或清空底部草稿。' : '重Roll 会撤回原回复，使用当前玩家身份发送。'}
              </span>
              <div className="floor-actions floor-actions-visible">
                <button className="btn btn-xs" disabled={rollingBack} onClick={() => setPlayerEdit(null)}>取消</button>
                <button className="btn btn-xs btn-primary"
                  disabled={controls.blockPlayerSubmit || !playerEdit.text.trim() || hasDraft}
                  onClick={() => void submitPlayerEdit(t, later)}>
                  {playerEdit.confirm ? '确认重Roll' : '修改并重Roll'}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className={(canMessage ? 'user-bubble editable-player-message' : 'user-bubble') + (userId != null ? ' mes' : '')}
            {...(userId != null && { mesid: String(userId), is_user: 'true', is_system: 'false', ch_name: userDisplayName })}>
            {canMessage && (
              <button className="pencil-btn" title="编辑我的发言" aria-label="编辑我的发言"
                disabled={controls.blockPlayerEdit}
                onClick={() => setPlayerEdit({
                  turnId: t.turnId, original: t.userMessage ?? '', text: t.userMessage ?? '',
                  lastTurnId: data.storyTurns.at(-1)?.turnId ?? t.turnId, confirm: false,
                })}>
                <EditIcon />
              </button>
            )}
            {t.userOnly && removeFloor}
            <span className="muted">{userDisplayName}：</span>
            {userRegexHit ? (
              <FloorRenderer
                {...renderer}
                key={userBlock?.revision}
                extensionMessage={userId != null}
                narrative={userText}
                placement={1}
                messageId={t.index}
                depth={depth}
                allowSandboxIframe={depth < iframeLimit}
                widgetsReady
                unknownTagMode="keep"
                charName={activeCard?.name ?? '角色'}
                userName={userDisplayName}
                statData={floorStatMap.get(t.turnId) ?? data.statData ?? {}}
                onSetInput={(txt) => onFill(txt, 'user')}
              />
            ) : (
              userId == null ? t.userMessage : <span className="mes_block"><span key={userBlock?.revision} className="mes_text">{userText}</span></span>
            )}
          </div>
        ))}
        {!t.userOnly && <div className={assistantId != null ? 'story-paper mes' : 'story-paper'}
          style={t.hidden ? { opacity: 0.48 } : undefined}
          ref={depth === 0 ? turns.latestReplyRef : undefined}
          {...(assistantId != null && { mesid: String(assistantId), is_user: 'false', is_system: 'false', ch_name: activeCard?.name })}>
          <div className="row">
            <span className="muted">
              #{t.index} · {activeCard?.name ?? '角色'}
              {t.statsSnapshot?.location ? ` · ${t.statsSnapshot.location}` : ''}
              {t.hidden ? ' · 已隐藏（不发给模型）' : ''}
            </span>
            <div className="floor-actions floor-actions-visible">
              {!isEditing ? (
                <button
                  className="pencil-btn"
                  title="编辑本层正文"
                  disabled={controls.blockHistory}
                  onClick={() => {
                    setEditingTurnId(t.turnId);
                    setEditingDraft(t.displayNarrative ?? t.narrative);
                  }}
                >
                  <EditIcon />
                </button>
              ) : (
                <>
                  <button
                    className="btn btn-xs btn-primary"
                    onClick={async () => {
                      const ok = await callTool('story_app_edit_turn', {
                        turnId: t.turnId,
                        narrative: editingDraft,
                      });
                      if (ok) {
                        setEditingTurnId(null);
                        setStatusMsg(`已保存第 #${t.index} 楼修改`);
                        // 助手按消息行编号接收编辑事件。一楼可能同时有玩家行和正文行。
                        const msgIdx = storedChat.findIndex(
                          (row) => !row.is_user && row.tavernTurnIndex === t.index,
                        );
                        const messageId = msgIdx >= 0 ? msgIdx : Math.max(0, storedChat.length - 1);
                        onEdited(messageId);
                      }
                    }}
                  >
                    保存
                  </button>
                  <button
                    className="btn btn-xs"
                    onClick={() => setEditingTurnId(null)}
                  >
                    取消
                  </button>
                </>
              )}
              <ReaderMenu kind="floor" inline={companionMode} title="楼层操作">
                <button
                  className="btn btn-xs"
                  disabled={controls.blockHistory}
                  onClick={async () => {
                    const ok = await callTool('story_app_set_hidden_turns', {
                      turnIds: [t.turnId],
                      hidden: !t.hidden,
                    });
                    if (ok) {
                      setStatusMsg(t.hidden ? `已取消隐藏第 #${t.index} 楼` : `已隐藏第 #${t.index} 楼（不发给模型）`);
                    }
                  }}
                >
                  {t.hidden ? '取消隐藏' : '隐藏该楼层'}
                </button>
                <button
                  className="btn btn-xs"
                  disabled={controls.blockHistory}
                  onClick={async () => {
                    const ok = await callTool('story_app_rollback_turn', {
                      turnId: t.turnId,
                      inclusive: true,
                    });
                    if (ok) setStatusMsg(`已保留至第 #${t.index} 楼（可点分支续写）`);
                  }}
                >
                  保留至此
                </button>
                <button
                  className="btn btn-xs btn-danger"
                  disabled={controls.blockSend}
                  title={canMessage ? '撤回本楼及后续楼层，把本楼原指令填回输入框' : '在已绑定对话的可写酒馆中重发'}
                  onClick={() => prepareReplay(t)}
                >
                  重Roll
                </button>
                {removeFloor}
              </ReaderMenu>
            </div>
          </div>
          {isEditing ? (
            <textarea
              className="textarea"
              style={{ minHeight: 110 }}
              value={editingDraft}
              onChange={(e) => setEditingDraft(e.target.value)}
            />
          ) : (
            <StoryFloor
              {...renderer}
              key={replyBlock?.revision}
              extensionMessage={assistantId != null}
              turnId={t.turnId}
              loadSnapshot={loadFloorSnapshot}
              narrative={replyBlock?.text ?? t.narrative}
              displayNarrative={replyBlock ? undefined : t.displayNarrative}
              messageId={t.index}
              depth={depth}
              proseBeautifierScripts={view.proseBeautifierScripts}
              allowSandboxIframe={depth < iframeLimit}
              unknownTagMode={view.unknownTagMode}
              memorySummary={t.memorySummary}
              memorySummaryDisplayMode={data.config.memoryPlugin?.summaryDisplayMode ?? 'fold'}
              charName={activeCard?.name ?? '角色'}
              userName={userDisplayName}
              statData={floorStatMap.get(t.turnId) ?? data.statData ?? {}}
              onSetInput={(txt) => onFill(txt, 'option')}
            />
          )}
        </div>}
      </React.Fragment>
    );
  });
}
