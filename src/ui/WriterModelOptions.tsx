import React from 'react';
import { WRITER_MODEL_NAMES, WRITER_TIERS, resolveDirectorWriterModel, type TavernConfig } from '../core/types';

export function selectedWriterModel(config: Pick<TavernConfig, 'directorSubagentType' | 'writerModel'>) {
  return config.directorSubagentType === 'self' ? 'inherit' : resolveDirectorWriterModel(config.writerModel);
}

export function WriterModelOptions({ current, compact }: { current: string; compact?: boolean }) {
  const labels = ['inherit（默认 · 跟随主窗口）', 'pro（宿主分配）', 'flash（轻量快速）', 'flash_lite（极速低耗）'];
  const custom = !WRITER_TIERS.some(tier => tier === current) && !WRITER_MODEL_NAMES.includes(current);
  return <>
    {WRITER_TIERS.map((tier, i) => (
      <option key={tier} value={tier}>{compact ? (i === 0 ? '写手 · 跟随主窗' : '写手 · ' + tier) : labels[i]}</option>
    ))}
    <optgroup label="指定模型（需宿主支持）">
      {custom && <option value={current}>{current}</option>}
      {WRITER_MODEL_NAMES.map(name => <option key={name} value={name}>{name}</option>)}
    </optgroup>
  </>;
}
