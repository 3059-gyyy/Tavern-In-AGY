import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { AppClient, BootstrapData } from './app-model';
import { callAppTool } from './app-rpc';
import type { ManagedExtensionInfo, ManagedExtensionUpdateCheck } from '../core/types';
import { executeManagedExtensionModuleGraph, resolveEffectiveHostBaseUrl } from './st-api-proxy';
import { ensureHostDomCompatShims } from './host-compat';
import { ST_EVENT_TYPES, type createContextEventSource } from './st-context';
import type { StageUpload } from './upload';

// 资源与侧栏同寿命。先注册卸载清理，再挂载兼容环境；扩展的加载要等 DOM 补丁生效。
export function useExtensionSession() {
  const managedExtLoadedRef = useRef<Set<string>>(new Set());
  const managedExtLoadingRef = useRef<Set<string>>(new Set());
  const managedExtAttemptedRef = useRef<Set<string>>(new Set());
  const managedExtGraphCleanupsRef = useRef<Map<string, () => void>>(new Map());
  const managedExtMountedRef = useRef(true);
  const hostMountEnabledRef = useRef(false);
  const disposeManagedExtGraphs = useCallback((extId?: string) => {
    if (!extId) {
      for (const cleanup of managedExtGraphCleanupsRef.current.values()) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      managedExtGraphCleanupsRef.current.clear();
      return;
    }
    const cleanup = managedExtGraphCleanupsRef.current.get(extId);
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // ignore
      }
      managedExtGraphCleanupsRef.current.delete(extId);
    }
  }, []);
  const removeManagedExtStyleTags = useCallback((extId?: string) => {
    if (typeof document === 'undefined') return;
    const styles = document.head.querySelectorAll<HTMLStyleElement>(
      'style[data-tavern-managed-ext]',
    );
    styles.forEach((el) => {
      if (!extId || el.dataset.tavernManagedExt === extId) {
        el.remove();
      }
    });
  }, []);
  useEffect(() => {
    managedExtMountedRef.current = true;
    return () => {
      managedExtMountedRef.current = false;
      disposeManagedExtGraphs();
      removeManagedExtStyleTags();
    };
  }, [disposeManagedExtGraphs, removeManagedExtStyleTags]);
  const clearManagedExtAttempted = useCallback((extId?: string) => {
    if (!extId) {
      managedExtAttemptedRef.current.clear();
      return;
    }
    const prefix = `${extId}:`;
    for (const key of Array.from(managedExtAttemptedRef.current)) {
      if (key.startsWith(prefix)) {
        managedExtAttemptedRef.current.delete(key);
      }
    }
  }, []);
  return {
    managedExtLoadedRef, managedExtLoadingRef, managedExtAttemptedRef, managedExtGraphCleanupsRef,
    managedExtMountedRef, hostMountEnabledRef, clearManagedExtAttempted, disposeManagedExtGraphs, removeManagedExtStyleTags,
  };
}

interface ManagedExtensionOptions {
  appRef: RefObject<AppClient | null>;
  data: BootstrapData | null;
  setData: Dispatch<SetStateAction<BootstrapData | null>>;
  latestDataForProxyRef: RefObject<BootstrapData | null>;
  setStatusMsg: (message: string) => void;
  hostMountEnabled: boolean;
  eventSource: ReturnType<typeof createContextEventSource>;
  stageUploadText: StageUpload;
}

export function useManagedExtensions(
  session: ReturnType<typeof useExtensionSession>,
  { appRef, data, setData, latestDataForProxyRef, setStatusMsg, hostMountEnabled, eventSource, stageUploadText }: ManagedExtensionOptions,
) {
  const {
    managedExtLoadedRef, managedExtLoadingRef, managedExtAttemptedRef, managedExtGraphCleanupsRef,
    managedExtMountedRef, hostMountEnabledRef, clearManagedExtAttempted, disposeManagedExtGraphs, removeManagedExtStyleTags,
  } = session;
  const [loadedManagedExtIds, setLoadedManagedExtIds] = useState<string[]>([]);
  const [managedExtErrors, setManagedExtErrors] = useState<Record<string, string>>({});
  const [managedExtUpdateChecks, setManagedExtUpdateChecks] = useState<
    Record<string, ManagedExtensionUpdateCheck>
  >({});
  const enabledManagedExtSig = useMemo(
    () =>
      (data?.managedExtensions ?? [])
        .filter((e) => e.enabled)
        .map((e) => `${e.id}:${e.version}:${e.sizeBytes}:${e.commitSha ?? ''}:${e.updatedAt ?? ''}`)
        .join('|'),
    [data?.managedExtensions],
  );

  // Load enabled managed native SillyTavern third-party extensions (single bundle or multi-file ESM graph) when host DOM mount is allowed
  useEffect(() => {
    const allExts = latestDataForProxyRef.current?.managedExtensions ?? [];
    for (const ext of allExts) {
      if (!ext.enabled) {
        clearManagedExtAttempted(ext.id);
        disposeManagedExtGraphs(ext.id);
        removeManagedExtStyleTags(ext.id);
      }
    }
    if (!hostMountEnabled) {
      clearManagedExtAttempted();
      disposeManagedExtGraphs();
      removeManagedExtStyleTags();
      return;
    }
    if (!enabledManagedExtSig) return;
    const app = appRef.current;
    if (!app) return;
    ensureHostDomCompatShims();
    const isExtStillDesired = (targetId: string): boolean => {
      if (!managedExtMountedRef.current || !hostMountEnabledRef.current) return false;
      const list = latestDataForProxyRef.current?.managedExtensions ?? [];
      return list.some((item) => item.id === targetId && item.enabled);
    };
    const enabledList = allExts.filter((e) => e.enabled);
    for (const ext of enabledList) {
      const attemptKey = `${ext.id}:${ext.version}:${ext.sizeBytes}:${ext.commitSha ?? ''}:${ext.updatedAt ?? ''}`;
      if (
        managedExtLoadedRef.current.has(ext.id) ||
        managedExtLoadingRef.current.has(ext.id) ||
        managedExtAttemptedRef.current.has(attemptKey)
      ) {
        continue;
      }
      managedExtAttemptedRef.current.add(attemptKey);
      managedExtLoadingRef.current.add(ext.id);
      void (async () => {
        try {
          const res = await callAppTool(app, 'story_app_managed_extension', {
            action: 'readModules',
            id: ext.id,
          });
          if (!isExtStillDesired(ext.id)) {
            return;
          }
          const sc = (res?.structuredContent ?? {}) as {
            ok?: boolean;
            entryJsFile?: string;
            modules?: Record<string, string>;
            css?: string;
          };
          if (res?.isError || !sc.ok || !sc.modules) {
            throw new Error(`读取 ${ext.id} 模块包失败`);
          }
          if (sc.css) {
            let existingStyle: HTMLStyleElement | null = null;
            document.head
              .querySelectorAll<HTMLStyleElement>('style[data-tavern-managed-ext]')
              .forEach((el) => {
                if (el.dataset.tavernManagedExt === ext.id) {
                  existingStyle = el;
                }
              });
            if (existingStyle) {
              (existingStyle as HTMLStyleElement).textContent = sc.css;
            } else {
              const style = document.createElement('style');
              style.dataset.tavernManagedExt = ext.id;
              style.textContent = sc.css;
              document.head.appendChild(style);
            }
          }
          disposeManagedExtGraphs(ext.id);
          const executed = await executeManagedExtensionModuleGraph(
            { id: ext.id, jsFile: sc.entryJsFile || ext.jsFile },
            sc.modules,
            new URL(
              resolveEffectiveHostBaseUrl(
                document.baseURI,
                typeof window.origin === 'string' ? window.origin : undefined,
              ),
            ).origin,
          );
          if (!isExtStillDesired(ext.id)) {
            executed.dispose();
            removeManagedExtStyleTags(ext.id);
            return;
          }
          managedExtGraphCleanupsRef.current.set(ext.id, executed.dispose);
          managedExtLoadedRef.current.add(ext.id);
          setLoadedManagedExtIds((prev) => (prev.includes(ext.id) ? prev : [...prev, ext.id]));
          setManagedExtErrors((prev) => {
            if (!(ext.id in prev)) return prev;
            const next = { ...prev };
            delete next[ext.id];
            return next;
          });
          void eventSource.emit(ST_EVENT_TYPES.APP_READY);
        } catch (err) {
          if (isExtStillDesired(ext.id)) {
            setManagedExtErrors((prev) => ({ ...prev, [ext.id]: err instanceof Error ? err.message : String(err) }));
          }
        } finally {
          managedExtLoadingRef.current.delete(ext.id);
        }
      })();
    }
  }, [
    hostMountEnabled,
    enabledManagedExtSig,
    clearManagedExtAttempted,
    disposeManagedExtGraphs,
    removeManagedExtStyleTags,
    eventSource,
  ]);

  async function importManagedExtensions(fileList: FileList) {
    const app = appRef.current;
    if (!app) {
      setStatusMsg('导入托管扩展失败: 酒馆侧栏尚未连接');
      return;
    }
    const files = Array.from(fileList);
    if (files.length === 0) return;
    try {
      const zipFile = files.find((f) => /\.zip$/i.test(f.name));
      if (zipFile) {
        const buf = await zipFile.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        const b64 = btoa(bin);
        const staged = await stageUploadText(b64, `扩展包 ${zipFile.name}`);
        if (!staged) return;
        const res = await callAppTool(app, 'story_app_managed_extension', {
          action: 'installZip',
          filename: zipFile.name,
          ...(staged.uploadId ? { uploadId: staged.uploadId } : { zipBase64: staged.jsonText }),
        });
        const sc = res?.structuredContent as {
          ok?: boolean;
          installed?: ManagedExtensionInfo;
          warning?: string;
          extensions?: ManagedExtensionInfo[];
        } | undefined;
        if (res?.isError || !sc?.ok) {
          const msg = (res?.content ?? []).map((c) => ('text' in c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join(' ');
          throw new Error(msg || '扩展包安装失败');
        }
        if (sc.extensions) {
          setData((prev) => (prev ? { ...prev, managedExtensions: sc.extensions } : prev));
        }
        setStatusMsg(
          sc.warning
            ? `已导入扩展「${sc.installed?.displayName ?? zipFile.name}」（默认关闭）· 提示：${sc.warning}`
            : `已导入托管扩展「${sc.installed?.displayName ?? zipFile.name}」（默认关闭，请手动启用）`,
        );
        return;
      }

      const fileEntries: Array<{ name: string; content: string; encoding: 'utf8' }> = [];
      for (const f of files) {
        fileEntries.push({
          name: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
          content: await f.text(),
          encoding: 'utf8',
        });
      }
      const payloadJson = JSON.stringify(fileEntries);
      const staged = await stageUploadText(payloadJson, `扩展文件 (${files.length})`);
      if (!staged) return;
      const res = await callAppTool(app, 'story_app_managed_extension', {
        action: 'installFiles',
        filename: files[0]?.name || 'custom-extension',
        ...(staged.uploadId ? { uploadId: staged.uploadId } : { files: fileEntries }),
      });
      const sc = res?.structuredContent as {
        ok?: boolean;
        installed?: ManagedExtensionInfo;
        warning?: string;
        extensions?: ManagedExtensionInfo[];
      } | undefined;
      if (res?.isError || !sc?.ok) {
        const msg = (res?.content ?? []).map((c) => ('text' in c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join(' ');
        throw new Error(msg || '扩展文件安装失败');
      }
      if (sc.extensions) {
        setData((prev) => (prev ? { ...prev, managedExtensions: sc.extensions } : prev));
      }
      setStatusMsg(
        sc.warning
          ? `已导入扩展「${sc.installed?.displayName ?? files[0].name}」（默认关闭）· 提示：${sc.warning}`
          : `已导入托管扩展「${sc.installed?.displayName ?? files[0].name}」（默认关闭，请手动启用）`,
      );
    } catch (err) {
      setStatusMsg(`导入托管扩展失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function installManagedExtensionFromUrl(url: string, branch?: string): Promise<boolean> {
    const app = appRef.current;
    if (!app) {
      setStatusMsg('在线安装托管扩展失败: 酒馆侧栏尚未连接');
      return false;
    }
    const cleanUrl = url.trim();
    if (!cleanUrl) return false;
    try {
      setStatusMsg(`正在下载托管扩展: ${cleanUrl} ...`);
      const res = await callAppTool(
        app,
        'story_app_managed_extension',
        {
          action: 'installUrl',
          url: cleanUrl,
          ...(branch?.trim() ? { branch: branch.trim() } : {}),
        },
        { timeout: 120_000 },
      );
      const sc = res?.structuredContent as
        | {
            ok?: boolean;
            installed?: ManagedExtensionInfo;
            warning?: string;
            extensions?: ManagedExtensionInfo[];
          }
        | undefined;
      if (res?.isError || !sc?.ok) {
        const msg = (res?.content ?? [])
          .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join(' ');
        throw new Error(msg || '在线下载扩展失败');
      }
      if (sc.extensions) {
        setData((prev) => (prev ? { ...prev, managedExtensions: sc.extensions } : prev));
      }
      if (sc.installed?.id) {
        const installedId = sc.installed.id;
        clearManagedExtAttempted(installedId);
        setManagedExtUpdateChecks((prev) => {
          if (!(installedId in prev)) return prev;
          const next = { ...prev };
          delete next[installedId];
          return next;
        });
      }
      setStatusMsg(
        sc.warning
          ? `已在线安装扩展「${sc.installed?.displayName ?? cleanUrl}」（默认关闭）· 提示：${sc.warning}`
          : `已在线安装托管扩展「${sc.installed?.displayName ?? cleanUrl}」（默认关闭，请手动启用）`,
      );
      return true;
    } catch (err) {
      setStatusMsg(`在线安装托管扩展失败: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async function checkManagedExtensionUpdates(id?: string): Promise<void> {
    const app = appRef.current;
    if (!app) {
      setStatusMsg('检查扩展更新失败: 酒馆侧栏尚未连接');
      return;
    }
    try {
      setStatusMsg('正在检查托管扩展更新...');
      const res = await callAppTool(
        app,
        'story_app_managed_extension',
        {
          action: 'checkUpdate',
          ...(id ? { id } : {}),
        },
        { timeout: 120_000 },
      );
      const sc = res?.structuredContent as
        | {
            ok?: boolean;
            checks?: ManagedExtensionUpdateCheck[];
          }
        | undefined;
      if (res?.isError || !sc?.ok) {
        const msg = (res?.content ?? [])
          .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join(' ');
        throw new Error(msg || '检查更新失败');
      }
      const list = sc.checks ?? [];
      setManagedExtUpdateChecks((prev) => {
        const next = { ...prev };
        for (const item of list) {
          next[item.id] = item;
        }
        return next;
      });
      const hasUpdateCount = list.filter((c) => c.hasUpdate).length;
      const errCount = list.filter((c) => Boolean(c.error)).length;
      if (hasUpdateCount > 0) {
        setStatusMsg(
          `检查完成：发现 ${hasUpdateCount} 个托管扩展可更新${errCount > 0 ? `（${errCount} 个检查异常）` : ''}`,
        );
      } else if (errCount > 0) {
        setStatusMsg(`检查完成：${errCount} 个扩展检查失败，其余未发现更新`);
      } else {
        setStatusMsg('检查完成：所有可检测的托管扩展均已是最新版本');
      }
    } catch (err) {
      setStatusMsg(`检查托管扩展更新失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function applyManagedExtensionUpdate(opts: { id?: string; all?: boolean }): Promise<void> {
    const app = appRef.current;
    if (!app) {
      setStatusMsg('更新托管扩展失败: 酒馆侧栏尚未连接');
      return;
    }
    try {
      setStatusMsg(opts.all ? '正在批量更新托管扩展...' : `正在更新托管扩展 ${opts.id ?? ''} ...`);
      const res = await callAppTool(
        app,
        'story_app_managed_extension',
        {
          action: 'update',
          ...(opts.all ? { all: true } : { id: opts.id }),
        },
        { timeout: 120_000 },
      );
      const sc = res?.structuredContent as
        | {
            ok?: boolean;
            updated?: ManagedExtensionInfo[];
            errors?: string[];
            extensions?: ManagedExtensionInfo[];
          }
        | undefined;
      if (res?.isError || !sc?.ok) {
        const msg = (res?.content ?? [])
          .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
          .filter(Boolean)
          .join(' ');
        throw new Error(msg || '更新扩展失败');
      }
      if (sc.extensions) {
        setData((prev) => (prev ? { ...prev, managedExtensions: sc.extensions } : prev));
      }
      const updatedList = sc.updated ?? [];
      let anyCurrentlyLoaded = false;
      for (const item of updatedList) {
        clearManagedExtAttempted(item.id);
        if (managedExtLoadedRef.current.has(item.id)) {
          anyCurrentlyLoaded = true;
        }
      }
      setManagedExtUpdateChecks((prev) => {
        const next = { ...prev };
        for (const item of updatedList) {
          next[item.id] = {
            id: item.id,
            checkable: true,
            hasUpdate: false,
            currentVersion: item.version,
            remoteVersion: item.version,
            currentCommitSha: item.commitSha,
            remoteCommitSha: item.commitSha,
            repoUrl: item.repoUrl,
            branch: item.branch,
          };
        }
        return next;
      });
      const partialErrors = sc.errors ?? [];
      if (updatedList.length === 0) {
        setStatusMsg(
          partialErrors.length > 0
            ? `批量更新失败: ${partialErrors.join('；')}`
            : '未发现需要更新的托管扩展',
        );
      } else {
        const names = updatedList.map((u) => `${u.displayName} v${u.version}`).join('、');
        const partialSuffix =
          partialErrors.length > 0 ? `；部分失败：${partialErrors.join('；')}` : '';
        setStatusMsg(
          anyCurrentlyLoaded
            ? `已更新 ${names}（刷新侧栏后加载新版脚本）${partialSuffix}`
            : `已更新托管扩展：${names}${partialSuffix}`,
        );
      }
    } catch (err) {
      setStatusMsg(`更新托管扩展失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function updateManagedExtension(id: string): Promise<void> {
    await applyManagedExtensionUpdate({ id });
  }

  async function updateAllManagedExtensions(): Promise<void> {
    await applyManagedExtensionUpdate({ all: true });
  }

  async function deleteManagedExtension(id: string) {
    const app = appRef.current;
    if (!app) return;
    try {
      clearManagedExtAttempted(id);
      disposeManagedExtGraphs(id);
      removeManagedExtStyleTags(id);
      const res = await callAppTool(app, 'story_app_managed_extension', { action: 'delete', id });
      const sc = res?.structuredContent as { ok?: boolean; extensions?: ManagedExtensionInfo[] } | undefined;
      if (!res?.isError && sc?.extensions) {
        setData((prev) => (prev ? { ...prev, managedExtensions: sc.extensions } : prev));
        setManagedExtErrors((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setManagedExtUpdateChecks((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setStatusMsg(`已移除托管扩展 ${id}（刷新侧栏后完全卸载）`);
      }
    } catch (err) {
      setStatusMsg(`移除托管扩展失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    loadedManagedExtIds, managedExtErrors, managedExtUpdateChecks, setManagedExtErrors,
    importManagedExtensions, installManagedExtensionFromUrl, checkManagedExtensionUpdates,
    updateManagedExtension, updateAllManagedExtensions, deleteManagedExtension,
  };
}
