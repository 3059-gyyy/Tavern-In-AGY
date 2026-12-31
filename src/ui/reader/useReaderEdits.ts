import { useRef, useState } from 'react';

// 挂在 AppView 上。切换到其他标签可以卸载楼层和输入框，但不能丢失编辑草稿。
// 卡片、存档或可见楼层范围变化时，AppView 按原有条件关闭对应编辑器。
export function useReaderEdits() {
  const [editingNarrativeId, setEditingTurnId] = useState<string | null>(null);
  const [playerEdit, setPlayerEdit] = useState<{
    turnId: string; original: string; text: string; lastTurnId: string; confirm: boolean;
  } | null>(null);
  const editingTurnId = playerEdit?.turnId ?? editingNarrativeId;
  const playerEditor = useRef<HTMLDivElement>(null);
  const [editingDraft, setEditingDraft] = useState<string>('');
  const [editingOpening, setEditingOpening] = useState<boolean>(false);
  const [editingOpeningDraft, setEditingOpeningDraft] = useState<string>('');
  const [showSavedOpening, setShowSavedOpening] = useState(false);
  const [jumpingGreeting, setJumpingGreeting] = useState<boolean>(false);
  const [jumpGreetingInput, setJumpGreetingInput] = useState<string>('');
  return {
    playerEdit, setPlayerEdit, playerEditor,
    editingTurnId, editingNarrativeId, setEditingTurnId, editingDraft, setEditingDraft,
    editingOpening, setEditingOpening, editingOpeningDraft, setEditingOpeningDraft,
    showSavedOpening, setShowSavedOpening, jumpingGreeting, setJumpingGreeting,
    jumpGreetingInput, setJumpGreetingInput,
  };
}

export type ReaderEdits = ReturnType<typeof useReaderEdits>;
