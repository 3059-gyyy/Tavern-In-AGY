import React, { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { TavernHelperScriptButton } from '../../core/types';
import type { MvuZodRuntimeHandle } from '../MvuZodRuntimeHost';
import type { CardFrontendPayload } from '../TavernFrontendHost';
import { ReaderToolbar, type ToolbarProps } from './ReaderToolbar';
import type { ReaderControls } from './reader-controls';

interface ReaderComposerProps {
  visible: boolean;
  controls: ReaderControls;
  readOnly: boolean;
  companionMode: boolean;
  mobileToolsOpen: boolean;
  setMobileToolsOpen: Dispatch<SetStateAction<boolean>>;
  draft: {
    composerRef: RefObject<HTMLTextAreaElement | null>;
    composerTextRef: RefObject<string>;
    composerText: string;
    setComposerText: (value: string) => void;
    sendTextToChat: (text: string) => void;
  };
  shortcuts: {
    helperScripts?: CardFrontendPayload['helperScripts'];
    buttonOverrides: ReadonlyMap<string, TavernHelperScriptButton[]>;
    runtimeReady: boolean;
    sendingRef: RefObject<boolean>;
    runtimeRef: RefObject<MvuZodRuntimeHandle | null>;
  };
  generationReceipt?: { status?: number; time: string; excerpt: string };
  toolbar: ToolbarProps;
  onRestore: () => void;
}

export function ReaderComposer({
  visible, controls, readOnly, companionMode, mobileToolsOpen, setMobileToolsOpen, draft, shortcuts,
  generationReceipt, toolbar, onRestore,
}: ReaderComposerProps) {
  const { canMessage, waiting } = controls;
  const { composerRef, composerTextRef, composerText, setComposerText, sendTextToChat } = draft;
  const {
    helperScripts, buttonOverrides,
    runtimeReady, sendingRef, runtimeRef,
  } = shortcuts;

  const sendBtnRef = useRef<HTMLButtonElement | null>(null);
  const sendTextToChatRef = useRef(sendTextToChat);
  sendTextToChatRef.current = sendTextToChat;
  const blockEnterRef = useRef(controls.blockEnter);
  blockEnterRef.current = controls.blockEnter;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  // When a card desk/overlay parks #send_form outside React's #root (e.g. #onb-desk on document.body),
  // React 18's root-level event delegation never sees bubbling input/keydown/click events from it.
  // Bind direct native listeners so typing, programmatic `dispatchEvent(new Event('input'))`, Enter,
  // and clicking #send_but continue to work seamlessly while parked.
  useEffect(() => {
    const ta = composerRef.current;
    const btn = sendBtnRef.current;
    if (!ta && !btn) return;
    const onInput = () => {
      if (!ta) return;
      if (ta.value !== composerTextRef.current) {
        composerTextRef.current = ta.value;
        setComposerText(ta.value);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!ta || ta.closest('#root') || !visibleRef.current) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (blockEnterRef.current) return;
        setMobileToolsOpen(false);
        sendTextToChatRef.current(ta.value);
      }
    };
    const onClick = () => {
      if (!btn || btn.closest('#root') || !visibleRef.current) return;
      setMobileToolsOpen(false);
      sendTextToChatRef.current(composerRef.current?.value ?? composerTextRef.current);
    };
    ta?.addEventListener('input', onInput);
    ta?.addEventListener('keydown', onKeyDown);
    btn?.addEventListener('click', onClick);
    return () => {
      ta?.removeEventListener('input', onInput);
      ta?.removeEventListener('keydown', onKeyDown);
      btn?.removeEventListener('click', onClick);
    };
  }, [composerRef, composerTextRef, setComposerText, setMobileToolsOpen]);

  function sendDraft() {
    if (!visible) return;
    // 卡片脚本能通过 #send_textarea 写入后立刻点击 #send_but，React 此时可能尚未更新。
    setMobileToolsOpen(false);
    sendTextToChat(composerRef.current?.value ?? composerTextRef.current);
  }

  return (
    <div className="st-send-form-park-anchor">
    <div id="send_form" style={visible ? undefined : { display: 'none' }} className={companionMode
      ? `composer-dock${mobileToolsOpen ? ' cm-tools-open' : ''}`
      : 'composer-dock desktop-composer'}>
      <div id="qr--bar" className="script-shortcuts">
        {helperScripts?.flatMap(script => {
          if (!script.enabled || script.button?.enabled === false || !script.id) return [];
          const id = script.id;
          return (buttonOverrides.get(id) ?? script.button?.buttons ?? []).filter(button => button.visible).map((button, index) => (
            <button key={JSON.stringify([id, button.name, index])} className="btn btn-xs" title={script.name}
              disabled={!runtimeReady || waiting || sendingRef.current}
              onClick={() => {
                if (!runtimeReady || waiting || sendingRef.current) return;
                runtimeRef.current?.clickButton(id, button.name);
              }}>
              {button.name}
            </button>
          ));
        })}
      </div>
      {controls.showRestore && (
        <div style={{ marginBottom: 4 }}>
          <button className="btn btn-xs" onClick={onRestore}>← 恢复原回复</button>
        </div>
      )}
      {generationReceipt && (
        <details className="muted">
          <summary>最近一次副模型返回 · {generationReceipt.status ? `HTTP ${generationReceipt.status}` : '转发工具未返回'} · {generationReceipt.time}</summary>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{generationReceipt.excerpt || '没有可显示的模型回复正文。'}</div>
        </details>
      )}
      <div className="composer-row">
        {companionMode && (
          <button
            type="button"
            className={`cm-tools-toggle ${mobileToolsOpen ? 'is-open' : ''}`}
            onClick={() => setMobileToolsOpen((v) => !v)}
            title={mobileToolsOpen ? '收起工具栏' : '展开存档 / 重Roll / 模式工具栏'}
            aria-label={mobileToolsOpen ? '收起工具栏' : '展开工具栏'}
            aria-expanded={mobileToolsOpen}
          >
            {mobileToolsOpen ? '✕' : '⚙'}
          </button>
        )}
        <textarea
          id="send_textarea"
          ref={composerRef}
          className="composer-input"
          rows={1}
          placeholder={
            canMessage
              ? companionMode ? '输入对话或行动...' : '输入对话或行动…'
              : readOnly
                ? '只读预览中，重开面板并点「载入酒馆」即可编辑'
                : '请从已有对话打开酒馆侧栏以发送消息'
          }
          value={composerText}
          disabled={controls.blockDraft}
          onChange={(e) => {
            composerTextRef.current = e.target.value;
            setComposerText(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (controls.blockEnter) return;
              sendDraft();
            }
          }}
        />
        <button
          id="send_but"
          ref={sendBtnRef}
          className="btn btn-primary composer-send"
          disabled={!visible || controls.blockSend}
          style={companionMode ? { opacity: composerText.trim() ? 1 : 0.65 } : undefined}
          onClick={sendDraft}
        >
          发送
        </button>
      </div>
      <ReaderToolbar {...toolbar} visible={visible} companionMode={companionMode} controls={controls} onRestore={onRestore} />
    </div>
    </div>
  );
}
