import React from 'react';
import type { BootstrapData } from '../app-model';

export type SettingsTab = 'overview' | 'appearance' | 'text' | 'runtime' | 'extensions' | 'connect' | 'about';

interface SettingsTabsProps {
  stateSubTab: SettingsTab;
  setStateSubTab: (tab: SettingsTab) => void;
  companionMode: boolean;
  hostMountEnabled: boolean;
  config: Pick<BootstrapData['config'], 'sensitiveWordFilter' | 'promptPadding' | 'imBridge'>;
}

export function SettingsTabs({
  stateSubTab, setStateSubTab, companionMode, hostMountEnabled, config,
}: SettingsTabsProps) {
  return (
    <div className="card-box" style={{ padding: '8px 10px' }}>
      <div className="row-actions" style={{ gap: 6, flexWrap: 'wrap' }}>
        <button
          className={`btn btn-xs ${stateSubTab === 'overview' ? 'btn-primary' : ''}`}
          onClick={() => setStateSubTab('overview')}
        >
          📊 状态总览
        </button>
        <button
          className={`btn btn-xs ${stateSubTab === 'appearance' ? 'btn-primary' : ''}`}
          onClick={() => setStateSubTab('appearance')}
        >
          🎨 外观与阅读
        </button>
        <button
          className={`btn btn-xs ${stateSubTab === 'text' ? 'btn-primary' : ''}`}
          onClick={() => setStateSubTab('text')}
        >
          🧹 文本处理{config.sensitiveWordFilter?.enabled || config.promptPadding?.enabled ? ' ●' : ''}
        </button>
        <button
          className={`btn btn-xs ${stateSubTab === 'runtime' ? 'btn-primary' : ''}`}
          onClick={() => setStateSubTab('runtime')}
        >
          🧠 运行与存档
        </button>
        {!companionMode && (
          <button
            className={`btn btn-xs ${stateSubTab === 'extensions' ? 'btn-primary' : ''}`}
            onClick={() => setStateSubTab('extensions')}
          >
            🧩 扩展与插件{hostMountEnabled ? ' ●' : ''}
          </button>
        )}
        <button
          className={`btn btn-xs ${stateSubTab === 'connect' ? 'btn-primary' : ''}`}
          onClick={() => setStateSubTab('connect')}
        >
          🔌 外部连接{config.imBridge?.enabled ? ' ●' : ''}
        </button>
        {!companionMode && (
          <button
            className={`btn btn-xs ${stateSubTab === 'about' ? 'btn-primary' : ''}`}
            onClick={() => setStateSubTab('about')}
          >
            🔄 关于与更新
          </button>
        )}
      </div>
    </div>
  );
}
