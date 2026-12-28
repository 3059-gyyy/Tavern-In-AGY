import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '@modelcontextprotocol/ext-apps';
import { AppView } from '../src/ui/App';
import { ReaderToolbar } from '../src/ui/reader/ReaderToolbar';
import styles from '../src/ui/styles.css?inline';
import mobile from '../src/ui/companion-mobile.css?inline';

const boot = {
  config: { enabled: true, activeCardId: 'hero', userName: 'User' },
  cards: [{ id: 'hero', name: 'Test', firstMessage: 'Start' }],
  sessionState: { affection: 0 }, latestOptions: [], presets: [], lorebooks: [], statData: {},
  chatSlots: [{ slotId: 'default', label: '存档 1 · 2轮', storyKey: 'hero', revision: 'v1' }],
  activeChatSlot: 'default', storyRevision: 'v1',
  storyTurns: [1, 2].map(index => ({
    index, turnId: 't' + index, userMessage: 'input ' + index, narrative: 'reply ' + index,
  })),
};
const calls: any[] = [];
const host = {
  async connect() {}, async close() {}, getHostCapabilities() { return { message: {} }; },
  getHostContext() { return {}; }, async sendSizeChanged() {},
  async callServerTool(req: any) {
    const { action, params } = req.arguments;
    if (['story_app_delete_chat_slot', 'story_app_rollback_turn', 'story_app_save_chat_history',
      'story_app_export_chat_history'].includes(action)) calls.push({ action, ...params });
    if (action === 'story_app_save_chat_history') return { structuredContent: { savedPath: 'Downloads/test.jsonl' } };
    if (action === 'story_app_export_chat_history') return { structuredContent: { filename: 'test.jsonl', jsonl: '{"mes":"ok"}' } };
    return { structuredContent: boot };
  },
};
Object.assign(App.prototype, host);

async function until(test: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('timeout: ' + test);
}
const button = (text: string) => [...document.querySelectorAll('button')].find(b => b.textContent === text)!;

async function run() {
  document.head.appendChild(document.createElement('style')).textContent = styles + mobile;
  const root = createRoot(document.getElementById('root')!);
  root.render(<AppView />);
  await until(() => button('清空记录') && button('删除本楼及之后'));
  const picker = () => document.querySelector<HTMLInputElement>('.composer-toolbar input[type=file]')!;
  if (!picker().accept.includes('.jsonl')) throw Error('desktop file filter missing');
  const menu = document.querySelector<HTMLButtonElement>('.composer-toolbar .reader-menu-trigger')!;
  menu.click();
  button('清空记录').click();
  await until(() => document.querySelector('dialog[open]'));
  if (calls.length) throw Error('cleared before confirmation');
  document.querySelector<HTMLButtonElement>('dialog[open] button')!.click();
  await until(() => !document.querySelector('dialog[open]'));
  if (calls.length) throw Error('cancel cleared slot');
  menu.click();
  button('清空记录').click();
  await until(() => button('确认清空记录'));
  button('确认清空记录').click();
  await until(() => calls.length === 1);
  if (calls[0].slotId !== 'default' || calls[0].expectedRevision !== 'v1') throw Error('wrong slot');
  button('删除本楼及之后').click();
  await until(() => button('确认删除本楼及之后'));
  button('确认删除本楼及之后').click();
  await until(() => calls.length === 2);
  if (calls[1].turnId !== 't1' || calls[1].inclusive !== false || calls[1].expected.lastTurnId !== 't2') throw Error('wrong rollback');
  button('导出 ST 记录').click();
  await until(() => document.querySelector('.composer-status')?.textContent?.includes('Downloads/test.jsonl'));
  if (calls[2].action !== 'story_app_save_chat_history') throw Error('wrong desktop export');

  let downloaded = '';
  document.addEventListener('click', event => {
    if (event.target instanceof HTMLAnchorElement) {
      event.preventDefault();
      downloaded = event.target.download;
    }
  }, true);
  root.render(<ReaderToolbar {...{
    data: boot, appRef: { current: host }, hasCard: true, companionMode: true, controls: {}, setStatusMsg() {},
  } as any} />);
  await until(() => picker() && !picker().hasAttribute('accept'));
  button('导出 ST 记录').click();
  await until(() => downloaded === 'test.jsonl');
  if (calls[3].action !== 'story_app_export_chat_history' || calls[3].storyKey !== 'hero') throw Error('wrong mobile export');
}

const report = (body: string) => fetch('/result', { method: 'POST', body });
run().then(() => report('ok'), error => report(String(error)));
