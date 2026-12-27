import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { callAppTool } from './app-rpc';
import type { AppClient, BootstrapData } from './app-model';

// ST 扩展会长期保留 extension_settings 的引用。加载完成时在原对象上合并，保留早到的用户修改。
export function useExtensionSettings(
  appRef: RefObject<AppClient | null>, data: BootstrapData | null, companionMode: boolean,
) {
  const extensionSettingsRef = useRef<Record<string, unknown>>({
    regex: [],
    regexBinding: {},
    variables: { global: {} },
    prompt_template: {
      enabled: true,
      render_enabled: true,
      generate_enabled: true,
      debug_enabled: false,
      with_context: true,
      preprocess_enabled: true,
      ejs_enabled: true,
    },
  });
  const extSettingsHydratedRef = useRef<boolean>(false);
  const extSettingsReadyRef = useRef<boolean>(false);
  const extSettingsDirtyBeforeReadyRef = useRef<boolean>(false);
  const extSettingsSaveTimerRef = useRef<number | null>(null);
  const persistExtensionSettingsNow = useCallback(async () => {
    if (companionMode) return;
    const app = appRef.current;
    if (!app) return;
    if (!extSettingsReadyRef.current) {
      extSettingsDirtyBeforeReadyRef.current = true;
      return;
    }
    try {
      const jsonText = JSON.stringify(extensionSettingsRef.current);
      if (jsonText.length <= 240_000) {
        await callAppTool(app, 'story_app_save_extension_settings', { jsonText, replace: true });
      } else {
        const chunkSize = 220_000;
        const totalChunks = Math.ceil(jsonText.length / chunkSize);
        const uploadId = `extset-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        for (let i = 0; i < totalChunks; i += 1) {
          await callAppTool(app, 'story_app_upload_chunk', {
            uploadId,
            chunkIndex: i,
            totalChunks,
            data: jsonText.slice(i * chunkSize, (i + 1) * chunkSize),
          });
        }
        await callAppTool(app, 'story_app_save_extension_settings', { uploadId, replace: true });
      }
    } catch {
      // ignore transient save error
    }
  }, [companionMode]);
  const saveSettingsDebounced = useCallback(() => {
    if (extSettingsSaveTimerRef.current !== null) {
      window.clearTimeout(extSettingsSaveTimerRef.current);
    }
    extSettingsSaveTimerRef.current = window.setTimeout(() => {
      extSettingsSaveTimerRef.current = null;
      void persistExtensionSettingsNow();
    }, 450);
  }, [persistExtensionSettingsNow]);
  useEffect(() => {
    if (!data || extSettingsHydratedRef.current) return;
    const app = appRef.current;
    if (!app) return;
    extSettingsHydratedRef.current = true;
    void (async () => {
      try {
        let offset: number | undefined = 0;
        const parts: string[] = [];
        let loaded: Record<string, unknown> | null = null;
        let failed = false;
        while (offset !== undefined) {
          const res = await callAppTool(app, 'story_app_get_extension_settings', { offset });
          if (res?.isError) {
            failed = true;
            break;
          }
          const sc = (res?.structuredContent ?? {}) as { settings?: Record<string, unknown>; chunk?: string; next?: number | null };
          if (sc.settings && typeof sc.settings === 'object') {
            loaded = sc.settings;
            break;
          }
          if (typeof sc.chunk === 'string') parts.push(sc.chunk);
          offset = typeof sc.next === 'number' ? sc.next : undefined;
        }
        if (failed) {
          extSettingsHydratedRef.current = false;
          return;
        }
        if (!loaded && parts.length > 0) {
          loaded = JSON.parse(parts.join('')) as Record<string, unknown>;
        }
        if (loaded && typeof loaded === 'object') {
          const target = extensionSettingsRef.current;
          for (const [k, v] of Object.entries(loaded)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            const cur = target[k];
            const isDefaultPlaceholder =
              cur === undefined ||
              (k === 'regex' && Array.isArray(cur) && cur.length === 0) ||
              (k === 'regexBinding' && cur && typeof cur === 'object' && Object.keys(cur as Record<string, unknown>).length === 0) ||
              (k === 'prompt_template' && !extSettingsDirtyBeforeReadyRef.current) ||
              (k === 'variables' &&
                cur &&
                typeof cur === 'object' &&
                Object.keys(cur as Record<string, unknown>).length === 1 &&
                (cur as { global?: unknown }).global &&
                typeof (cur as { global?: unknown }).global === 'object' &&
                Object.keys((cur as { global: Record<string, unknown> }).global).length === 0);
            if (isDefaultPlaceholder) {
              target[k] = v;
            }
          }
        }
        if (!Array.isArray(extensionSettingsRef.current.regex)) {
          extensionSettingsRef.current.regex = [];
        }
        if (
          !extensionSettingsRef.current.prompt_template ||
          typeof extensionSettingsRef.current.prompt_template !== 'object'
        ) {
          extensionSettingsRef.current.prompt_template = {
            enabled: true,
            render_enabled: true,
            generate_enabled: true,
            debug_enabled: false,
            with_context: true,
            preprocess_enabled: true,
            ejs_enabled: true,
          };
        }
        extSettingsReadyRef.current = true;
        if (extSettingsDirtyBeforeReadyRef.current) {
          extSettingsDirtyBeforeReadyRef.current = false;
          void persistExtensionSettingsNow();
        }
      } catch {
        extSettingsHydratedRef.current = false;
      }
    })();
  }, [data, persistExtensionSettingsNow]);
  return { extensionSettingsRef, saveSettingsDebounced, persistExtensionSettingsNow };
}
