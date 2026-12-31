/**
 * Copyright 2026 FACK-ANTHROPEEC
 * Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 *
 * Added by 3059-gyyy (2026):
 * - Unit and MCP integration tests for embedded signed character card updates.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  applySignedPatchToCard,
  detectCardUpdater,
  sha256Hex,
  stableJsonStringify,
  summarizeCardUpdater,
  validateCardUpdaterBaseUrl,
  verifySignedManifest,
} from '../src/core/card-updater.js';
import {
  applyCardEmbeddedUpdate,
  checkCardEmbeddedUpdate,
  getCardUpdateBackupInfo,
  rollbackCardEmbeddedUpdate,
} from '../src/agy/card-update-service.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import type { CharacterCard } from '../src/core/types.js';
import type { UpdateFetchLike } from '../src/agy/update-runtime.js';
import { routeAppToolCalls } from './helpers/mcp-client.js';

function createEcdsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const pubSpkiBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return { publicKey, privateKey, pubSpkiBase64 };
}

function signManifest(
  privateKey: crypto.KeyObject,
  manifest: { product: string; key: string; from: number; to: number; notes?: string; sha256: string },
): string {
  const payload = JSON.stringify({
    product: manifest.product,
    key: manifest.key,
    from: manifest.from,
    to: manifest.to,
    notes: manifest.notes ?? '',
    sha256: manifest.sha256,
  });
  const sig = crypto
    .sign('sha256', Buffer.from(payload, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64');
  return JSON.stringify({ payload, signature: sig });
}

function makeUpdaterScript(opts: { build: number; pub: string; baseUrl: string; product: string; extra?: string }) {
  return [
    'const update618 = (() => {',
    ` const build=${opts.build}, pub='${opts.pub}', base='${opts.baseUrl}';`,
    ` const check = (m) => m.product==='${opts.product}' && m.key===pub;`,
    opts.extra ?? '',
    ' return { check };',
    '})();',
  ].join('\n');
}

function makeTestCard(opts: {
  id?: string;
  build: number;
  pub: string;
  baseUrl?: string;
  product?: string;
  extraScriptContent?: string;
}): CharacterCard {
  const baseUrl = opts.baseUrl ?? 'https://raw.githubusercontent.com/example/card-updates/main/updates/';
  const product = opts.product ?? 'daliang-live';
  return {
    id: opts.id ?? 'test-card-1',
    name: 'Test Card',
    description: 'desc',
    personality: 'pers',
    scenario: 'scen',
    firstMessage: 'hello',
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: ['wuxia'],
    avatar: 'test.png',
    avatarDataUrl: 'data:image/png;base64,OLDPORTR==',
    importedAt: '2026-01-01T00:00:00.000Z',
    customExtensions: { world: '测试世界书v1' },
    embeddedLorebook: {
      id: 'lb-1',
      name: '测试世界书v1',
      scanDepth: 4,
      tokenBudget: 2048,
      recursiveScanning: true,
      maxRecursionSteps: 3,
      importedAt: '2026-01-01T00:00:00.000Z',
      entries: [
        {
          uid: '0',
          nativeFields: { id: 0 },
          nativeKey: '0',
          keys: ['a'],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: 0,
          constant: true,
          content: 'old entry 0',
          comment: 'entry 0',
          enabled: true,
          order: 100,
          position: 'before_char',
        },
      ],
    },
    regexScripts: [
      {
        id: 'rx-1',
        scriptName: '开场白',
        findRegex: '/foo/',
        replaceString: 'old-replace',
        disabled: true,
        placement: [2],
        markdownOnly: true,
        promptOnly: false,
      },
    ],
    tavernHelperScripts: [
      {
        id: 'fe-script',
        name: '大凉前端',
        content: makeUpdaterScript({
          build: opts.build,
          pub: opts.pub,
          baseUrl,
          product,
          extra: opts.extraScriptContent,
        }),
        enabled: true,
        info: 'frontend',
        data: { userPref: 42 },
        button: { enabled: true, buttons: [{ name: '菜单', visible: true }] },
      },
    ],
  };
}

function makeMockFetcher(routes: Record<string, { status?: number; body: string }>): UpdateFetchLike {
  return async (url) => {
    const entry = routes[url];
    if (!entry) {
      return { status: 404, ok: false, text: async () => 'Not Found' };
    }
    const status = entry.status ?? 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { 'content-length': String(Buffer.byteLength(entry.body, 'utf8')) },
      text: async () => entry.body,
    };
  };
}

describe('card-updater core', () => {
  it('validates updater base URLs strictly', () => {
    expect(validateCardUpdaterBaseUrl('https://raw.githubusercontent.com/user/repo/main/updates/')).toBe(
      'https://raw.githubusercontent.com/user/repo/main/updates/',
    );
    expect(validateCardUpdaterBaseUrl('http://raw.githubusercontent.com/user/repo/main/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://localhost/updates/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://127.0.0.1/updates/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://192.168.1.5/updates/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://10.0.0.1/updates/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://172.16.0.1/updates/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://169.254.169.254/latest/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://[::1]/updates/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://user:pass@example.com/updates/')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://example.com/updates')).toBeNull();
    expect(validateCardUpdaterBaseUrl('https://example.com/updates/?a=1')).toBeNull();
  });

  it('detects and summarizes embedded updater scripts and rejects unsafe URLs', () => {
    const { pubSpkiBase64 } = createEcdsaKeyPair();
    const card = makeTestCard({ build: 2026121502, pub: pubSpkiBase64 });
    const detected = detectCardUpdater(card);
    expect(detected).toEqual({
      protocol: 'signed-patch-v1',
      scriptId: 'fe-script',
      scriptName: '大凉前端',
      product: 'daliang-live',
      currentBuild: 2026121502,
      publicKeySpkiBase64: pubSpkiBase64,
      baseUrl: 'https://raw.githubusercontent.com/example/card-updates/main/updates/',
    });
    expect(summarizeCardUpdater(card)).toEqual({
      protocol: 'signed-patch-v1',
      product: 'daliang-live',
      currentBuild: 2026121502,
      scriptName: '大凉前端',
      baseHost: 'raw.githubusercontent.com',
    });

    const unsafeCard = makeTestCard({
      build: 2026121502,
      pub: pubSpkiBase64,
      baseUrl: 'https://127.0.0.1:8080/updates/',
    });
    expect(detectCardUpdater(unsafeCard)).toBeNull();
    expect(summarizeCardUpdater(unsafeCard)).toBeUndefined();
  });

  it('verifies valid ECDSA P-256 IEEE-P1363 manifests and rejects tampered ones', () => {
    const { privateKey, pubSpkiBase64 } = createEcdsaKeyPair();
    const fakeSha = sha256Hex('[]');
    const signed = signManifest(privateKey, {
      product: 'daliang-live',
      key: pubSpkiBase64,
      from: 2026121502,
      to: 2026121705,
      notes: '升级更新器',
      sha256: fakeSha,
    });
    const verified = verifySignedManifest(signed, {
      product: 'daliang-live',
      publicKeySpkiBase64: pubSpkiBase64,
      fromBuild: 2026121502,
    });
    expect(verified).toEqual({
      product: 'daliang-live',
      key: pubSpkiBase64,
      from: 2026121502,
      to: 2026121705,
      notes: '升级更新器',
      sha256: fakeSha,
    });

    // Tampered payload
    const parsed = JSON.parse(signed) as { payload: string; signature: string };
    expect(() =>
      verifySignedManifest(
        JSON.stringify({ payload: parsed.payload.replace('升级更新器', '恶意篡改'), signature: parsed.signature }),
        { product: 'daliang-live', publicKeySpkiBase64: pubSpkiBase64, fromBuild: 2026121502 },
      ),
    ).toThrow(/签名/);

    // Wrong product
    expect(() =>
      verifySignedManifest(signed, {
        product: 'other-card',
        publicKeySpkiBase64: pubSpkiBase64,
        fromBuild: 2026121502,
      }),
    ).toThrow(/product/);

    // Wrong fromBuild
    expect(() =>
      verifySignedManifest(signed, {
        product: 'daliang-live',
        publicKeySpkiBase64: pubSpkiBase64,
        fromBuild: 2026121705,
      }),
    ).toThrow(/起始批次/);

    // Invalid sha256
    const badSha = signManifest(privateKey, {
      product: 'daliang-live',
      key: pubSpkiBase64,
      from: 2026121502,
      to: 2026121705,
      sha256: 'not-a-sha',
    });
    expect(() =>
      verifySignedManifest(badSha, {
        product: 'daliang-live',
        publicKeySpkiBase64: pubSpkiBase64,
        fromBuild: 2026121502,
      }),
    ).toThrow(/SHA-256/);
  });

  it('applies Format-1 and Format-2 patches, detects conflicts, and preserves user settings & identity', () => {
    const { privateKey, pubSpkiBase64 } = createEcdsaKeyPair();
    const baseUrl = 'https://raw.githubusercontent.com/example/card-updates/main/updates/';
    const card = makeTestCard({ build: 2026121502, pub: pubSpkiBase64, baseUrl });
    const descriptor = detectCardUpdater(card)!;

    // 1. Format-1 patch updating frontend script content
    const newFeContent1 = makeUpdaterScript({ build: 2026121705, pub: pubSpkiBase64, baseUrl, product: 'daliang-live' });
    const patch1 = JSON.stringify([
      {
        kind: 'scripts',
        id: 'fe-script',
        before: sha256Hex(stableJsonStringify({ content: card.tavernHelperScripts![0].content })),
        value: { content: newFeContent1 },
      },
    ]);
    const manifest1 = verifySignedManifest(
      signManifest(privateKey, {
        product: 'daliang-live',
        key: pubSpkiBase64,
        from: 2026121502,
        to: 2026121705,
        sha256: sha256Hex(patch1),
      }),
      { product: 'daliang-live', publicKeySpkiBase64: pubSpkiBase64, fromBuild: 2026121502 },
    );

    const res1 = applySignedPatchToCard(card, patch1, { descriptor, manifest: manifest1 });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(res1.changedCount).toBe(1);
    expect(res1.card.tavernHelperScripts![0].data).toEqual({ userPref: 42 });
    expect(res1.card.tavernHelperScripts![0].button).toEqual({ enabled: true, buttons: [{ name: '菜单', visible: true }] });
    expect(res1.card.id).toBe('test-card-1');
    expect(res1.card.avatarDataUrl).toBe('data:image/png;base64,OLDPORTR==');

    // 2. Forbidden key rejection
    const forbiddenPatch = JSON.stringify([
      {
        kind: 'scripts',
        id: 'fe-script',
        before: sha256Hex(stableJsonStringify({ enabled: true })),
        value: { enabled: false },
      },
    ]);
    const forbiddenManifest = verifySignedManifest(
      signManifest(privateKey, {
        product: 'daliang-live',
        key: pubSpkiBase64,
        from: 2026121502,
        to: 2026121705,
        sha256: sha256Hex(forbiddenPatch),
      }),
      { product: 'daliang-live', publicKeySpkiBase64: pubSpkiBase64, fromBuild: 2026121502 },
    );
    expect(() =>
      applySignedPatchToCard(card, forbiddenPatch, { descriptor, manifest: forbiddenManifest }),
    ).toThrow(/不允许修改/);

    // 3. Conflict detection + force overwrite on Format-2 patch
    const locallyPatchedCard = makeTestCard({
      build: 2026121705,
      pub: pubSpkiBase64,
      baseUrl,
      extraScriptContent: '// local rAF patch',
    });
    const desc2 = detectCardUpdater(locallyPatchedCard)!;
    const newFeContent2 = makeUpdaterScript({
      build: 2026122902,
      pub: pubSpkiBase64,
      baseUrl,
      product: 'daliang-live',
      extra: '// https://cdn.example.net/asset.png',
    });
    const patch2 = JSON.stringify({
      format: 2,
      changes: [
        {
          kind: 'scripts',
          id: 'fe-script',
          before: sha256Hex(stableJsonStringify({ content: newFeContent1 })), // mismatches local patch!
          value: { content: newFeContent2 },
        },
        {
          kind: 'regex',
          id: 'rx-1',
          before: sha256Hex(stableJsonStringify({ replaceString: 'old-replace' })),
          value: { replaceString: 'new-replace' },
        },
      ],
      entries: [
        { id: 0, keys: ['a'], comment: 'entry 0 new', content: 'new entry 0', constant: true, enabled: true },
        { id: 1, keys: ['b'], comment: 'entry 1 new', content: 'new entry 1', constant: false, enabled: true },
      ],
      book: {
        name: '测试世界书v2',
        description: 'updated book',
        entries: {
          0: { uid: 0, content: 'new entry 0' },
          1: { uid: 1, content: 'new entry 1' },
        },
      },
    });
    const manifest2 = verifySignedManifest(
      signManifest(privateKey, {
        product: 'daliang-live',
        key: pubSpkiBase64,
        from: 2026121705,
        to: 2026122902,
        sha256: sha256Hex(patch2),
      }),
      { product: 'daliang-live', publicKeySpkiBase64: pubSpkiBase64, fromBuild: 2026121705 },
    );

    const conflictRes = applySignedPatchToCard(locallyPatchedCard, patch2, {
      descriptor: desc2,
      manifest: manifest2,
      forceOverwriteModified: false,
    });
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) {
      expect(conflictRes.needsForce).toBe(true);
      expect(conflictRes.conflicts).toEqual([{ kind: 'scripts', id: 'fe-script', name: '大凉前端' }]);
    }

    const forcedRes = applySignedPatchToCard(locallyPatchedCard, patch2, {
      descriptor: desc2,
      manifest: manifest2,
      forceOverwriteModified: true,
    });
    expect(forcedRes.ok).toBe(true);
    if (!forcedRes.ok) return;
    expect(forcedRes.overwrittenItems).toEqual([{ kind: 'scripts', id: 'fe-script', name: '大凉前端' }]);
    expect(forcedRes.worldbookUpdated).toBe(true);
    expect(forcedRes.embeddedLorebookCount).toBe(2);
    expect(forcedRes.card.embeddedLorebook?.name).toBe('测试世界书v2');
    expect(forcedRes.card.customExtensions?.world).toBe('测试世界书v2');
    expect(forcedRes.card.regexScripts![0].disabled).toBe(true); // user toggle preserved
    expect(forcedRes.card.regexScripts![0].replaceString).toBe('new-replace');
    expect(forcedRes.card.resourceOrigins).toContain('https://cdn.example.net');
  });
});

describe('card-update-service & MCP integration', () => {
  it('checks, applies multi-hop updates with backup, preserves chats/favorites, and rolls back cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-card-updater-'));
    try {
      const storage = new TavernStorage(dir);
      const storyLog = new StoryLogStore(dir);
      const { privateKey, pubSpkiBase64 } = createEcdsaKeyPair();
      const baseUrl = 'https://raw.githubusercontent.com/example/card-updates/main/updates/';
      const card = makeTestCard({ id: 'dl-card', build: 2026121502, pub: pubSpkiBase64, baseUrl });
      storage.saveCard(card);
      storage.saveConfig({ activeCardId: 'dl-card' });
      storage.setCardFavorite('dl-card', true);
      storyLog.appendTurn(resolveStoryKey('dl-card'), {
        turnId: 't1',
        index: 1,
        userMessage: 'hello',
        narrative: 'kept narrative',
        createdAt: '2026-02-01T00:00:00.000Z',
      });

      const content1 = card.tavernHelperScripts![0].content;
      const content2 = makeUpdaterScript({ build: 2026121705, pub: pubSpkiBase64, baseUrl, product: 'daliang-live' });
      const content3 = makeUpdaterScript({ build: 2026122902, pub: pubSpkiBase64, baseUrl, product: 'daliang-live' });

      const patch1 = JSON.stringify([
        {
          kind: 'scripts',
          id: 'fe-script',
          before: sha256Hex(stableJsonStringify({ content: content1 })),
          value: { content: content2 },
        },
      ]);
      const patch2 = JSON.stringify({
        format: 2,
        changes: [
          {
            kind: 'scripts',
            id: 'fe-script',
            before: sha256Hex(stableJsonStringify({ content: content2 })),
            value: { content: content3 },
          },
        ],
        entries: [
          { id: 0, keys: ['a'], comment: 'v2-0', content: 'updated 0', constant: true, enabled: true },
          { id: 1, keys: ['b'], comment: 'v2-1', content: 'updated 1', constant: false, enabled: true },
        ],
        book: {
          name: '测试世界书v2',
          description: 'v2',
          entries: {
            0: { uid: 0, content: 'updated 0' },
            1: { uid: 1, content: 'updated 1' },
          },
        },
      });

      const fetcher = makeMockFetcher({
        [`${baseUrl}2026121502.json`]: {
          body: signManifest(privateKey, {
            product: 'daliang-live',
            key: pubSpkiBase64,
            from: 2026121502,
            to: 2026121705,
            notes: 'step 1',
            sha256: sha256Hex(patch1),
          }),
        },
        [`${baseUrl}2026121502-2026121705.json`]: { body: patch1 },
        [`${baseUrl}2026121705.json`]: {
          body: signManifest(privateKey, {
            product: 'daliang-live',
            key: pubSpkiBase64,
            from: 2026121705,
            to: 2026122902,
            notes: 'step 2',
            sha256: sha256Hex(patch2),
          }),
        },
        [`${baseUrl}2026121705-2026122902.json`]: { body: patch2 },
        [`${baseUrl}2026122902.json`]: {
          body: signManifest(privateKey, {
            product: 'daliang-live',
            key: pubSpkiBase64,
            from: 2026122902,
            to: 2026122902,
            sha256: sha256Hex('[]'),
          }),
        },
      });

      const checkRes = await checkCardEmbeddedUpdate(card, { fetcher });
      expect(checkRes.supported).toBe(true);
      if (checkRes.supported) {
        expect(checkRes.hasUpdate).toBe(true);
        expect(checkRes.currentBuild).toBe(2026121502);
        expect(checkRes.latestBuild).toBe(2026122902);
        expect(checkRes.steps).toHaveLength(2);
      }

      const applyRes = await applyCardEmbeddedUpdate(storage, 'dl-card', { fetcher });
      expect(applyRes.ok).toBe(true);
      if (applyRes.ok && !applyRes.alreadyUpToDate) {
        expect(applyRes.fromBuild).toBe(2026121502);
        expect(applyRes.toBuild).toBe(2026122902);
        expect(applyRes.embeddedLorebookCount).toBe(2);
        expect(applyRes.backup.available).toBe(true);
      }

      const updated = storage.getCard('dl-card')!;
      expect(detectCardUpdater(updated)?.currentBuild).toBe(2026122902);
      expect(updated.embeddedLorebook?.entries).toHaveLength(2);
      expect(updated.avatarDataUrl).toBe('data:image/png;base64,OLDPORTR==');
      expect(storage.listCardFavoriteIds()).toEqual(['dl-card']);
      expect(storyLog.readTurns(resolveStoryKey('dl-card'))[0].narrative).toBe('kept narrative');

      // Rollback restores original 2026121502 build
      const rbRes = rollbackCardEmbeddedUpdate(storage, 'dl-card');
      expect(rbRes.ok).toBe(true);
      expect(rbRes.restoredBuild).toBe(2026121502);
      expect(detectCardUpdater(storage.getCard('dl-card'))?.currentBuild).toBe(2026121502);
      expect(getCardUpdateBackupInfo(storage, 'dl-card').available).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers card update actions as app-only actions without adding top-level MCP tools', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-card-updater-mcp-'));
    const client = new Client({ name: 'card-updater-mcp-test', version: '1' });
    const [host, transport] = InMemoryTransport.createLinkedPair();
    let server: (typeof import('../src/agy/mcp-server.js'))['server'] | undefined;
    try {
      vi.resetModules();
      vi.stubEnv('TAVERN_DATA_DIR', dir);
      const storage = new TavernStorage(dir);
      const { pubSpkiBase64 } = createEcdsaKeyPair();
      storage.saveCard({
        id: 'plain-card',
        name: 'Plain Card',
        description: '',
        personality: '',
        scenario: '',
        firstMessage: 'Hi',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: '2026-01-01T00:00:00.000Z',
      });
      storage.saveCard(makeTestCard({ id: 'upd-card', build: 2026121502, pub: pubSpkiBase64 }));
      storage.saveConfig({ activeCardId: 'plain-card' });

      ({ server } = await import('../src/agy/mcp-server.js'));
      await server.connect(host);
      await client.connect(transport);
      routeAppToolCalls(client);

      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(7);

      const boot = await client.callTool({ name: 'story_app_bootstrap', arguments: {} });
      const cards = boot.structuredContent?.cards as Array<{ id: string; updaterInfo?: { currentBuild: number } }>;
      expect(cards.find((c) => c.id === 'plain-card')?.updaterInfo).toBeUndefined();
      expect(cards.find((c) => c.id === 'upd-card')?.updaterInfo?.currentBuild).toBe(2026121502);

      const checkPlain = await client.callTool({
        name: 'story_app_check_card_update',
        arguments: { cardId: 'plain-card' },
      });
      expect(checkPlain.isError).not.toBe(true);
      expect(checkPlain.structuredContent?.supported).toBe(false);

      const rollbackMissing = await client.callTool({
        name: 'story_app_rollback_card_update',
        arguments: { cardId: 'plain-card' },
      });
      expect(rollbackMissing.isError).toBe(true);
    } finally {
      await client.close();
      await server?.close();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
