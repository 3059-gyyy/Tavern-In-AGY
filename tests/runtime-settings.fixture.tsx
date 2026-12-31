import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { createDefaultConfig } from '../src/core/types';
import type { AppClient, BootstrapData } from '../src/ui/app-model';
import { RuntimeSettings } from '../src/ui/settings/RuntimeSettings';
import { usePluginUpdate } from '../src/ui/usePluginUpdate';
import styles from '../src/ui/styles.css?inline';
import mobile from '../src/ui/companion-mobile.css?inline';

const root = createRoot(document.getElementById('root')!);
const config = { ...createDefaultConfig(), autoCheckUpdates: false };
const models: unknown[] = [];
const actions = { callTool: async (action: string, params: Record<string, unknown>) => {
  if (action === 'story_app_update_config') models.push(params.writerModel);
  return undefined;
}, setStatusMsg: () => {} };

function checkLayout() {
  for (const width of [300, 390, 960]) {
    for (const companion of [true, false]) {
      flushSync(() => root.render(
        <div className={companion ? 'app-shell is-companion-web' : 'app-shell'} style={{ width }}>
          <style>{styles + mobile}</style>
          <div className="story-prose">正文</div>
          <div className="main-scroll">
            <RuntimeSettings data={{ config, chatSlots: ['default', '2'].map(slotId => ({
              slotId, storyKey: 'hero' + slotId, label: 'LongBranch'.repeat(6) + ' · 100轮',
              turnCount: 100, updatedAt: '', revision: 'v1',
            })) }} activeCard={{ name: '角色' }} actions={actions} pendingSend={false}
              updateFlowLocked={false} writerSwitchLocked={false} handleSelectDirectorSubagent={async () => {}} />
          </div>
        </div>,
      ));
      const scroll = document.querySelector<HTMLElement>('.main-scroll')!;
      const controls = scroll.querySelectorAll('select, .mem-badge');
      const mode = width + '/' + companion;
      const model = scroll.querySelector<HTMLSelectElement>('select[aria-label="写手模型档位"]')!;
      for (const value of ['Gemini Carbon (Low)', 'Gemini Neon (High)', 'Gemini Neon (Extra)', 'pro']) {
        if (model.value !== 'inherit' || !Array.from(model.options).some(o => o.value === value)) {
          throw Error('missing writer choice ' + mode + value);
        }
      }
      const custom = scroll.querySelector<HTMLInputElement>('[aria-label="指定写手模型名称"]')!;
      const panel = custom.closest('details')!;
      panel.open = true;
      const apply = panel.querySelector('button')!;
      models.length = 0;
      model.value = 'Gemini Neon (High)';
      model.dispatchEvent(new Event('change', { bubbles: true }));
      custom.value = 'bad"name';
      apply.click();
      custom.value = ' Gemini 4 Neon (Extra High) ';
      apply.click();
      if (models.join('|') !== 'Gemini Neon (High)|Gemini 4 Neon (Extra High)') {
        throw Error('writer selection failed ' + mode);
      }
      const prose = document.querySelector<HTMLElement>('.story-prose')!;
      const shell = prose.parentElement!;
      shell.style.setProperty('--prose-font-size', '20px');
      shell.style.setProperty('--prose-line-height', '1.9');
      const computed = getComputedStyle(prose);
      if (computed.fontSize !== '20px' || computed.lineHeight !== '38px') throw Error('reader typography ignored ' + mode);
      if (scroll.scrollWidth > scroll.clientWidth || controls.length !== 6) throw Error('settings overflow ' + mode);
      for (const row of scroll.querySelectorAll('.slot-row')) {
        if (row.scrollWidth > row.clientWidth + 1) throw Error('slot name overflow ' + mode);
      }
      for (const control of controls) {
        const description = control.previousElementSibling!.getBoundingClientRect();
        const rect = control.getBoundingClientRect();
        if (description.width < Math.min(width * 0.7, 320) || rect.top < description.bottom || !rect.width) {
          throw Error('cramped setting ' + mode + ' ' + description.width);
        }
      }
    }
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 25));
let hook: ReturnType<typeof usePluginUpdate>;
let statusReads = 0;
let releaseOldRead: () => void;
const oldRead = new Promise<void>(resolve => { releaseOldRead = resolve; });
const app = {
  async callServerTool({ arguments: args }: { arguments: { action: string } }) {
    const reply = (status: string) => ({ structuredContent: { status, version: '1.1.0' } });
    switch (args.action) {
      case 'story_app_check_update': return reply('current');
      case 'story_app_install_update': return reply('preparing');
      case 'story_app_update_status':
        if (++statusReads === 1) return reply('ready');
        if (statusReads === 2) { await oldRead; return reply('idle'); }
        return reply('installing');
      default: return { structuredContent: { items: [] } };
    }
  },
} as unknown as AppClient;

function UpdatePanel() {
  hook = usePluginUpdate({
    appRef: { current: app }, data: { config } as BootstrapData, setData: () => {}, setStatusMsg: () => {},
    companionMode: false, tab: 'state', stateSubTab: 'about', pendingSend: null, uiVersion: '1.0.0',
  });
  return null;
}

async function run() {
  checkLayout();
  flushSync(() => root.render(<UpdatePanel />));
  for (let i = 0; i < 60 && hook.updateInstall.status !== 'ready'; i++) await tick();
  const refresh = hook.refreshUpdateInfo(true);
  await tick();
  if (statusReads !== 2) throw Error('missing reconciliation read');
  await hook.installDownloadedUpdate();
  for (let i = 0; i < 60 && hook.updateInstall.status !== 'installing'; i++) await tick();
  if (!hook.updateFlowLocked) throw Error('install did not lock sending');
  releaseOldRead();
  await refresh;
  await tick();
  if (!hook.updateFlowLocked || hook.updateInstall.status !== 'installing') throw Error('stale read unlocked active install');
}

const report = (body: string) => fetch('/result', { method: 'POST', body });
run().then(() => report('ok'), error => report(String(error)));
