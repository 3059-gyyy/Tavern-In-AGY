import React, { useCallback, useRef, useState } from 'react';
import { callAppTool } from '../app-rpc';
import {
  CharacterCardLibrary,
  type CardUpdateUiBackup,
  type CardUpdateUiCheckResult,
  type CardUpdateUiConflict,
  type CardUpdateUiState,
} from '../CharacterCardLibrary';
import { unpackCharacterCardPng } from '../png-unpack';
import type { BootstrapData, CardSummary } from '../app-model';
import type { LibraryActions, useScriptLibrary } from './useScriptLibrary';

export function useCardLibrary(appRef: LibraryActions['appRef']) {
  const [cardLibraryEpoch, setCardLibraryEpoch] = useState(0);
  const [cardAvatarRefresh, setCardAvatarRefresh] = useState(0);
  const loadCardAvatars = useCallback(async (ids: string[], signal: AbortSignal) => {
    const app = appRef.current;
    if (!app) return [];
    const response = await callAppTool(app, 'story_app_card_avatars', { ids }, { signal });
    const result = response.structuredContent as { avatars?: Array<{ id: string; dataUrl: string }> } | undefined;
    return response.isError ? [] : result?.avatars ?? [];
  }, []);
  // A player can leave the card tab before a star write returns. Make the
  // reopened shelf wait for that write rather than displaying an old snapshot.
  const favoriteWriteTail = useRef<Promise<void>>(Promise.resolve());
  const requestCardFavorites = useCallback((change?: { id: string; favorite: boolean }, signal?: AbortSignal) => {
    const work = favoriteWriteTail.current.then(async () => {
      signal?.throwIfAborted();
      const app = appRef.current;
      if (!app) throw new Error('插件尚未连接');
      const response = await callAppTool(app, 'story_app_card_favorites', change ? { change } : {}, { signal });
      const data = response.structuredContent as { favoriteIds?: string[] } | undefined;
      if (response.isError || !Array.isArray(data?.favoriteIds)) {
        throw new Error(response.content.find((item) => item.type === 'text')?.text || '无法读取角色卡收藏');
      }
      return data.favoriteIds;
    });
    if (change) favoriteWriteTail.current = work.then(() => undefined, () => undefined);
    return work;
  }, []);
  const [showCardHelperList, setShowCardHelperList] = useState<boolean>(false);
  const [cardUpdaterStates, setCardUpdaterStates] = useState<Record<string, CardUpdateUiState>>({});
  const [checkingAllUpdates, setCheckingAllUpdates] = useState<boolean>(false);
  return {
    cardLibraryEpoch, setCardLibraryEpoch, cardAvatarRefresh, setCardAvatarRefresh,
    loadCardAvatars, requestCardFavorites, showCardHelperList, setShowCardHelperList,
    cardUpdaterStates, setCardUpdaterStates, checkingAllUpdates, setCheckingAllUpdates,
  };
}

interface CardsProps {
  actions: LibraryActions;
  library: ReturnType<typeof useCardLibrary>;
  scripts: ReturnType<typeof useScriptLibrary>;
  data: BootstrapData;
  activeCard: CardSummary | null;
  busy: boolean;
}

export function CardsTab({ actions, library, scripts, data, activeCard, busy }: CardsProps) {
  const { callTool, setStatusMsg, stageUploadText } = actions;
  const {
    cardLibraryEpoch, setCardLibraryEpoch, cardAvatarRefresh, setCardAvatarRefresh,
    loadCardAvatars, requestCardFavorites, showCardHelperList, setShowCardHelperList,
    cardUpdaterStates, setCardUpdaterStates, checkingAllUpdates, setCheckingAllUpdates,
  } = library;
  const { renderRegexManager } = scripts;
  const { appRef } = actions;
  const updatableCards = data.cards.filter((card) => Boolean(card.updaterInfo));

  function extractErrorText(response: { content?: Array<{ type: string; text?: string }> }, fallback: string) {
    return response.content?.find((item) => item.type === 'text')?.text || fallback;
  }

  function patchUpdaterState(id: string, patch: Partial<CardUpdateUiState>) {
    setCardUpdaterStates((prev) => ({
      ...prev,
      [id]: { ...(prev[id] ?? {}), ...patch },
    }));
  }

  async function checkEmbeddedUpdate(id: string, name: string): Promise<CardUpdateUiCheckResult | null> {
    const app = appRef.current;
    if (!app) {
      setStatusMsg('插件尚未连接，无法检查角色卡更新');
      return null;
    }
    patchUpdaterState(id, { checking: true, error: undefined, message: `正在检查「${name}」的更新清单…`, conflicts: undefined });
    try {
      const response = await callAppTool(app, 'story_app_check_card_update', { cardId: id }, { timeout: 60_000 });
      if (response.isError) {
        const error = extractErrorText(response, '检查角色卡更新失败');
        patchUpdaterState(id, { checking: false, error, message: undefined });
        setStatusMsg(`检查「${name}」更新失败: ${error}`);
        return null;
      }
      const result = (response.structuredContent ?? {}) as unknown as CardUpdateUiCheckResult & { backup?: CardUpdateUiBackup };
      const message = !result.supported
        ? '此角色卡不包含受支持的内置更新器。'
        : result.hasUpdate
          ? `检测到可用更新：批次 ${result.currentBuild} → ${result.latestBuild}`
          : `已是最新版（批次 ${result.latestBuild}）`;
      patchUpdaterState(id, {
        checking: false,
        checkResult: result,
        backup: result.backup,
        message,
        error: undefined,
        conflicts: undefined,
      });
      setStatusMsg(`「${name}」${message}`);
      return result;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      patchUpdaterState(id, { checking: false, error, message: undefined });
      setStatusMsg(`检查「${name}」更新失败: ${error}`);
      return null;
    }
  }

  async function checkAllEmbeddedUpdates() {
    if (checkingAllUpdates || updatableCards.length === 0) return;
    setCheckingAllUpdates(true);
    try {
      const availableNames: string[] = [];
      for (const card of updatableCards) {
        const res = await checkEmbeddedUpdate(card.id, card.name);
        if (res?.supported && res.hasUpdate) {
          availableNames.push(`${card.name}（${res.currentBuild} → ${res.latestBuild}）`);
        }
      }
      if (availableNames.length > 0) {
        setStatusMsg(`发现 ${availableNames.length} 张可更新角色卡：${availableNames.join('；')}。请点对应卡片的「更新」查看并安装。`);
      } else {
        setStatusMsg(`已检查 ${updatableCards.length} 张含内置更新器的角色卡，当前均为最新版。`);
      }
    } finally {
      setCheckingAllUpdates(false);
    }
  }

  async function applyEmbeddedUpdate(id: string, name: string, forceOverwriteModified = false) {
    const app = appRef.current;
    if (!app) {
      setStatusMsg('插件尚未连接，无法执行角色卡更新');
      return;
    }
    patchUpdaterState(id, {
      applying: true,
      error: undefined,
      message: forceOverwriteModified ? '正在备份并下载覆盖更新…' : '正在校验、备份并下载更新…',
    });
    setStatusMsg(`正在更新角色卡「${name}」…`);
    try {
      const response = await callAppTool(
        app,
        'story_app_apply_card_update',
        { cardId: id, ...(forceOverwriteModified ? { forceOverwriteModified: true } : {}) },
        { timeout: 120_000 },
      );
      if (response.isError) {
        const error = extractErrorText(response, '应用角色卡更新失败');
        patchUpdaterState(id, { applying: false, error, message: undefined });
        setStatusMsg(`更新「${name}」失败: ${error}`);
        return;
      }
      const sc = (response.structuredContent ?? {}) as {
        ok?: boolean;
        alreadyUpToDate?: boolean;
        needsForce?: boolean;
        conflicts?: CardUpdateUiConflict[];
        fromBuild?: number;
        toBuild?: number;
        embeddedLorebookCount?: number;
        backup?: CardUpdateUiBackup;
      };
      if (sc.ok === false && sc.needsForce) {
        patchUpdaterState(id, {
          applying: false,
          conflicts: sc.conflicts ?? [],
          message: '发现本地改动，尚未覆盖。确认后可点「备份并覆盖更新」。',
          error: undefined,
        });
        setStatusMsg(`「${name}」存在本地修改条目，已暂停等待确认。`);
        return;
      }
      if (sc.alreadyUpToDate) {
        patchUpdaterState(id, {
          applying: false,
          conflicts: undefined,
          backup: sc.backup,
          checkResult: {
            supported: true,
            currentBuild: sc.fromBuild,
            latestBuild: sc.toBuild,
            hasUpdate: false,
          },
          message: `已是最新版（批次 ${sc.toBuild}）`,
          error: undefined,
        });
        setStatusMsg(`「${name}」已是最新版（批次 ${sc.toBuild}）。`);
        return;
      }
      await callTool('story_app_bootstrap', {});
      setCardAvatarRefresh((rev) => rev + 1);
      patchUpdaterState(id, {
        applying: false,
        conflicts: undefined,
        backup: sc.backup,
        checkResult: {
          supported: true,
          currentBuild: sc.toBuild,
          latestBuild: sc.toBuild,
          hasUpdate: false,
        },
        message: `已更新至批次 ${sc.toBuild}${sc.embeddedLorebookCount ? `（内嵌世界书 ${sc.embeddedLorebookCount} 条）` : ''}，原卡已自动备份。`,
        error: undefined,
      });
      setStatusMsg(`已更新角色卡「${name}」：批次 ${sc.fromBuild} → ${sc.toBuild}（聊天记录与存档已保留，已自动备份原卡）`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      patchUpdaterState(id, { applying: false, error, message: undefined });
      setStatusMsg(`更新「${name}」失败: ${error}`);
    }
  }

  async function rollbackEmbeddedUpdate(id: string, name: string) {
    const app = appRef.current;
    if (!app) {
      setStatusMsg('插件尚未连接，无法恢复备份');
      return;
    }
    patchUpdaterState(id, { rollingBack: true, error: undefined, message: '正在恢复上次更新前备份…' });
    try {
      const response = await callAppTool(app, 'story_app_rollback_card_update', { cardId: id }, { timeout: 60_000 });
      if (response.isError) {
        const error = extractErrorText(response, '恢复备份失败');
        patchUpdaterState(id, { rollingBack: false, error, message: undefined });
        setStatusMsg(`恢复「${name}」备份失败: ${error}`);
        return;
      }
      const sc = (response.structuredContent ?? {}) as { restoredBuild?: number };
      await callTool('story_app_bootstrap', {});
      setCardAvatarRefresh((rev) => rev + 1);
      patchUpdaterState(id, {
        rollingBack: false,
        conflicts: undefined,
        backup: { available: false },
        checkResult: undefined,
        message: `已恢复至批次 ${sc.restoredBuild ?? '旧版'}（聊天记录与存档保持不变）。`,
        error: undefined,
      });
      setStatusMsg(`已恢复角色卡「${name}」至更新前备份（批次 ${sc.restoredBuild ?? '旧版'}）。`);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      patchUpdaterState(id, { rollingBack: false, error, message: undefined });
      setStatusMsg(`恢复「${name}」备份失败: ${error}`);
    }
  }
  async function uploadCardFile(file: File, replaceTarget?: { id: string; name: string }) {
    const actionLabel = replaceTarget ? `更新角色卡「${replaceTarget.name}」` : `导入角色卡 ${file.name}`;
    setStatusMsg(`正在解析 ${file.name}...`);
    try {
      const isPng = file.name.toLowerCase().endsWith('.png');
      let jsonText: string;
      let avatarDataUrl: string | undefined;
      if (isPng) {
        const unpacked = await unpackCharacterCardPng(file);
        jsonText = unpacked.jsonText;
        avatarDataUrl = unpacked.avatarDataUrl;
      } else {
        jsonText = await file.text();
        JSON.parse(jsonText);
      }
      const staged = await stageUploadText(jsonText, `角色卡 ${file.name}`);
      if (!staged) return;
      setStatusMsg(`正在保存 ${file.name}...`);
      const ok = await callTool('story_app_import_card', {
        filename: file.name,
        ...staged,
        avatarDataUrl,
        isPng: false,
        setActive: replaceTarget ? false : true,
        ...(replaceTarget ? { replaceCardId: replaceTarget.id } : {}),
      });
      if (ok) {
        if (replaceTarget) {
          setCardAvatarRefresh((rev) => rev + 1);
          setStatusMsg(`已更新角色卡「${replaceTarget.name}」（原聊天记录与存档已保留）`);
        } else {
          setCardLibraryEpoch((rev) => rev + 1);
          setStatusMsg(`已导入并启用角色卡: ${file.name}`);
        }
      }
    } catch (err) {
      setStatusMsg(`${actionLabel}失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleCardUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      await uploadCardFile(file);
    } finally {
      e.target.value = '';
    }
  }

  async function handleCardReplace(id: string, name: string, file: File) {
    await uploadCardFile(file, { id, name });
  }

  return (
    <div className="card-box">
      <div className="row">
        <strong>角色卡库（PNG V2/V3 & JSON）</strong>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {updatableCards.length > 0 && (
            <button
              type="button"
              className="btn"
              disabled={busy || checkingAllUpdates}
              onClick={() => void checkAllEmbeddedUpdates()}
            >
              {checkingAllUpdates ? '检查中…' : '检查卡更新'}
            </button>
          )}
          <label className="btn btn-primary">
            + 导入
            <input type="file" accept=".png,.json" hidden onChange={handleCardUpload} />
          </label>
        </div>
      </div>
      <div className="muted">
        💡 在对话中发送 <code>/rp</code> 即可绑定单窗口导演模式（也可选择{' '}
        <strong>story-director</strong>
        ），在此一键切卡即刻生效。
      </div>
      <CharacterCardLibrary
        key={cardLibraryEpoch}
        cards={data.cards}
        avatarRefresh={cardAvatarRefresh}
        activeId={data.config.activeCardId}
        activateDisabled={busy}
        deleteDisabled={busy}
        replaceDisabled={busy}
        updaterStates={cardUpdaterStates}
        loadAvatars={loadCardAvatars}
        requestFavorites={requestCardFavorites}
        onSelect={(id) => void callTool('story_app_update_config', { activeCardId: id })}
        onReplace={(id, name, file) => void handleCardReplace(id, name, file)}
        onCheckEmbeddedUpdate={(id, name) => void checkEmbeddedUpdate(id, name)}
        onApplyEmbeddedUpdate={(id, name, force) => void applyEmbeddedUpdate(id, name, force)}
        onRollbackEmbeddedUpdate={(id, name) => void rollbackEmbeddedUpdate(id, name)}
        onDelete={(id) => void callTool('story_app_delete_asset', { kind: 'card', id })}
      />

      {activeCard && renderRegexManager(
        `角色卡正则脚本（${activeCard.name}）`,
        { scope: 'card', targetId: activeCard.id },
        activeCard.regexRevision,
        activeCard.regexScripts,
      )}

      {activeCard && activeCard.helperScripts && activeCard.helperScripts.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div
            className="section-header"
            onClick={() => setShowCardHelperList((v) => !v)}
          >
            <span>
              {showCardHelperList ? '▾' : '▸'} 角色卡助手脚本（{activeCard.name}）
            </span>
            <span className="muted">
              {activeCard.helperScripts.filter((s) => s.enabled).length}/{activeCard.helperScripts.length}
            </span>
          </div>
          {showCardHelperList && (
            <div className="st-prompt-list">
              {activeCard.helperScripts.map((s) => (
                <div
                  key={s.index}
                  className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                >
                  <div className="st-prompt-left">
                    <span className="st-star">⚙</span>
                    <span className="st-prompt-name" title={s.name}>
                      {s.name}
                    </span>
                    <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                  </div>
                  <div className="st-prompt-right">
                    <label className="st-switch">
                      <input
                        type="checkbox"
                        checked={s.enabled}
                        onChange={(e) =>
                          callTool('story_app_toggle_card_helper', {
                            cardId: activeCard.id,
                            index: s.index,
                            enabled: e.target.checked,
                          })
                        }
                      />
                      <span className="st-slider" />
                    </label>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
