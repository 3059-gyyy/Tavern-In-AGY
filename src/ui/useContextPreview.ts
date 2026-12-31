import { useEffect, useMemo, useState, type RefObject } from 'react';
import type { AppClient, BootstrapData } from './app-model';
import { callAppTool } from './app-rpc';

export interface ContextPreviewProps {
  appRef: RefObject<AppClient | null>;
  data: Pick<BootstrapData, 'config' | 'activeChatSlot' | 'storyRevision' | 'storyTurns' | 'panelPreview'>;
}

export function useContextPreview({ appRef, data }: ContextPreviewProps, identifier?: string) {
  const { config, activeChatSlot, storyRevision, storyTurns, panelPreview } = data;
  // 新的 bootstrap 会带回预设、世界书和设置修改。增量回执则仅替换历史与版本。
  // 中转心跳、输入和状态文案变化都不需要重算。
  const request = useMemo(() => !panelPreview && config.activeCardId ? {
    cardId: config.activeCardId,
    chatSlot: activeChatSlot || 'default',
    revision: storyRevision,
    presetId: config.activePresetId || '',
    identifier,
  } : null, [panelPreview, config, activeChatSlot, storyRevision, storyTurns, identifier]);
  const [result, setResult] = useState<{
    request: typeof request;
    estimatedContextTokens?: number;
    slotContent?: string;
    error?: string;
  }>();

  useEffect(() => {
    const app = appRef.current;
    if (!app || !request) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const res = await callAppTool(app, 'story_app_preview_context', request, { signal: controller.signal });
        if (controller.signal.aborted || appRef.current !== app) return;
        const payload = res?.structuredContent;
        if (res?.isError || typeof payload?.estimatedContextTokens !== 'number') {
          throw new Error('无法读取预览，请刷新重试。');
        }
        setResult({
          request,
          estimatedContextTokens: payload.estimatedContextTokens,
          slotContent: typeof payload.slotContent === 'string' ? payload.slotContent : undefined,
        });
      } catch {
        if (!controller.signal.aborted) setResult({ request, error: '无法读取预览，请刷新重试。' });
      }
    }, identifier ? 0 : 350);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [appRef, request]);

  return result?.request === request ? result : undefined;
}
