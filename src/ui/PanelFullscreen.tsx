import React, { useCallback, useEffect, useRef, useState } from 'react';
import { callAppTool, type AppRpcClient } from './app-rpc';

const storageKey = 'tavern:panelFullscreenShortcut';
const presetChoices = ['', 'Alt+Shift+F', 'Ctrl+Shift+F', 'Alt+Shift+Enter', 'F9', 'F10'];
const customOptionValue = '__custom__';
const maxShortcutLength = 64;
const modifierCodes = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
]);
const functionKeyPattern = /^F([1-9]|1\d|2[0-4])$/;

export function fullscreenErrorMessage(error: unknown) {
  const message = String(error);
  return message.includes('Unknown app action: story_app_toggle_fullscreen')
    ? '更新后请重启酒馆 MCP 服务。打开「插件 → 已安装 → TavernInAGY → MCP」，在 tavern-in-agy 右侧选择「更多操作 → 重启」。'
    : message;
}

export function formatFullscreenShortcut(e: KeyboardEvent): string | null {
  if (e.metaKey || e.code === 'Escape' || modifierCodes.has(e.code)) return null;
  const key = e.code.replace(/^Key([A-Z])$/, '$1').replace(/^Digit([0-9])$/, '$1');
  if (!key) return null;
  if (!functionKeyPattern.test(key) && !e.ctrlKey && !e.altKey) return null;
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key].filter(Boolean).join('+');
}

export function matchesFullscreenKey(e: KeyboardEvent, shortcut: string) {
  if (!shortcut || e.repeat || e.isComposing || e.metaKey || e.defaultPrevented) return false;
  const target = e.target as HTMLElement | null;
  if (target?.isContentEditable || target?.closest?.('input,textarea,select,[role="textbox"]')) return false;
  return formatFullscreenShortcut(e) === shortcut;
}

function readLocalShortcut(): string {
  try {
    const saved = localStorage.getItem(storageKey);
    if (typeof saved === 'string' && saved.length <= maxShortcutLength) return saved;
  } catch { /* Some embedded hosts have no persistent storage. */ }
  return '';
}

function writeLocalShortcut(value: string) {
  try { localStorage.setItem(storageKey, value); } catch { /* Best-effort cache. */ }
}

export function usePanelFullscreen(
  app: React.RefObject<AppRpcClient | null>,
  companion: boolean,
  notify: (message: string) => void,
  savedShortcut?: string,
  onSaveShortcut?: (shortcut: string) => void | Promise<unknown>,
) {
  const available = !companion && typeof navigator !== 'undefined' && /Win/.test(navigator.platform);
  const [shortcut, setShortcut] = useState(() => (savedShortcut !== undefined ? savedShortcut : readLocalShortcut()));
  const [recording, setRecording] = useState(false);
  const busy = useRef(false);
  const [message, setMessage] = useState('');
  const onSaveRef = useRef(onSaveShortcut);
  onSaveRef.current = onSaveShortcut;

  useEffect(() => {
    if (savedShortcut === undefined) return;
    setShortcut(savedShortcut);
    writeLocalShortcut(savedShortcut);
  }, [savedShortcut]);

  const persistShortcut = useCallback(async (next: string) => {
    setShortcut(next);
    writeLocalShortcut(next);
    if (!onSaveRef.current) return;
    try {
      await onSaveRef.current(next);
    } catch (error) {
      const detail = `快捷键保存失败：${String(error)}`;
      setMessage(detail);
      notify(detail);
    }
  }, [notify]);

  const toggle = useCallback(async () => {
    if (!app.current || busy.current) return;
    busy.current = true;
    setMessage('正在调整窗口…');
    try {
      const result = await callAppTool(app.current, 'story_app_toggle_fullscreen');
      if (result.isError) throw new Error(result.content?.[0]?.type === 'text' ? result.content[0].text : '全屏失败');
      setMessage('');
    } catch (error) {
      const detail = fullscreenErrorMessage(error);
      setMessage(detail);
      notify(detail);
    } finally {
      busy.current = false;
    }
  }, [app, notify]);

  useEffect(() => {
    if (!available || !recording) return;
    const onRecord = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || e.isComposing) return;
      if (e.code === 'Escape') {
        setRecording(false);
        setMessage('');
        return;
      }
      if (modifierCodes.has(e.code)) return;
      const combo = formatFullscreenShortcut(e);
      if (!combo) {
        setMessage('请使用 F1–F24，或搭配 Ctrl / Alt 的组合键（不可用 Esc / Win）');
        return;
      }
      setRecording(false);
      setMessage('');
      void persistShortcut(combo);
    };
    window.addEventListener('keydown', onRecord, { capture: true });
    return () => window.removeEventListener('keydown', onRecord, { capture: true });
  }, [available, recording, persistShortcut]);

  useEffect(() => {
    if (!available || !shortcut || recording) return;
    const controller = new AbortController();
    const onKey = (e: KeyboardEvent) => {
      if (!e.isTrusted || !matchesFullscreenKey(e, shortcut)) return;
      e.preventDefault();
      e.stopPropagation();
      void toggle();
    };
    // Keyboard events inside a same-origin theater frame do not bubble to the reader.
    function attach(doc: Document) {
      const options = { capture: true, signal: controller.signal };
      doc.addEventListener('keydown', onKey, options);
      doc.addEventListener('load', onLoad, options);
      doc.querySelectorAll('iframe').forEach(attachFrame);
    }
    function attachFrame(frame: HTMLIFrameElement) {
      try {
        if (frame.contentDocument) attach(frame.contentDocument);
      } catch {
        /* Ignore cross-origin or sandbox-restricted iframes. */
      }
    }
    function onLoad(e: Event) {
      const frame = e.target as HTMLIFrameElement;
      if (frame?.tagName === 'IFRAME') attachFrame(frame);
    }
    attach(document);
    return () => controller.abort();
  }, [available, shortcut, recording, toggle]);

  if (!available) return null;
  const isCustom = Boolean(shortcut) && !presetChoices.includes(shortcut);
  const selectValue = recording || isCustom ? customOptionValue : shortcut;
  return <div className="card-box">
    <div className="row">
      <strong>面板全屏 · Windows</strong>
      <button className="btn btn-xs" onClick={() => void toggle()}>切换全屏</button>
    </div>
    <label className="row">切换快捷键
      <select value={selectValue} onChange={event => {
        const value = event.target.value;
        if (value === customOptionValue) {
          setRecording(true);
          setMessage('请按下想要的快捷键组合，按 Esc 取消');
          return;
        }
        setRecording(false);
        setMessage('');
        void persistShortcut(value);
      }}>
        {presetChoices.map(key => <option key={key} value={key}>{key || '关闭'}</option>)}
        <option value={customOptionValue}>{isCustom ? `自定义（${shortcut}）` : '自定义…'}</option>
      </select>
    </label>
    {(recording || isCustom) && (
      <div className="row">
        <span className="muted">{recording ? '正在录制按键…（按 Esc 取消）' : `当前自定义：${shortcut}`}</span>
        <button
          type="button"
          className="btn btn-xs"
          onClick={() => {
            if (recording) {
              setRecording(false);
              setMessage('');
            } else {
              setRecording(true);
              setMessage('请按下想要的快捷键组合，按 Esc 取消');
            }
          }}
        >
          {recording ? '取消录制' : '重新录制'}
        </button>
      </div>
    )}
    <div className="muted">临时调整当前窗口，隐藏主对话。按 Esc、再次切换或切到其他窗口退出。快捷键仅在酒馆内非输入区域生效。</div>
    {message && <div role="status">{message}</div>}
  </div>;
}
