import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@modelcontextprotocol/ext-apps';
import { AppView } from '../src/ui/App';

// 运行真实侧栏和 window.fetch 适配器，只有 AGY 通道使用合成回执。
const boot = {
  config: { enabled: true, activeCardId: 'pilot', userName: 'User' },
  cards: [{ id: 'pilot', name: 'Pilot', firstMessage: 'Hello' }],
  sessionState: { affection: 0 }, latestOptions: [], presets: [], lorebooks: [],
  storyTurns: [{ index: 1, turnId: 't1', userMessage: 'in', narrative: 'before', createdAt: new Date().toISOString() }],
  statData: {}, activeChatSlot: 'default', storyRevision: 'rev1', scopedVariables: { chat: {} },
};
let saved: Record<string, unknown> = { initial: true };
let writes = 0;
let client: any;
const second = { ...boot.storyTurns[0], index: 2, turnId: 't2', narrative: 'next' };
Object.assign(App.prototype, {
  async connect() { client = this; }, async close() {}, getHostCapabilities() { return { message: {} }; },
  getHostContext() { return {}; }, async sendSizeChanged() {},
  async callServerTool(req: { arguments: { action: string; params: any } }) {
    const { action, params } = req.arguments;
    if (action === 'story_app_get_extension_settings') return { structuredContent: { settings: { ...saved } } };
    if (action === 'story_app_save_extension_settings') {
      const patch = JSON.parse(params.jsonText);
      if (patch.fail) return { isError: true };
      saved = params.replace ? patch : { ...saved, ...patch };
      writes++;
      return { structuredContent: { ok: true } };
    }
    if (action === 'story_app_edit_turn') {
      if (params.turnId === 't2' && params.expected?.revision === 'rev3') {
        return { structuredContent: { ...boot, saved: true, storyRevision: 'rev4',
          storyTurns: [boot.storyTurns[0], { ...second, narrative: params.narrative }] } };
      }
      if (params.expected?.revision !== 'rev1' || params.turnId !== 't1') return { isError: true };
      return { structuredContent: { ...boot, saved: true, storyRevision: 'rev2',
        storyTurns: [{ ...boot.storyTurns[0], narrative: params.narrative }] } };
    }
    if (action === 'story_app_set_chat_variables') return { structuredContent: { saved: true } };
    return { structuredContent: boot };
  },
});
const check = (value: unknown, why: string) => { if (!value) throw Error(why); };
const api = (route: string, body = {}) => fetch('/api/' + route, { method: 'POST', body: JSON.stringify(body) });
const read = async () => (await api('chats/get')).json();
const context = () => (window as any).SillyTavern?.getContext();
async function until(test: () => boolean) {
  for (let i = 0; i < 150; ++i) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw Error('timeout: ' + String(test));
}

async function run() {
  createRoot(document.getElementById('root')!).render(<AppView />);
  await until(() => context()?.extensionSettings.initial && context().chat.at(-1)?.mes === 'before');
  const settings = context().extensionSettings;
  settings.direct = 'old path';
  context().saveSettingsDebounced();
  check((await api('settings/save', { extension_settings: { rest: 'new path' } })).ok, 'REST save failed');
  await until(() => writes >= 2);
  check(saved.rest === 'new path' && saved.direct === 'old path' && saved.initial, 'debounce lost settings');
  check(context().extensionSettings === settings && settings.rest === 'new path', 'settings reference replaced');
  check(!(await api('settings/save', { extension_settings: { fail: true } })).ok && !settings.fail, 'false receipt');
  const chat = await read();
  chat.at(-1).mes = 'after';
  check((await api('chats/save', { chat })).ok, 'message was not saved');
  const next = await read();
  check(next.at(-1).mes === 'after' && context().chat.at(-1).mes === 'after', 'stale chat after save');
  next[0].chat_metadata.variables = { note: 'persisted' };
  check((await api('chats/save', { chat: next })).ok, 'metadata save failed');
  check(context().chatMetadata.variables.note === 'persisted', 'chat variables not published');
  const rows = context().chat;
  rows.at(-1).pluginCallback = () => 'ignore';
  const beforeReorder = await read();
  beforeReorder.at(-1).mes = 'wrong turn';
  [rows[1], rows[2]] = [rows[2], rows[1]];
  check((await api('chats/save', { chat: beforeReorder })).status === 409, 'reordered buffer writable');
  check(writes === 2, 'chat save triggered a settings write');
  const delta = { delta: true, committedTurn: second, storyRevision: 'rev3',
    storyScope: { cardId: 'pilot', chatSlot: 'default', previousRevision: 'rev2' } };
  await client.ontoolresult({ structuredContent: delta });
  await until(() => context().chat.at(-1).mes === 'next');
  const updated = await read();
  updated.at(-1).mes = 'edited immediately';
  check((await api('chats/save', { chat: updated })).ok, 'commit left an expired chat revision');
  let seen: unknown;
  const oldContext = context();
  context().eventSource.on(context().eventTypes.CHAT_CHANGED, () => { seen = context().chatMetadata.variables.note; });
  await client.ontoolresult({ structuredContent: {
    ...boot, activeChatSlot: 'new', storyRevision: 'other', scopedVariables: { chat: { note: 'new slot' } },
  } });
  await until(() => context().chatId === 'new' && seen !== undefined);
  check(seen === 'new slot', 'CHAT_CHANGED received variables from old slot: ' + seen);
  try {
    oldContext.replaceChatVariables({ note: 'late' }, { cardId: 'pilot', chatSlot: 'default' });
  } catch { /* 旧档写入应被拒绝 */ }
  window.postMessage({ type: 'tavern:updateScopedVars', scope: 'chat', data: { note: 'delayed frame' },
    target: { cardId: 'pilot', chatSlot: 'default' } }, '*');
  await client.ontoolresult({ structuredContent: delta });
  await new Promise(resolve => setTimeout(resolve, 70));
  check(context().chat.at(-1).mes === 'before', 'late old delta inserted a turn into the current chat');
  check(context().chatMetadata.variables.note === 'new slot', 'old chat variables landed in the new slot');
}
const report = (body: string) => fetch('/result', { method: 'POST', body });
run().then(() => report('ok'), error => report(String(error)));
