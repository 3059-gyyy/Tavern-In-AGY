import { createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { MvuZodRuntimeHost, type MvuZodRuntimeHandle } from '../src/ui/MvuZodRuntimeHost';
import { buildHelperScriptsStageHtml, buildSandboxedSrcDoc } from '../src/ui/sandbox-shim';
import type { TavernHelperScript } from '../src/core/types';

async function exercise() {
  let outerBlocked = false;
  try { void top!.document; } catch { outerBlocked = true; }
  if (!outerBlocked) throw Error('expected cross-origin outer window');
  const original = window.fetch;
  const scripts: TavernHelperScript[] = [
    { id: 'basic', name: 'basic', enabled: true, source: 'card', content: `
      window.otherTop = window.top !== window.parent;
      window.addEventListener('replace', () => { parent.helperApi = parent.helperApi; });
    ` },
    { id: 'toolbar', name: 'toolbar', enabled: true, source: 'global', content: `
      // Some helpers scan up to window.top before registering their configuration buttons.
      const root = window.top;
      const menu = root.document.getElementById('extensionsMenu');
      if (root !== parent || root !== top || !menu) throw Error('wrong menu host');
      const button = root.document.createElement('button');
      button.textContent = 'settings';
      button.onclick = () => { menu.dataset.open = 'yes'; };
      menu.appendChild(button);
      root.toolbarApi = { ready: true };
      // The first helper unloads before the second one restores this hook.
      const before = root.fetch;
      const forward = (...args) => before(...args);
      root.fetch = forward;
      root.toolbarAction = () => 'toolbar';
      window.addEventListener('pagehide', () => { if (root.fetch === forward) root.fetch = before; });
      window.addEventListener('pagehide', () => button.remove());
    ` },
    { id: 'nested', name: 'nested', enabled: true, source: 'global', writerAdapter: 'twintail', content: `
      if (!window.otherTop || self !== window || this !== window || globalThis !== window) throw Error('wrong local window');
      if (top !== parent || window.top !== top || window.parent !== parent || parent.parent !== top) throw Error('wrong root');
      if (window.document !== document || window === top) throw Error('wrong document');
      if (getScriptId() !== 'nested' || arguments.length) throw Error('changed script scope');
      window.addEventListener('check', () => { window.received = true; });
      window.dispatchEvent(new Event('check'));
      if (!window.received) throw Error('missing event');
      await new Promise(resolve => window.setTimeout(resolve, 0));
      const previousFetch = top.fetch;
      const hook = () => Promise.resolve(new Response('hooked'));
      top.fetch = hook;
      if (top.fetch !== hook) throw Error('lost function identity');
      window.addEventListener('pagehide', () => { if (top.fetch === hook) top.fetch = previousFetch; });
      top.helperProbe = 0;
      top.addEventListener('check', () => { top.helperProbe++; });
      Object.assign(top, { helperApi: { initialized: true } });
      parent.postMessage('ready', '*');
    ` },
  ];
  const menu = document.createElement('div');
  menu.id = 'extensionsMenu';
  document.body.append(menu);
  const runtime = createRef<MvuZodRuntimeHandle>();
  const root = createRoot(document.getElementById('root')!);
  const initialized = new Promise<void>((resolve, reject) => {
    window.addEventListener('message', event => {
      if (event.data === 'ready') resolve();
      if (event.data?.type === 'tavern:scriptError') reject(Error(event.data.message));
    });
  });
  const loaded = new Promise<void>(resolve => {
    root.render(createElement(MvuZodRuntimeHost, {
      ref: runtime, panelScope: 'test', userName: 'U', storyTurns: [], statData: {}, onUpdateStatData: () => {},
      frontend: { cardId: 'sample', cardName: 'C', helperScripts: scripts, htmlTemplates: [], customExtensions: {} },
      onReadyChange: ready => { if (ready) resolve(); },
    }));
  });
  await Promise.all([loaded, initialized]);
  const stage = document.querySelector('iframe')!;
  if (window.fetch === original || await (await window.fetch('/unused')).text() !== 'hooked') throw Error('fetch not patched');
  const host = window as Window & { helperProbe?: number; helperApi?: object; toolbarAction?: () => string };
  const read = runtime.current!.getScriptHostExport;
  menu.querySelector('button')?.click();
  if (menu.dataset.open !== 'yes' || read('toolbar', 'toolbarApi')) throw Error('unbound toolbar failed');
  if (host.toolbarAction?.() !== 'toolbar') throw Error('toolbar action missing');
  const replacement = () => 'host';
  host.toolbarAction = replacement;
  const api = host.helperApi;
  if (!api || read('nested', 'helperApi') !== api || read('basic', 'helperApi')) throw Error('wrong owner');
  host.helperApi = {};
  if (read('nested', 'helperApi')) throw Error('stale host export');
  host.helperApi = api;
  stage.contentWindow!.dispatchEvent(new Event('replace'));
  if (read('nested', 'helperApi')) throw Error('stale script export');
  window.dispatchEvent(new Event('check'));
  if (host.helperProbe !== 1) throw Error('host listener not invoked');
  stage.contentWindow!.dispatchEvent(new Event('pagehide'));
  await Promise.resolve();
  window.dispatchEvent(new Event('check'));
  if (window.fetch !== original) throw Error('stale fetch hook after unloading two helpers');
  if (host.toolbarAction !== replacement) throw Error('overwrote host replacement on unload');
  if ('helperProbe' in host || 'helperApi' in host || read('nested', 'fetch')) throw Error('missing cleanup');
  if (menu.childElementCount || 'toolbarApi' in host) throw Error('toolbar not removed');
  root.unmount();

  const isolated = document.createElement('iframe');
  isolated.sandbox.add('allow-scripts');
  const result = new Promise<string>(resolve => window.addEventListener('message', event => {
    if (event.source === isolated.contentWindow && typeof event.data === 'string') resolve(event.data);
  }));
  isolated.srcdoc = buildSandboxedSrcDoc(buildHelperScriptsStageHtml([{
    name: 'isolated', useHostWindow: true, content: `
      let blocked = false;
      try { void parent.document; } catch { blocked = true; }
      parent.postMessage(blocked && window.top !== parent ? 'blocked' : 'leak', '*');
    `,
  }]), { widgetId: 'isolated', helperRuntime: true, userName: 'U', charName: 'C', statData: {} });
  document.body.append(isolated);
  if (await result !== 'blocked') throw Error('isolated helper gained parent access');
}

if (parent !== window) {
  exercise().then(() => parent.postMessage('ok', '*'), error => parent.postMessage(String(error), '*'));
} else {
  const sidebar = document.createElement('iframe');
  const url = new URL(location.href);
  url.hostname = 'localhost';
  sidebar.src = url.href;
  window.addEventListener('message', event => {
    if (event.source === sidebar.contentWindow) void fetch('/result', { method: 'POST', body: String(event.data) });
  });
  document.body.append(sidebar);
}
