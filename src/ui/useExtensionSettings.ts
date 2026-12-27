import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createExtensionSettingsWriter } from './compat/extension-settings-writer';
import { callAppTool } from './app-rpc';
import type { AppClient, BootstrapData } from './app-model';

async function readStoredSettings(app: AppClient): Promise<Record<string, unknown>> {
  const parts: string[] = [];
  let offset = 0;
  for (;;) {
    const res = await callAppTool(app, 'story_app_get_extension_settings', { offset });
    const sc = res?.structuredContent;
    if (res?.isError || !sc || sc.ok === false) throw new Error('未能读取扩展设置');
    if (sc.settings && typeof sc.settings === 'object' && !Array.isArray(sc.settings)) {
      return sc.settings as Record<string, unknown>;
    }
    if (typeof sc.chunk !== 'string') throw new Error('扩展设置分片缺失');
    parts.push(sc.chunk);
    offset += sc.chunk.length;
    if (sc.next == null) {
      if (typeof sc.totalLength === 'number' && sc.totalLength !== offset) throw new Error('扩展设置读取不完整');
      const loaded = JSON.parse(parts.join(''));
      if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) throw new Error('无效的扩展设置');
      return loaded;
    }
    if (!sc.chunk || sc.next !== offset) throw new Error('扩展设置分片不连续');
  }
}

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
  const [settingsState, setSettingsState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const extSettingsReadyRef = useRef<boolean>(false);
  const extSettingsDirtyBeforeReadyRef = useRef<boolean>(false);
  const extSettingsSaveTimerRef = useRef<number | null>(null);
  const [writeSettings] = useState(() => createExtensionSettingsWriter(extensionSettingsRef.current));
  const saveExtensionSettings = useCallback(async (patch: Record<string, unknown>) => {
    const app = appRef.current;
    if (!app || companionMode || !extSettingsReadyRef.current) throw new Error('扩展设置尚不可写');
    await writeSettings(app, patch);
  }, [companionMode, writeSettings]);
  const persistExtensionSettingsNow = useCallback(async () => {
    const app = appRef.current;
    if (!app || companionMode) return;
    if (!extSettingsReadyRef.current) {
      extSettingsDirtyBeforeReadyRef.current = true;
      return;
    }
    // 助手的防抖调用没有等待回执，保留原先的容错行为。
    await writeSettings(app).catch(() => {});
  }, [companionMode, writeSettings]);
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
        // 插件在激活时会写入默认值。读取失败时从头重试，不能让默认值覆盖尚未读到的用户配置。
        const loaded = await readStoredSettings(app).catch(async error => {
          if (companionMode || appRef.current !== app) throw error;
          await new Promise(resolve => setTimeout(resolve, 300));
          if (appRef.current !== app) throw error;
          return readStoredSettings(app);
        });
        if (appRef.current !== app) return;
        {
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
        setSettingsState('ready');
        if (extSettingsDirtyBeforeReadyRef.current) {
          extSettingsDirtyBeforeReadyRef.current = false;
          void persistExtensionSettingsNow();
        }
      } catch {
        extSettingsHydratedRef.current = false;
        setSettingsState('failed');
      }
    })();
  }, [data, persistExtensionSettingsNow]);
  return { extensionSettingsRef, settingsState, saveSettingsDebounced, persistExtensionSettingsNow, saveExtensionSettings };
}
