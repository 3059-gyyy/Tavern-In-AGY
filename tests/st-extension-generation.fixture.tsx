import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@modelcontextprotocol/ext-apps';
import { AppView } from '../src/ui/App';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const context = () => (window as any).SillyTavern.getContext();
const input = () => document.getElementById('send_textarea') as HTMLTextAreaElement;
const helper = () => document.querySelector<HTMLIFrameElement>('iframe[title="MVU Zod Background Sandbox"]')?.contentWindow as any;
let client: any;
let boot: any;
let mode = '';
let release: () => void;
let state: any;
const extension = `
  import { setExtensionPrompt, extension_prompt_types, chat } from '../../../../script.js';
  import { getContext } from '../../../../scripts/extensions.js';
  const p = window.generationProbe;
  const ctx = getContext();
  const on = (name, fn) => ctx.eventSource.on(ctx.eventTypes[name], fn);
  on('APP_READY', () => { p.ready = true; });
  on('GENERATION_STARTED', async (type, options, dryRun) => {
    p.events.push(type);
    if (dryRun || !options.signal) p.badOptions = true;
    await Promise.resolve();
    setExtensionPrompt('test', 'native {{char}}', extension_prompt_types.IN_CHAT, 1, true, 2);
  });
  on('MESSAGE_SENT', id => { p.events.push('user' + id); p.sentRow = chat[id]?.mes; });
  on('CHAT_CHANGED', () => { p.switchedRow = chat[0]?.mes; });
  on('CHAT_COMPLETION_PROMPT_READY', payload => {
    p.events.push('prompt');
    p.chat = structuredClone(payload.chat);
    payload.chat.push({role:'system',content:'from-prompt'});
  });
  on('CHAT_COMPLETION_SETTINGS_READY', request => {
    p.events.push('settings');
    request.messages = structuredClone(request.messages);
  });
  on('MESSAGE_RECEIVED', (id, type) => {
    p.events.push('reply' + id + type);
    p.receivedRow = chat[id]?.mes;
  });
  on('GENERATION_ENDED', length => p.events.push('end' + length));
  on('GENERATION_STOPPED', () => p.events.push('stopped'));
  window.probeInterceptor = (chat, size, abort, type) => {
    p.events.push('intercept');
    if (p.abort) return abort(true);
    chat.push({role:'system',content:'from-interceptor'});
  };
`;
const activeHelper = `
  window.starts = 0;
  eventOn(tavern_events.GENERATION_STARTED, () => {
    window.starts++;
    injectPrompts([{id:'local',content:'from-helper'}]);
  });`;

Object.assign(App.prototype, {
  async connect() { client = this; }, async close() {}, getHostCapabilities() { return { message: {} }; },
  getHostContext() { return {}; }, async sendSizeChanged() {},
  async sendMessage(message: any) {
    state.sends.push(message.content[0].text);
    return { isError: mode === 'failure' };
  },
  async callServerTool(req: any) {
    const { action, params } = req.arguments;
    let result = boot;
    if (action === 'story_app_get_extension_settings') {
      if (mode === 'cold') await wait(750);
      result = { settings: {} };
    }
    if (action === 'story_app_get_card_frontend') result = {
      cardId: 'A', cardName: 'Test', customExtensions: {}, charData: { name: 'Test' },
      helperScripts: boot.cards[0].helperScripts, htmlTemplates: [], worldbooks: [], worldbookNames: [],
    };
    if (action === 'story_app_managed_extension') result = {
      ok: true, entryJsFile: 'index.js', modules: { 'index.js': extension },
    };
    if (action === 'story_app_stage_director_input') {
      state.stages.push(params);
      if (mode === 'switch' || mode === 'cancel') await new Promise<void>(resolve => { release = resolve; });
      result = { ok: true, nextTurnIndex: 1 };
    }
    if (action === 'story_app_cancel_submission') {
      state.cancels.push(params.submissionId);
      result = { canceled: true };
    }
    return { structuredContent: result };
  },
});
function check(value: unknown, label: string) {
  if (!value) throw Error(mode + ': ' + label + ' ' + JSON.stringify(state) + ' ' + document.body.innerText.slice(-300));
}
async function until(test: () => unknown) {
  for (let i = 0; i < 160; ++i) { if (test()) return; await wait(25); }
  check(false, 'timeout ' + String(test));
}

async function scenario(name: string) {
  mode = name;
  (window as any).generationProbe = state = { events: [], stages: [], sends: [], cancels: [], abort: mode === 'abort' };
  const scripts = ['empty', 'both', 'legacy'].includes(mode) ? [{
    id: 'example', name: 'example', enabled: true, content: (mode !== 'empty' ? activeHelper : '') + 'window.loadedProbe=true;',
  }] : [];
  const directorMode = mode === 'both';
  boot = {
    config: { enabled: true, directorMode, activeCardId: 'A', userName: 'User', allowHostDomHelperMount: true },
    cards: [{ id: 'A', name: 'Test', hasFrontendHtml: true, hasHelperScripts: !!scripts.length, helperScripts: scripts, firstMessage: 'Start' }],
    sessionState: { affection: 0, inventory: [] }, latestOptions: [], presets: [], lorebooks: [], storyTurns: [],
    statData: {}, activeChatSlot: 'slot', activeDisplayRegexScripts: [],
    managedExtensions: mode === 'legacy' ? [] : [{ id: 'probe', enabled: true, version: '1.0.0', jsFile: 'index.js',
      generateInterceptor: 'probeInterceptor', sizeBytes: 100, displayName: 'Probe' }],
  };
  const root = createRoot(document.getElementById('root')!);
  root.render(<AppView />);
  await until(() => (state.ready || mode === 'legacy' || mode === 'cold') && input() && (!scripts.length || helper()?.loadedProbe));
  await wait(125);
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), 'probe');
  input().dispatchEvent(new Event('input', { bubbles: true }));
  await wait(65);
  document.getElementById('send_but')!.click();
  if (mode === 'abort') {
    await until(() => state.events.includes('stopped') && input()?.value === 'probe');
    check(!state.stages.length && !state.sends.length, 'aborted send escaped');
  } else {
    await until(() => state.stages.length || state.sends.length);
    check(state.stages.length === 1, 'sent without waiting for extension activation');
    const stage = state.stages[0];
    check(stage.expected.cardId === 'A' && stage.expected.chatSlot === 'slot' && stage.expected.turnId === null, 'wrong scope');
    if (mode === 'switch' || mode === 'cancel') {
      if (mode === 'switch') {
        boot = { ...boot, activeChatSlot: 'different' };
        await client.ontoolresult({ structuredContent: boot });
        await until(() => context().chatId === 'different');
        check(!Object.keys(context().extensionPrompts).length, 'native prompt crossed chat');
      } else {
        const cancel = () => Array.from(document.querySelectorAll('button')).find(b => b.textContent === '取消等待并恢复输入');
        await until(cancel);
        cancel()!.click();
      }
      release();
    }
    if (mode === 'legacy') {
      await until(() => state.sends.length);
      check(stage.injectedPrompts.length === 1 && stage.injectedPrompts[0].content === 'from-helper' &&
        !stage.injectedPrompts[0].native && helper().starts === 1 && state.sends[0] === 'probe', 'legacy helper changed');
    } else if (mode === 'switchAfterSend') {
      await until(() => state.sends.length);
      boot = { ...boot, config: { ...boot.config, activeCardId: 'B' }, cards: [{ id: 'B', name: 'Other', firstMessage: 'New greeting' }] };
      await client.ontoolresult({ structuredContent: boot });
      await until(() => state.cancels.length);
      await until(() => state.switchedRow === 'New greeting');
      check(state.cancels[0] === stage.submissionId && !Object.keys(context().extensionPrompts).length &&
        !state.events.includes('end3'), 'pending turn crossed card');
    } else if (['switch', 'cancel', 'failure'].includes(mode)) {
      await until(() => state.cancels.length);
      check(state.sends.length === (mode === 'failure' ? 1 : 0) && state.cancels[0] === stage.submissionId, 'stale stage');
      if (mode !== 'switch') await until(() => input()?.value === 'probe');
      else check(!input()?.value, 'draft crossed chat');
    } else {
      await until(() => state.sends.length);
      check(!state.badOptions && state.events.join() === 'normal,user1,intercept,prompt,settings', 'dispatch order');
      check(state.chat.map((m: any) => m.content).join() === 'Start,probe,from-interceptor', 'request messages');
      const expected = ['native Test', 'from-interceptor', 'from-prompt'];
      if (mode === 'both') {
        check(helper().starts === 1, 'duplicate iframe events');
        expected.push('from-helper');
      }
      check(stage.injectedPrompts.map((p: any) => p.content).sort().join() === expected.sort().join(), 'prompt count');
      check(state.stages.length === 1 && state.sends.length === 1 && stage.text === 'probe' &&
        (directorMode ? state.sends[0].includes(stage.submissionId) : stage.promptsOnly && state.sends[0] === 'probe'), 'delivery');
      const committedTurn = { index: 1, turnId: 'new', userMessage: 'probe', narrative: 'answer' };
      await client.ontoolresult({ structuredContent: { delta: true, committedTurn } });
      await until(() => state.events.includes('end3'));
      check(state.sentRow === 'probe' && state.receivedRow === 'answer', 'imported chat is stale at message events');
      await client.ontoolresult({ structuredContent: { delta: true, committedTurn } });
      await wait(50);
      check(state.events.slice(5).join() === 'reply2normal,end3' && context().chat.at(-1).mes === 'answer', 'commit events');
    }
  }
  root.unmount();
  await wait(35);
}
async function run() {
  for (const name of ['cold', 'none', 'empty', 'both', 'legacy', 'abort', 'cancel', 'switch', 'switchAfterSend', 'failure']) await scenario(name);
}
const report = (body: string) => fetch('/result', { method: 'POST', body });
run().then(() => report('ok'), error => report(String(error)));
