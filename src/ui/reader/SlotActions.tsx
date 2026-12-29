import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CHAT_SLOT_NAME_LIMIT } from '../../core/chat-slots';
import type { AppToolCall, ChatSlotSummary } from '../app-model';

interface SlotActionsProps {
  slot: ChatSlotSummary;
  disabled: boolean;
  callTool: AppToolCall;
  setStatusMsg: (text: string) => void;
}

function slotTarget(slot: ChatSlotSummary) {
  return {
    slotId: slot.slotId, expectedStoryKey: slot.storyKey,
    expectedRevision: slot.revision, expectedName: slot.customName ?? '',
  };
}

// 阅读页和设置页使用同一份存档快照。改名对话框打开期间若另一窗口改了名称，不能覆盖它。
export function SlotActions({ slot, disabled, callTool, setStatusMsg }: SlotActionsProps) {
  const [editing, setEditing] = useState<ChatSlotSummary | null>(null);
  const [copying, setCopying] = useState(false);
  async function duplicate() {
    setCopying(true);
    try {
      const result = await callTool('story_app_duplicate_chat_slot', slotTarget(slot));
      if (!result) return;
      const copy = result.chatSlots?.find(item => item.slotId === result.duplicatedSlotId);
      setStatusMsg(copy ? `已创建「${copy.label}」，当前存档未切换` : '已复制存档');
    } finally {
      setCopying(false);
    }
  }
  return (
    <>
      <button type="button" className="btn btn-xs" disabled={disabled || copying}
        onClick={() => setEditing(slot)}>重命名</button>
      <button type="button" className="btn btn-xs" disabled={disabled || copying}
        title="创建独立副本，继续留在当前存档" onClick={duplicate}>{copying ? '复制中…' : '复制存档'}</button>
      {editing && createPortal(
        <RenameSlot slot={editing} disabled={disabled} onClose={() => setEditing(null)}
          onSave={async name => {
            const ok = await callTool('story_app_rename_chat_slot', { ...slotTarget(editing), name }, { throwOnError: true });
            if (!ok) throw Error('未收到存档更新');
            setStatusMsg(name ? '已重命名存档' : '已恢复默认名称');
          }} />,
        document.querySelector('.app-shell') ?? document.body,
      )}
    </>
  );
}

function RenameSlot({ slot, disabled, onClose, onSave }: {
  slot: ChatSlotSummary; disabled: boolean; onClose: () => void; onSave: (name: string) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(slot.customName ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const name = draft.trim();
  const tooLong = Array.from(name).length > CHAT_SLOT_NAME_LIMIT;
  useLayoutEffect(() => {
    dialog.current?.showModal();
    dialog.current?.querySelector('input')?.select();
  }, []);
  return (
    <dialog ref={dialog} className="card-box helper-notice slot-dialog" aria-label="重命名存档" onClose={onClose}>
      <form onSubmit={async event => {
        event.preventDefault();
        if (saving || disabled || tooLong) return;
        setSaving(true);
        try {
          await onSave(name);
          onClose();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
          setSaving(false);
        }
      }}>
        <strong>重命名存档</strong>
        <span className="muted">{slot.label}</span>
        <input className="input" type="text" aria-label="存档名称" placeholder="留空恢复默认名称"
          value={draft} disabled={saving} onChange={event => { setDraft(event.target.value); setError(''); }} />
        <div className="row">
          <span className="muted" role="status">{tooLong ? `最多 ${CHAT_SLOT_NAME_LIMIT} 个字符` : error}</span>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={saving || disabled || tooLong}>保存名称</button>
        </div>
      </form>
    </dialog>
  );
}
