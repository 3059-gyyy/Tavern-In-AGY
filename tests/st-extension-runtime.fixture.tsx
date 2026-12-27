import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@modelcontextprotocol/ext-apps';
import { AppView } from '../src/ui/App';

const state = { log: [] as string[], actions: 0, calls: 0, events: 0, disabled: 0 };
(window as any).probe = state;
const entries: Record<string, string> = {
  legacy: `
    import { eventSource, event_types } from '../../../../script.js';
    const p = window.probe;
    p.log.push('legacy');
    eventSource.on(event_types.APP_INITIALIZED, () => p.log.push('initialized'));
    eventSource.on(event_types.APP_READY, async () => {
      await Promise.resolve();
      p.log.push('ready');
    });
    export function init() { throw Error('undeclared init must not run'); }
  `,
  modern: `
    import { getContext } from '../../../../scripts/extensions.js';
    import { SlashCommandParser } from '../../../../scripts/slash-commands/SlashCommandParser.js';
    import { SlashCommand } from '../../../../scripts/slash-commands/SlashCommand.js';
    const p = window.probe;
    p.log.push('modern entry');
    export async function activate() {
      await new Promise(r => setTimeout(r, 20));
      const ctx = getContext();
      if (ctx.extensionSettings.saved !== 42) throw Error('settings still loading');
      p.log.push('modern active');
      ctx.eventSource.on(ctx.eventTypes.APP_READY, () => {
        p.log.push('modern ready');
        const el = document.createElement('button');
        el.id = 'probe-action';
        el.onclick = () => {
          p.actions++;
          ctx.extensionSettings.clicks = p.actions;
          ctx.saveSettingsDebounced();
        };
        document.getElementById('extensions_settings').appendChild(el);
        document.getElementById('extensions_settings2').appendChild(document.createTextNode('probe'));
      });
      ctx.eventSource.on('probe-event', () => p.events++);
      SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'probe', aliases: ['pp'], callback: (args, value) => {
          p.calls++;
          return args.tag + '-' + value;
        }
      }));
      ctx.registerFunctionTool({ name: 'probe-tool' });
    }
    export function stop() { p.disabled++; }
  `,
  broken: `
    const ctx = SillyTavern.getContext();
    ctx.eventSource.on('probe-event', () => window.probe.log.push('leak'));
    ctx.registerSlashCommand('failed-command', () => 'leak');
    const el = document.createElement('div');
    el.id = 'failed-control';
    document.getElementById('extensions_settings').appendChild(el);
    throw Error('deliberate activation failure');
  `,
};
const manifest = (id: string, loadingOrder: number) => ({
  id, displayName: id, version: '1.0.0', jsFile: 'index.js', sizeBytes: 100, enabled: true, loadingOrder,
});
let extensions = [
  { ...manifest('modern', 2), hooks: { activate: 'activate', disable: 'stop' }, dependencies: ['third-party/legacy'] },
  manifest('broken', 1), manifest('legacy', 3), { ...manifest('blocked', 0), dependencies: ['absent'] },
];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const reads: string[] = [];
let settings = { saved: 42, clicks: 0 };
let settingsReads = 0;
Object.assign(App.prototype, {
  async connect() {}, async close() {}, getHostCapabilities() { return { message: {} }; },
  getHostContext() { return {}; }, async sendSizeChanged() {},
  async callServerTool(req: { arguments: { action: string; params: any } }) {
    const { action, params } = req.arguments;
    if (action === 'story_app_get_extension_settings') {
      // A transient IPC failure must not activate a plugin with empty defaults.
      if (++settingsReads === 1) return { isError: true };
      await wait(240);
      return { structuredContent: { settings: { ...settings } } };
    }
    if (action === 'story_app_save_extension_settings') {
      settings = JSON.parse(params.jsonText);
      return { structuredContent: { ok: true } };
    }
    if (action === 'story_app_managed_extension') {
      if (params.action === 'toggle') {
        extensions = extensions.map(item => item.id === params.id ? { ...item, enabled: params.enabled } : item);
        return { structuredContent: { ok: true, extensions } };
      }
      reads.push(params.id);
      return { structuredContent: { ok: true, entryJsFile: 'index.js', modules: { 'index.js': entries[params.id] },
        css: '.test-only-' + params.id + ' { color: red; }' } };
    }
    return { structuredContent: {
      config: { enabled: true, activeCardId: 'fixture', userName: 'User' }, activeChatSlot: 'default',
      cards: [{ id: 'fixture', name: 'Fixture', firstMessage: 'Start' }],
      sessionState: { affection: 0, inventory: [] }, latestOptions: [], presets: [], lorebooks: [], storyTurns: [], statData: {},
      managedExtensions: extensions,
    } };
  },
});
const get = (id: string) => document.getElementById(id);
const context = () => (window as any).SillyTavern.getContext();
function check(value: unknown, label: string) {
  if (!value) throw Error(label + ' ' + JSON.stringify({ state, reads }) + ' ' + document.body.innerText.slice(-500));
}
async function until(test: () => unknown) {
  for (let i = 0; i < 150; ++i) { if (test()) return; await wait(35); }
  check(false, String(test));
}
async function tab(text: string) {
  const button = () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(text));
  await until(button);
  button()!.click();
  await wait(40);
}
async function toggle(name: string) {
  const input = () => document.querySelector<HTMLInputElement>('input[aria-label="启用 ' + name + '"]');
  await until(() => input() && !input()!.disabled);
  input()!.click();
}

async function run() {
  const container = document.getElementById('root')!;
  const first = createRoot(container);
  first.render(<AppView />);
  await until(() => state.log.includes('ready'));
  await until(() => get('probe-action'));
  const button = get('probe-action')!;
  const slot = get('extensions_settings2')!;
  check(!button.getClientRects().length && get('send_textarea'), 'not a cold start on the reader');
  check(state.log.join(',') === 'legacy,modern entry,modern active,initialized,ready,modern ready', 'startup order');
  check(!reads.includes('blocked') && !get('failed-control') && !context().SlashCommandParser.commands['failed-command'], 'failed extension leaked');
  for (let i = 0; i < 2; ++i) {
    await tab('设置');
    await tab('扩展与插件');
    check(get('probe-action') === button && get('extensions_settings2') === slot && button.getClientRects().length, 'lost controls');
    check(document.querySelector('[data-state="missing"]') && document.querySelector('[data-state="failed"]'), 'missing statuses');
    button.click();
    await tab('正文');
  }
  check(state.actions === 2 && reads.filter(id => id === 'legacy').length === 1, 'duplicate handlers');
  await until(() => settings.clicks === 2);
  const result = await context().executeSlashCommandsWithOptions('/pp tag=ok text');
  check(result.pipe === 'ok-text' && state.calls === 1, 'missing command');
  await context().eventSource.emit('probe-event');
  await tab('设置');
  await tab('扩展与插件');
  await toggle('modern');
  await until(() => state.disabled && !get('probe-action'));
  await context().eventSource.emit('probe-event');
  check(state.events === 1 && !state.log.includes('leak') && !slot.textContent, 'unload left controls or events');
  check(!context().SlashCommandParser.commands.pp && !context().ToolManager.tools.length, 'unload left a command or tool');
  check(!document.querySelector('style[data-tavern-managed-ext="modern"]'), 'unload left a style');
  await toggle('modern');
  await until(() => get('probe-action'));
  await context().eventSource.emit('probe-event');
  await context().executeSlashCommandsWithOptions('/probe tag=ok again');
  check(state.events === 2 && state.calls === 2 && state.disabled === 1, 'reactivation duplicated callbacks');
  check(state.log.filter(item => item === 'ready').length === 1 && state.log.filter(item => item === 'modern ready').length === 2,
    'ready replayed to the wrong subscribers');
  await toggle('legacy');
  await until(() => document.querySelector('[data-state="reload"]'));
  check(!get('probe-action'), 'dependency stayed active');
  await toggle('legacy');
  await wait(70);
  check(reads.filter(id => id === 'legacy').length === 1, 'legacy code ran twice in the same document');
  const previous = context().SlashCommandParser;
  first.unmount();
  const reopened = createRoot(container);
  reopened.render(<AppView />);
  await until(() => get('probe-action'));
  check(previous !== context().SlashCommandParser && context().SlashCommandParser === (window as any).SlashCommandParser,
    'global registry stayed bound to the previous sidebar');
  check(context().extensionSettings.clicks === 2, 'settings lost across restart');
  await context().executeSlashCommandsWithOptions('/pp tag=ok after-restart');
  check(state.calls === 3, 'command did not execute once after restart');
  reopened.unmount();
}
const report = (body: string) => fetch('/result', { method: 'POST', body });
run().then(() => report('ok'), error => report(String(error)));
