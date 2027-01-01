/**
 * Copyright 2026 FACK-ANTHROPEEC
 * Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 *
 * Added by 3059-gyyy (2027):
 * - Tests for WuWa Solaris-3 compatibility: createOrReplaceWorldbook, primary worldbook binding
 *   persistence on cards without embeddedLorebook, live charWorldbookName sync, EjsTemplate alias,
 *   and eventOff / getCurrentCharacterId helper aliases.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TavernStorage } from '../src/core/storage.js';
import { scanLorebooks } from '../src/core/lorebook-engine.js';
import {
  normalizeSandboxEntryToLorebookEntry,
  serializeWorldbookEntryForSandbox,
} from '../src/agy/mcp/worldbook-codec.js';
import { buildSandboxedSrcDoc } from '../src/ui/sandbox-shim.js';
import { routeAppToolCalls } from './helpers/mcp-client.js';

describe('WuWa Solaris-3 worldbook & EJS compat', () => {
  it('exposes createOrReplaceWorldbook, eventOff, getCurrentCharacterId, EjsTemplate, and live charWorldbookName sync in sandbox-shim', async () => {
    const srcDoc = buildSandboxedSrcDoc('<div></div>', {
      widgetId: 'wuwa-test',
      charName: 'WuWa Solaris-3 MVU Edition',
      userName: 'Rover',
      statData: {},
      worldbookNames: [],
      charWorldbookName: null,
    });
    const scriptStart = srcDoc.indexOf('<script>');
    const scriptEnd = srcDoc.indexOf('</script>', scriptStart);
    expect(scriptStart).toBeGreaterThanOrEqual(0);
    const code = srcDoc.slice(scriptStart + '<script>'.length, scriptEnd);

    const posted: Array<Record<string, unknown>> = [];
    const listeners = new Map<string, Array<(event: { data: unknown; source?: unknown }) => void>>();
    const mockParent = {
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg);
        if (msg.type === 'tavern:helperControl' && msg.op === 'worldbookCreate') {
          queueMicrotask(() => {
            for (const fn of listeners.get('message') ?? []) {
              fn({
                source: mockParent,
                data: {
                  type: 'tavern:helperControlResult',
                  requestId: msg.requestId,
                  ok: true,
                  data: {
                    ok: true,
                    created: true,
                    replaced: false,
                    worldbookNames: [String((msg.payload as Record<string, unknown>).name)],
                  },
                },
              });
            }
          });
        }
      },
    };

    const sandbox: Record<string, unknown> = {
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      Promise,
      JSON,
      Object,
      Array,
      Map,
      Set,
      String,
      Number,
      Boolean,
      Math,
      Date,
      RegExp,
      Error,
      TypeError,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      Symbol,
      Proxy,
      Reflect,
      WeakMap,
      WeakSet,
      parent: mockParent,
      top: mockParent,
      location: { href: 'about:srcdoc', origin: 'null', protocol: 'about:', pathname: 'srcdoc' },
      document: {
        readyState: 'complete',
        body: { appendChild() {}, querySelector() { return null; }, querySelectorAll() { return []; }, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } }, dataset: {}, style: {} },
        head: { appendChild() {} },
        documentElement: { style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } },
        createElement() { return { style: {}, setAttribute() {}, getAttribute() { return null; }, appendChild() {}, addEventListener() {}, removeEventListener() {}, classList: { add() {}, remove() {} } }; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getElementById() { return null; },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return true; },
        createEvent() { return { initEvent() {} }; },
      },
      addEventListener(type: string, fn: (event: { data: unknown; source?: unknown }) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type: string, fn: (event: { data: unknown; source?: unknown }) => void) {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter((item) => item !== fn));
      },
      dispatchEvent() { return true; },
      requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);

    const th = sandbox.TavernHelper as Record<string, (...args: unknown[]) => unknown>;
    const st = sandbox.SillyTavern as { getContext: () => { extensionSettings: { EjsTemplate?: { enabled: boolean } } } };

    expect(typeof th.createOrReplaceWorldbook).toBe('function');
    expect(typeof th.createOrReplaceLorebook).toBe('function');
    expect(typeof th.eventOff).toBe('function');
    expect(typeof th.getCurrentCharacterId).toBe('function');
    expect(th.getCurrentCharacterId()).toBe(0);
    expect(sandbox.createOrReplaceWorldbook).toBe(th.createOrReplaceWorldbook);
    expect(sandbox.eventOff).toBe(th.eventRemoveListener);
    expect(st.getContext().extensionSettings.EjsTemplate?.enabled).toBe(true);

    const created = await th.createOrReplaceWorldbook('鸣潮索拉里斯', [
      { name: 'Entry A', keys: ['今汐'], content: 'hello' },
    ]);
    expect(created).toBe(true);
    const controlMsg = posted.find((m) => m.type === 'tavern:helperControl' && m.op === 'worldbookCreate');
    expect(controlMsg).toBeTruthy();
    expect((controlMsg!.payload as Record<string, unknown>).replaceIfExists).toBe(true);

    // Live sync of charWorldbookName via postMessage
    expect((th.getCharWorldbookNames() as { primary: string | null }).primary).toBeNull();
    for (const fn of listeners.get('message') ?? []) {
      fn({
        source: mockParent,
        data: {
          type: 'tavern:worldbookNamesSync',
          worldbookNames: ['鸣潮索拉里斯'],
          charWorldbookName: '鸣潮索拉里斯',
        },
      });
    }
    expect(th.getCharWorldbookNames()).toEqual({ primary: '鸣潮索拉里斯', additional: [] });
  });

  it('supports replaceIfExists in story_app_create_worldbook and persists primary binding on cards without embeddedLorebook', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-wuwa-wb-'));
    const client = new Client({ name: 'wuwa-wb-test', version: '1' });
    const [host, transport] = InMemoryTransport.createLinkedPair();
    let server: (typeof import('../src/agy/mcp-server.js'))['server'] | undefined;
    try {
      vi.resetModules();
      vi.stubEnv('TAVERN_DATA_DIR', dir);
      const storage = new TavernStorage(dir);
      storage.saveCard({
        id: 'wuwa-test-card',
        name: 'WuWa Solaris-3 MVU Edition',
        description: '',
        personality: '',
        scenario: '',
        firstMessage: 'cover',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        customExtensions: { world: '' },
        importedAt: '2027-01-01T00:00:00.000Z',
      });
      storage.saveConfig({ activeCardId: 'wuwa-test-card' });

      ({ server } = await import('../src/agy/mcp-server.js'));
      await server.connect(host);
      await client.connect(transport);
      routeAppToolCalls(client);

      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(7);

      // 1. Create worldbook via replaceIfExists + jsonText
      const createRes = await client.callTool({
        name: 'story_app_create_worldbook',
        arguments: {
          name: '鸣潮索拉里斯世界书',
          replaceIfExists: true,
          jsonText: JSON.stringify([
            { uid: 1, name: '今汐', keys: ['今汐'], content: '今州令尹' },
          ]),
        },
      });
      expect(createRes.isError).not.toBe(true);
      expect(createRes.structuredContent?.created).toBe(true);
      expect(createRes.structuredContent?.entryCount).toBe(1);

      // 2. Replace existing worldbook with updated entries
      const replaceRes = await client.callTool({
        name: 'story_app_create_worldbook',
        arguments: {
          name: '鸣潮索拉里斯世界书',
          replaceIfExists: true,
          jsonText: JSON.stringify([
            { uid: 1, name: '今汐', keys: ['今汐'], content: '今州令尹 v2' },
            { uid: 2, name: '守岸人', keys: ['守岸人'], content: '黑海岸' },
          ]),
        },
      });
      expect(replaceRes.isError).not.toBe(true);
      expect(replaceRes.structuredContent?.created).toBe(false);
      expect(replaceRes.structuredContent?.replaced).toBe(true);
      expect(replaceRes.structuredContent?.entryCount).toBe(2);

      // 3. Rebind primary worldbook -> persists on card.customExtensions.world
      const rebindRes = await client.callTool({
        name: 'story_app_rebind_char_worldbooks',
        arguments: { primary: '鸣潮索拉里斯世界书', additional: [] },
      });
      expect(rebindRes.isError).not.toBe(true);
      expect(rebindRes.structuredContent?.primary).toBe('鸣潮索拉里斯世界书');
      expect(storage.getCard('wuwa-test-card')?.customExtensions?.world).toBe('鸣潮索拉里斯世界书');

      // 4. Reload frontend payload -> charWorldbookName is restored even without embeddedLorebook
      const frontendRes = await client.callTool({
        name: 'story_app_get_card_frontend',
        arguments: { cardId: 'wuwa-test-card' },
      });
      expect(frontendRes.isError).not.toBe(true);
      expect(frontendRes.structuredContent?.charWorldbookName).toBe('鸣潮索拉里斯世界书');
      expect((frontendRes.structuredContent?.worldbookNames as string[])).toContain('鸣潮索拉里斯世界书');
    } finally {
      await client.close();
      await server?.close();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves JS-Slash-Runner V3 recursion, position object, and extra metadata across codec round-trip', () => {
    const normalized = normalizeSandboxEntryToLorebookEntry(
      {
        uid: 0,
        name: '🔧[系统]世界书版本印章',
        enabled: false,
        strategy: {
          type: 'selective',
          keys: ['__wuwa_wb_version_stamp__'],
          keys_secondary: { logic: 'and_any', keys: [] },
          scan_depth: 'same_as_global',
        },
        position: {
          type: 'before_character_definition',
          role: 'system',
          depth: 4,
          order: 0,
        },
        content: '{"versionLabel":"v1230","build":2026123001}',
        recursion: { prevent_incoming: true, prevent_outgoing: true, delay_until: 2 },
        extra: { wuwa_wb_meta: { versionLabel: 'v1230', build: 2026123001 } },
      },
      0,
    );
    expect(normalized.position).toBe('before_char');
    expect(normalized.order).toBe(0);
    expect(normalized.depth).toBe(4);
    expect(normalized.role).toBe('system');
    expect(normalized.excludeRecursion).toBe(true);
    expect(normalized.preventRecursion).toBe(true);
    expect(normalized.delayUntilRecursion).toBe(true);
    expect(normalized.nativeFields?.extra).toEqual({
      wuwa_wb_meta: { versionLabel: 'v1230', build: 2026123001 },
    });

    const roundTripped = serializeWorldbookEntryForSandbox(normalized);
    expect(roundTripped.recursion).toEqual({
      prevent_incoming: true,
      prevent_outgoing: true,
      delay_until: 1,
    });
    expect(roundTripped.extra).toEqual({
      wuwa_wb_meta: { versionLabel: 'v1230', build: 2026123001 },
    });

    const atDepth = normalizeSandboxEntryToLorebookEntry(
      {
        uid: 3,
        name: 'at_depth entry',
        content: 'hi',
        position: { type: 'at_depth', role: 'assistant', depth: 2, order: 104 },
      },
      3,
    );
    expect(atDepth.position).toBe('in_chat');
    expect(atDepth.role).toBe('assistant');
    expect(atDepth.depth).toBe(2);
    expect(atDepth.order).toBe(104);
  });

  it('scans a 600-entry lorebook with a large recursion buffer quickly (< 500ms)', () => {
    const padding = '普通文本内容ABCDEF'.repeat(100);
    const entries = Array.from({ length: 600 }, (_, i) => ({
      uid: String(i),
      keys: [`关键词${i}`, `keyword_${i}`, `别名_${i}_A`, `别名_${i}_B`],
      secondaryKeys: [],
      selective: false,
      selectiveLogic: 0 as const,
      constant: false,
      content: i < 200 ? `${padding} 关键词${i + 1}` : padding,
      comment: `entry ${i}`,
      enabled: true,
      order: 100,
      position: 'after_char' as const,
      excludeRecursion: false,
      preventRecursion: false,
    }));
    const book = {
      id: 'perf-book',
      name: 'Perf Book',
      scanDepth: 4,
      tokenBudget: 2048,
      recursiveScanning: true,
      maxRecursionSteps: 3,
      entries,
      importedAt: '2027-01-01T00:00:00.000Z',
    };
    const start = Date.now();
    const res = scanLorebooks([book], {
      recentMessages: ['关键词0'],
      currentTurn: 1,
      cooldownTurns: 0,
      injectedLorebookTurns: {},
    });
    const elapsed = Date.now() - start;
    expect(res.triggered.length).toBeGreaterThanOrEqual(3);
    expect(elapsed).toBeLessThan(500);
  });
});
