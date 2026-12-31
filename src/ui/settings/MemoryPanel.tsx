import React from 'react';
import { resolveMemoryPluginConfig } from '../../core/memory-engine';
import { TableDatabaseSettings } from '../TableDatabaseSettings';
import { SharedExecutorSettings, PeriodicAnalyzerSettings } from '../PeriodicAnalyzerSettings';
import type { BootstrapData } from '../app-model';
import { createMemoryActions } from './memory-actions';
import { SummarySettings } from './SummarySettings';
import type { SettingsDrafts, SettingsActions } from './useSettingsDrafts';

export type MemoryTab = 'window' | 'table_db' | 'plot_planner';

interface MemoryPanelProps {
  data: Pick<BootstrapData, 'config' | 'storyTurns' | 'analyzerStatus' | 'tableDbStatus'>;
  memorySubTab: MemoryTab;
  setMemorySubTab: (tab: MemoryTab) => void;
  drafts: SettingsDrafts['memory'];
  actions: SettingsActions;
  pendingSend: boolean;
  updateFlowLocked: boolean;
}

export function MemoryPanel({
  data, memorySubTab, setMemorySubTab, drafts, actions, pendingSend, updateFlowLocked,
}: MemoryPanelProps) {
  const memCfg = resolveMemoryPluginConfig(data.config.memoryPlugin);
  const { table, analyzer, executor, refreshTable } = createMemoryActions(actions, pendingSend, updateFlowLocked);
  const tableDbEnabled = Boolean(data.tableDbStatus?.config.enabled);
  const plotActive = Boolean(data.tableDbStatus?.plotPlannerEffectivelyActive);

  return (
    <>
      <div className="card-box" style={{ padding: '8px 10px' }}>
        <div className="row-actions" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button
            className={`btn btn-xs ${memorySubTab === 'window' ? 'btn-primary' : ''}`}
            onClick={() => setMemorySubTab('window')}
          >
            🪟 滑动窗口与摘要{memCfg.enabled ? ' ●' : ''}
          </button>
          <button
            className={`btn btn-xs ${memorySubTab === 'table_db' ? 'btn-primary' : ''}`}
            onClick={() => {
              setMemorySubTab('table_db');
              void refreshTable(true);
            }}
          >
            🗄️ 结构化数据库{tableDbEnabled || data.analyzerStatus?.config?.enabled ? ' ●' : ''}
          </button>
          <button
            className={`btn btn-xs ${memorySubTab === 'plot_planner' ? 'btn-primary' : ''}`}
            onClick={() => {
              setMemorySubTab('plot_planner');
              if (!data.tableDbStatus) void refreshTable(false);
            }}
          >
            🎬 剧情导演（阶段目标）{plotActive ? ' ●' : ''}
          </button>
        </div>
      </div>

      {memorySubTab === 'window' ? (
        <SummarySettings memCfg={memCfg} turns={data.storyTurns ?? []} drafts={drafts} actions={actions} />
      ) : (
        <div style={updateFlowLocked ? { pointerEvents: 'none', opacity: 0.55 } : undefined}>
          <TableDatabaseSettings
            {...table}
            mode={memorySubTab}
            status={data.tableDbStatus}
            afterOverview={memorySubTab === 'table_db'
              ? <PeriodicAnalyzerSettings {...analyzer} status={data.analyzerStatus} />
              : undefined}
            executorSection={memorySubTab === 'table_db'
              ? <SharedExecutorSettings {...executor} status={data.analyzerStatus} />
              : undefined}
          />
        </div>
      )}
    </>
  );
}
