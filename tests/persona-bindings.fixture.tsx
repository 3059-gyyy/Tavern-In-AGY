import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { UserPersonas, type PersonaSnapshot } from '../src/ui/UserPersonas';
import type { UserPersonaChange } from '../src/core/types';
import styles from '../src/ui/styles.css?inline';
import mobile from '../src/ui/companion-mobile.css?inline';

const root = createRoot(document.getElementById('root')!);
const cards = [{ id: 'a', name: '远行' }, { id: 'b', name: '故乡' }];
const profiles = [
  { id: 'p', name: '旅人', description: '' },
  { id: 'q', name: '旧城档案馆的临时代理馆长', description: '记录来往的信件' },
];
const actions: UserPersonaChange[] = [];
let snapshot: PersonaSnapshot = { profiles, activeId: 'p', cardBindings: { b: 'q' }, revision: '1', activeCardId: 'a' };
const request = async (change?: UserPersonaChange, revision?: string) => {
  if (change) {
    if (revision !== snapshot.revision) throw Error('stale revision');
    actions.push(change);
    snapshot = change.type === 'bind'
      ? { ...snapshot, activeId: 'q', cardBindings: { a: 'q', b: 'q' }, revision: '2' }
      : { ...snapshot, cardBindings: { b: 'q' }, revision: '3' };
  }
  return snapshot;
};
const onSnapshot = () => {};
function render(width: number, activeCardId: string | null, pending = false, refresh = 0) {
  flushSync(() => root.render(<div className={width < 400 ? 'app-shell is-companion-web' : 'app-shell'} style={{ width }}>
    <style>{styles + mobile}</style>
    <UserPersonas open cards={cards} activeCardId={activeCardId} request={request} onSnapshot={onSnapshot}
      refresh={refresh} pending={pending} />
  </div>));
}
const profile = () => document.querySelector<HTMLElement>('.persona-list li:last-child');
const button = (label: string) => Array.from(profile()?.querySelectorAll('button') ?? []).find(b => b.textContent === label);
async function until(check: () => unknown) {
  for (let i = 0; i < 150; ++i) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('unexpected persona panel state ' + document.body.innerText);
}

async function run() {
  render(300, 'a', true);
  await until(() => button('绑定当前角色'));
  if (!button('绑定当前角色')!.disabled) throw Error('binding allowed during generation');
  for (const width of [300, 390, 960]) {
    render(width, 'a');
    const row = profile()!;
    const control = button('绑定当前角色')!;
    if (row.scrollWidth > row.clientWidth + 1 || control.getBoundingClientRect().right > row.getBoundingClientRect().right + 1) {
      throw Error('persona actions overflow at ' + width);
    }
  }
  button('绑定当前角色')!.click();
  await until(() => button('解绑') && !button('解绑')!.disabled);
  if (profile()!.getAttribute('aria-current') !== 'true' || !cards.every(card => profile()!.innerText.includes(card.name))) {
    throw Error('bound player or card names missing');
  }
  button('解绑')!.click();
  await until(() => button('绑定当前角色') && !button('绑定当前角色')!.disabled);
  const [bind, unbind] = actions;
  if (actions.length !== 2 || bind.type !== 'bind' || bind.id !== 'q' || bind.cardId !== 'a' ||
      unbind.type !== 'unbind' || unbind.cardId !== 'a') throw Error('wrong persona action');
  // A second client has changed cards. An old snapshot must not enable actions for a different card.
  render(300, 'b');
  await until(() => button('解绑')?.disabled && document.querySelector('[role="status"]'));
  snapshot = { ...snapshot, activeCardId: 'b' };
  render(300, 'b', false, 1);
  await until(() => button('解绑') && !button('解绑')!.disabled);
  snapshot = { ...snapshot, activeCardId: null };
  render(300, null);
  if (button('解绑') || button('绑定当前角色')) throw Error('binding offered without a card');
  root.unmount();
}

const report = (body: string) => fetch('/result', { method: 'POST', body });
run().then(() => report('ok'), error => report(String(error)));
