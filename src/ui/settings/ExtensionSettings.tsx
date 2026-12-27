import React from 'react';
import type { ManagedExtensionInfo } from '../../core/types';
import { ManagedExtensionsSettings } from '../ManagedExtensionsSettings';
import { callAppTool } from '../app-rpc';
import type { SettingsActions } from './useSettingsDrafts';

type ExtensionSettingsProps = Omit<React.ComponentProps<typeof ManagedExtensionsSettings>, 'onToggle'> & {
  actions: SettingsActions;
  clearManagedExtAttempted: (id: string) => void;
  removeManagedExtStyleTags: (id: string) => void;
  setManagedExtErrors: React.Dispatch<React.SetStateAction<Record<string, string>>>;
};

export function ExtensionSettings({
  actions, clearManagedExtAttempted, removeManagedExtStyleTags, setManagedExtErrors, ...manager
}: ExtensionSettingsProps) {
  const { appRef, setData, callTool, setStatusMsg } = actions;
  const { hostMountEnabled } = manager;
  return (
    <>
      <div className="card-box">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <strong>🧩 扩展与宿主挂载总开关</strong>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <span className="muted" style={{ fontSize: 12 }}>
              {hostMountEnabled ? '已开启' : '已关闭'}
            </span>
            <label className="st-switch" title="扩展与宿主挂载总开关">
              <input
                type="checkbox"
                checked={hostMountEnabled}
                onChange={e => void callTool('story_app_update_config', { allowHostDomHelperMount: e.currentTarget.checked })}
              />
              <span className="st-slider" />
            </label>
          </div>
        </div>
        <div className="muted" style={{ marginTop: 6, lineHeight: 1.55 }}>
          功能说明：一键控制原生 SillyTavern 前端扩展与角色卡助手脚本的宿主挂载能力（正文下方交互面板、扩展菜单与扩展设置槽）；关闭后将完全停用第三方扩展加载与宿主模块改写。
        </div>
        <div className="muted" style={{ marginTop: 4, lineHeight: 1.55 }}>
          性能提示：开启本开关本身几乎无额外开销；实际内存与帧率占用取决于你启用的扩展数量及扩展自身的复杂度，不需要时可随时一键关闭。
        </div>
      </div>

      <ManagedExtensionsSettings
        {...manager}
        onToggle={async (id, enabled) => {
          const app = appRef.current;
          if (!app) return;
          clearManagedExtAttempted(id);
          if (!enabled) {
            removeManagedExtStyleTags(id);
            setManagedExtErrors((prev) => {
              if (!(id in prev)) return prev;
              const next = { ...prev };
              delete next[id];
              return next;
            });
          }
          const res = await callAppTool(app, 'story_app_managed_extension', {
            action: 'toggle',
            id,
            enabled,
          });
          const sc = res?.structuredContent as { extensions?: ManagedExtensionInfo[] } | undefined;
          if (!res?.isError && sc?.extensions) {
            setData((prev) => (prev ? { ...prev, managedExtensions: sc.extensions } : prev));
            setStatusMsg(enabled ? `已启用托管扩展 ${id}` : `已关闭托管扩展 ${id}（刷新侧栏后完全卸载）`);
          } else {
            const errText = res?.content?.find((c) => c.type === 'text' && 'text' in c)?.text;
            setStatusMsg(errText ? `切换托管扩展失败：${errText}` : '切换托管扩展失败');
          }
        }}
      />
      {hostMountEnabled && (
        <>
          <div id="extensions_settings" />
          <div id="extensions_settings2" />
        </>
      )}
    </>
  );
}
