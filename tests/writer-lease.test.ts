import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore } from '../src/core/story-log.js';
import { formatWriterDispatch } from '../src/core/story-turn-handoff.js';
import { buildDefaultTableTemplate } from '../src/core/table-db-defaults.js';
import { applyTableEditCommands, createStoryTableDatabaseState } from '../src/core/table-db-engine.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { handleSessionStart } from '../src/agy/hook-session-start.js';
import { handlePreToolUse } from '../src/agy/hook-pre-tool-use.js';
import { handleStopHook } from '../src/agy/hook-stop.js';
import { readLatestAssistantReplyFromTranscript } from '../src/agy/transcript-reader.js';
import {
  computeLeaseContentKey,
  computeLeaseSignature,
  computeServedFloorsHash,
  evaluateLease,
  formatLeaseWakeUp,
  resolveLeasePolicy,
} from '../src/core/writer-lease.js';
import { createDefaultConfig, resolvePlotPlannerConfig, resolveTableDatabaseConfig, type AgentLease, type StoryTurn } from '../src/core/types.js';

function leaseFixture(overrides: Partial<AgentLease> = {}): AgentLease {
  return {
    role: 'writer',
    conversationId: 'sub-writer-1',
    rootConversationId: 'rp-window',
    turnsServed: 1,
    contextTokens: 1000,
    storyKey: 'hero',
    contextSignature: 'sig',
    servedFloorsHash: 'hash',
    servedFloor: 1,
    spawnedAt: Date.now(),
    lastUsedAt: Date.now(),
    ...overrides,
  };
}

function turn(index: number, narrative: string): StoryTurn {
  return {
    turnId: `turn-${index}`,
    index,
    narrative,
    createdAt: new Date().toISOString(),
  };
}

describe('lease policy core', () => {
  it('retires a lease whose served floors were edited or rolled back', () => {
    const turns = [turn(1, '第一层正文。'), turn(2, '第二层正文。')];
    const hash = computeServedFloorsHash(turns, 1);
    const base = {
      policy: resolveLeasePolicy(createDefaultConfig(), 'writer'),
      storyKey: 'hero',
      contextSignature: 'sig',
      measuredContextTokens: 0,
    };
    expect(evaluateLease({ ...base, lease: leaseFixture({ servedFloorsHash: hash }), servedFloorsHash: hash }).usable).toBe(true);
    // The writer served floor 1; editing it must invalidate the lease.
    const edited = [turn(1, '第一层正文（被改）。'), turn(2, '第二层正文。')];
    expect(
      evaluateLease({
        ...base,
        lease: leaseFixture({ servedFloorsHash: hash }),
        servedFloorsHash: computeServedFloorsHash(edited, 1),
      }),
    ).toMatchObject({ usable: false, reason: 'floors-changed' });
    // Appending a new floor never invalidates it.
    const appended = [...turns, turn(3, '第三层正文。')];
    expect(
      evaluateLease({
        ...base,
        lease: leaseFixture({ servedFloorsHash: hash }),
        servedFloorsHash: computeServedFloorsHash(appended, 1),
      }).usable,
    ).toBe(true);
  });

  it('retires a lease that reached the turn or the context threshold', () => {
    const policy = { maxTurns: 8, maxContextTokens: 100_000 };
    const base = {
      storyKey: 'hero',
      contextSignature: 'sig',
      servedFloorsHash: 'hash',
      measuredContextTokens: 0,
    };
    expect(
      evaluateLease({ ...base, lease: leaseFixture({ turnsServed: 7 }), policy }).usable,
    ).toBe(true);
    expect(
      evaluateLease({ ...base, lease: leaseFixture({ turnsServed: 8 }), policy }),
    ).toMatchObject({ usable: false, reason: 'policy-threshold' });
    expect(
      evaluateLease({ ...base, lease: leaseFixture(), policy, measuredContextTokens: 120_000 }),
    ).toMatchObject({ usable: false, reason: 'policy-threshold' });
  });

  it('retires a lease when the story scope, the persona or the model tier changed', () => {
    const policy = { maxTurns: 8, maxContextTokens: 100_000 };
    const base = {
      policy,
      storyKey: 'hero',
      contextSignature: 'sig',
      servedFloorsHash: 'hash',
      measuredContextTokens: 0,
    };
    expect(
      evaluateLease({ ...base, lease: leaseFixture(), storyKey: 'other' }).reason,
    ).toBe('story-scope-changed');
    expect(
      evaluateLease({ ...base, lease: leaseFixture(), contextSignature: 'other' }).reason,
    ).toBe('context-changed');
    expect(
      evaluateLease({ ...base, lease: leaseFixture(), conversationAlive: false }).reason,
    ).toBe('conversation-gone');
    expect(
      evaluateLease({ ...base, lease: leaseFixture({ rootConversationId: 'win-a' }), rootConversationId: 'win-b' }).reason,
    ).toBe('different-root-window');
    expect(
      evaluateLease({ ...base, lease: leaseFixture({ rootConversationId: undefined }), rootConversationId: 'win-b' }).reason,
    ).toBe('different-root-window');
    expect(
      evaluateLease({
        ...base,
        lease: leaseFixture({ pendingReuseTurnId: 't-prev', pendingReuseFloorCount: 3 }),
        rootConversationId: 'rp-window',
        currentFloorCount: 3,
      }).reason,
    ).toBe('previous-reuse-uncommitted');
    expect(
      evaluateLease({
        ...base,
        lease: leaseFixture({ pendingReuseTurnId: 't-prev', pendingReuseFloorCount: 3 }),
        rootConversationId: 'rp-window',
        currentFloorCount: 4,
      }).usable,
    ).toBe(true);
  });

  it('changes the signature when the model tier changes', () => {
    const a = computeLeaseSignature({ storyKey: 'hero', cardId: 'hero', extra: 'inherit' });
    const b = computeLeaseSignature({ storyKey: 'hero', cardId: 'hero', extra: 'pro' });
    expect(a).not.toBe(b);
  });
});

describe('writer and planner leases across turns', () => {
  let dataDir: string;
  let homeDir: string;
  let storage: TavernStorage;
  let client: Client;
  let server: (typeof import('../src/agy/mcp-server.js'))['server'];
  const mainWindow = 'rp-window';
  const writerConv = 'sub-writer-1';
  const switchPlanner = 'sub-plot-switch';

  const pre = (lastUserInput: string) =>
    handlePreInvocation({ conversationId: mainWindow, lastUserInput, invocationNum: 1 }, storage);
  const markerOf = (lastUserInput: string) =>
    pre(lastUserInput).injectSteps?.[0]?.systemMessage.systemMessage ?? '';
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent as Record<string, any>;
  };

  /** Boots the writer subagent the way the host does: with the dispatch marker in its first input. */
  const bootWriter = (turnId: string, conversationId = writerConv) =>
    handleSessionStart(
      {
        conversationId,
        rootConversationId: mainWindow,
        lastUserInput: formatWriterDispatch(turnId),
      },
      storage,
    );
  const turnIdOf = (marker: string) =>
    marker.match(/\[Tavern RP (?:dispatch|lease wake-up): ([0-9a-f-]{36})\]/)?.[1] ?? '';

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lease-'));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lease-home-'));
    vi.resetModules();
    vi.stubEnv('TAVERN_DATA_DIR', dataDir);
    vi.stubEnv('TAVERN_APP_HTML', path.resolve('src/ui/index.html'));
    // The lease measures the subagent's context in its host transcript, so give the fake
    // conversations a transcript inside a stubbed home directory.
    vi.stubEnv('USERPROFILE', homeDir);
    for (const id of [mainWindow, writerConv, switchPlanner]) {
      const dir = path.join(homeDir, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'transcript.jsonl'),
        JSON.stringify({ type: 'GENERIC', input_tokens: 1200, cache_read_tokens: 300 }) + '\n',
      );
    }
    storage = new TavernStorage(dataDir);
    storage.saveCard({
      id: 'hero', name: '图书馆', description: '描述', personality: '', scenario: '',
      firstMessage: '欢迎来到图书馆', messageExample: '', systemPrompt: '', postHistoryInstructions: '',
      creatorNotes: '', tags: [], importedAt: new Date().toISOString(),
    });
    storage.saveConfig({
      userName: '小品', userPersona: '一个好奇的读者', activeCardId: 'hero',
      enabled: true, directorMode: true,
    });
    ({ server } = await import('../src/agy/mcp-server.js'));
    client = new Client({ name: 'lease-test', version: '1' });
    const [host, app] = InMemoryTransport.createLinkedPair();
    await server.connect(host);
    await client.connect(app);
    // Bind the window to RP mode, exactly like the `/rp` command does.
    handlePreInvocation({ conversationId: mainWindow, lastUserInput: '/rp' }, storage);
  });

  afterEach(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it.each(['Gemini Carbon (Low)', 'Gemini Neon (High)', 'Gemini 4 Neon (Extra High)', 'Gemini Helium (Low)'])(
    'round-trips %s and retires the writer on a tier change', async model => {
    expect(storage.getConfig().writerModel).toBe('inherit');
    const select = (writerModel: string) => call('story_app_call', {
      action: 'story_app_update_config', params: { writerModel },
    });
    await select(model);
    expect(storage.getConfig().writerModel).toBe(model);
    const first = markerOf('打开书本');
    expect(first).toContain('Model=' + JSON.stringify(model));
    const turnId = turnIdOf(first);
    bootWriter(turnId);
    await call('story_commit_turn', { turnId, narrative: '书中夹着一张纸。' });
    await select('pro');
    const next = markerOf('翻页');
    expect(next).toContain('Turn Router · Replace');
    expect(next).toContain('Model="pro"');
    expect(next).not.toContain(model);
  });

  it.each(['', 'A'.repeat(81), 'bad\nname', 'x", Prompt="bad', 'invalid/path'])(
    'rejects unsafe model input without changing settings (%s)', async writerModel => {
    const result = await client.callTool({ name: 'story_app_call', arguments: {
      action: 'story_app_update_config', params: { writerModel },
    } });
    expect(result.isError).toBe(true);
    expect(storage.getConfig().writerModel).toBe('inherit');
  });

  const stageInput = async (text: string, writerInput?: string) => {
    const submissionId = randomUUID();
    const turnId = new StoryLogStore(dataDir).readTurns('hero').at(-1)?.turnId ?? null;
    const result = await call('story_app_call', {
      action: 'story_app_stage_director_input',
      params: { text, writerInput, submissionId, expected: { cardId: 'hero', chatSlot: 'default', turnId } },
    });
    return { submissionId, signal: `第 #${result.nextTurnIndex} 楼 · 开始演绎 [${submissionId}]`, applied: result.writerInputApplied };
  };

it.each(['import', 'extension', 'none', 'pair'])('hydrates matching history via %s, preserving unrelated injections', async source => {
    const app = (action: string, params: Record<string, unknown>) => call('story_app_call', { action, params });
    const log = new StoryLogStore(dataDir);
    const summary = 'Summary of the first two turns';
    const metadata = { baibai_book: { summaries: [{ id: 'A', level: 1, childIds: ['a', 'b'], text: summary }] } };
    const extra = (n: number) => ({
      tavern_memory_summary: 'leaf-' + n + ' ' + 'word '.repeat(30),
      bbs_leaf: { id: n === 1 ? 'a' : n === 2 ? 'b' : 'c' + n, text: 'leaf-' + n + ' ' + 'word '.repeat(30) },
    });
    await app('story_app_update_config', {
      memoryPlugin: { enabled: true, pairedHistory: true, recentFullFloors: 2 },
    });
    const rows = [{ chat_metadata: source === 'import' ? metadata : {} }, { mes: '欢迎来到图书馆' },
      ...Array.from({ length: 11 }, (_, i) => [
        { is_user: true, mes: 'input-' + (i + 1) },
        { mes: 'prose-' + (i + 1), extra: source === 'import' ? extra(i + 1) :
          { tavern_memory_summary: extra(i + 1).tavern_memory_summary } },
      ]).flat()];
    await app('story_app_import_chat_history', { filename: 'history.jsonl', jsonText: rows.map(x => JSON.stringify(x)).join('\n') });
    const scope = { cardId: 'hero', chatSlot: 'default' };
    const preview = async () => (await app('story_app_preview_context', { ...scope, presetId: '' })).estimatedContextTokens;
    const turns = log.readTurns('hero');
    const original = log.getFileRevision('hero')!.revision;
    if (source === 'pair') {
      const before = await preview();
      const jsonText = rows.map((row, i) => JSON.stringify(!i ? { chat_metadata: metadata } : i === 3 || i === 5
        ? { ...row, is_system: true, extra: { ...extra((i - 1) / 2), bbs_hidden: true } } : row)).join('\n');
      const pair = { storyKey: 'hero', revision: original, jsonText };
      const failed = (params: object) => client.callTool({
        name: 'story_app_call', arguments: { action: 'story_app_pair_history', params },
      });
      expect((await failed({ ...pair, revision: 'old' })).isError).toBe(true);
      expect((await failed({ ...pair, storyKey: 'other' })).isError).toBe(true);
      expect(await app('story_app_pair_history', pair)).toMatchObject({ matched: 1 });
      const saved = await preview();
      expect(saved).toBeLessThan(before);
      expect((await failed({ ...pair, jsonText: jsonText.replace('input-1', 'edited') })).isError).toBe(true);
      expect(await preview()).toBe(saved);
      expect(log.readTurns('hero')).toEqual(turns);
      expect(log.listSlots('hero')).toHaveLength(1);
    }
    if (source === 'extension') {
      const before = await preview();
      const messages = turns.slice(0, 2).map(t => ({
        key: JSON.stringify(['assistant', t.turnId]), previous: null, value: { extra: extra(t.index) },
      }));
      await app('story_app_set_chat_variables', { ...scope, previous: {}, variables: {}, messages, pairRevision: original });
      await app('story_app_set_chat_variables', {
        ...scope, previous: {}, variables: {}, metadata: { previous: {}, value: metadata }, pairRevision: original,
      });
      expect(await preview()).toBeLessThan(before);
    }
    const prompt = { id: 'st:baibai_book_memory_history', native: true, position: 'in_chat', depth: 9999,
      role: 'system' as const, content: 'Header\n【Day 1】' + summary + '\nFooter' };
    const state = { ...prompt, id: 'st:baibai_book_memory_state', content: 'state text', depth: 1 };
    const scripts = source === 'extension' ? [prompt, state] : [];
    const marker = markerOf('继续');
    const shared = storage.getSession('default');
    shared.pendingDirectorScriptPrompts = scripts;
    storage.saveSession(shared);
    const boot = JSON.stringify(bootWriter(turnIdOf(marker)));
    expect(boot.split(summary)).toHaveLength(source === 'none' ? 1 : 2);
    expect(boot.includes('leaf-1 ')).toBe(source === 'none');
    expect(boot).toContain('leaf-3 ');
    expect(boot).toContain('prose-11');
    expect(log.getFileRevision('hero')!.revision).toBe(original);
    if (source === 'extension') {
      expect(boot).toContain('state text');
      const { buildTurnDelta, markTurnDeltaDelivered } = await import('../src/agy/turn-delta.js');
      const next = storage.getSession('default');
      next.pendingDirectorScriptPrompts = scripts;
      storage.saveSession(next);
      const delta = () => buildTurnDelta({ storage, storyKey: 'hero' })!.text;
      expect(delta()).not.toContain(summary);
      expect(delta()).toContain('state text');
      const pairing = next.scopedVariables!.pairedHistoryByStoryKey!;
      const originalBook = pairing.hero;
      delete pairing.hero;
      storage.saveSession(next);
      expect(delta()).toContain(summary);
      pairing.hero = originalBook;
      next.pendingDirectorScriptPrompts = [{ ...prompt, content: 'updated summary' }, state];
      storage.saveSession(next);
      expect(delta()).toContain('updated summary');
      markTurnDeltaDelivered(storage, buildTurnDelta({ storage, storyKey: 'hero' })!);
      const back = storage.getSession('default');
      back.pendingDirectorScriptPrompts = scripts;
      storage.saveSession(back);
      expect(delta()).toContain(summary);
    }
  });

  it('gives only the writer a one-turn replacement, preserving original input for lore, choices and commits', async () => {
    const log = new StoryLogStore(dataDir);
    storage.saveCard({
      ...storage.getCard('hero')!,
      embeddedLorebook: {
        id: 'book', name: '内嵌书', scanDepth: 4, tokenBudget: 4096, recursiveScanning: false,
        maxRecursionSteps: 0, importedAt: new Date().toISOString(),
        entries: ['原始钥匙', '原始门锁', '替换指令'].map((key, i) => ({
          uid: String(i), keys: [key], secondaryKeys: [], selective: false, selectiveLogic: 0, constant: false,
          enabled: true, order: i, position: 'after_char', comment: '线索', content: `线索编号-${i}`,
        })),
      },
    });
    const first = await stageInput('拿起原始钥匙', '替换指令甲');
    expect(first.applied).toBe(true);
    expect(storage.getSession('default').stagedSidePaneInput).toBe('拿起原始钥匙');
    const dispatch = markerOf(first.signal);
    expect(dispatch).not.toMatch(/原始钥匙|替换指令/);
    const turnId = turnIdOf(dispatch);
    expect(handleSessionStart({ conversationId: 'other' }, storage)).toEqual({});
    expect((await call('story_get_state', { pullTurnContext: true })).turnDelta).toBeNull();
    const fresh = JSON.stringify(bootWriter(turnId));
    expect(fresh).toContain('替换指令甲');
    expect(fresh).toContain('线索编号-0');
    expect(fresh).not.toMatch(/原始钥匙|线索编号-2/);
    await call('story_commit_turn', { turnId, narrative: '入门。', userMessage: '替换指令甲' });

    const second = await stageInput('查看原始门锁', '替换指令乙');
    const reuse = markerOf(second.signal);
    expect(reuse).toContain('Turn Router · Reuse');
    const pull = async () => (await call('story_get_state', { pullTurnContext: true })).turnDelta;
    const delta = await pull();
    expect(delta.userInput).toBe('替换指令乙');
    expect(delta.text).toContain('[User Input]\n替换指令乙');
    expect(delta.text).toContain('线索编号-1');
    expect(delta.text).not.toMatch(/原始门锁|线索编号-2/);
    expect(JSON.stringify(await pull())).not.toMatch(/原始门锁|替换指令/);
    await call('story_commit_turn', {
      turnId: turnIdOf(reuse), narrative: '来到路口。', userMessage: delta.userInput, options: ['上山', '返回驿站'],
    });
    expect(log.readTurns('hero').map(t => t.userMessage)).toEqual(['拿起原始钥匙', '查看原始门锁']);
    expect(JSON.stringify(storage.getSession('default'))).not.toContain('替换指令');
    const third = await stageInput('选2', '替换指令丙');
    expect(third.applied).toBe(false);
    const choice = turnIdOf(markerOf(third.signal));
    const action = await pull();
    expect(action.text).toContain('选2\n【已选行动】返回驿站');
    expect(action.text).not.toContain('替换指令');
    await call('story_commit_turn', { turnId: choice, narrative: '到达。' });
    const disabled = await stageInput('原文直接发送');
    markerOf(disabled.signal);
    expect((await pull()).userInput).toBe('原文直接发送');
  });

  it('refuses malformed, unbound, or out-of-mode writer input without disturbing a staged turn', async () => {
    const current = await stageInput('原文', '当前指令');
    const expected = { cardId: 'hero', chatSlot: 'default', turnId: null };
    const reject = async (override: Record<string, unknown>) => {
      const params = { submissionId: randomUUID(), text: '原文', writerInput: '错误指令', expected, ...override };
      const res = await client.callTool({
        name: 'story_app_call', arguments: { action: 'story_app_stage_director_input', params },
      });
      expect(res.isError).toBe(true);
      expect(storage.getSession('default').stagedSubmissionId).toBe(current.submissionId);
    };
    await reject({ expected: undefined });
    await reject({ submissionId: undefined });
    await reject({ promptsOnly: true });
    await reject({ writerInput: '  ' });
    await reject({ writerInput: '长'.repeat(64 * 1024 + 1) });
    await reject({ expected: { ...expected, turnId: 'stale' } });
    storage.saveConfig({ directorMode: false });
    await reject({});
  });

  it('isolates retries, cancellation, expired replacements and a changed save', async () => {
    const previous = await stageInput('同样原文', '第一次替换');
    const current = await stageInput('同样原文', '第二次替换');
    expect(markerOf(previous.signal)).toBe('');
    const cancel = (submissionId: string) => call('story_app_call', {
      action: 'story_app_cancel_submission', params: { submissionId },
    });
    expect((await cancel(previous.submissionId)).canceled).toBe(false);
    const stale = turnIdOf(markerOf(current.signal));
    expect((await cancel(current.submissionId)).canceled).toBe(true);
    expect(bootWriter(stale)).toEqual({});
    const retry = await stageInput('同样原文', '第三次替换');
    const id = turnIdOf(markerOf(retry.signal));
    expect(bootWriter(stale)).toEqual({});
    expect(JSON.stringify(bootWriter(id))).toContain('第三次替换');
    await call('story_commit_turn', { turnId: id, narrative: '第一楼' });
    const expiring = await stageInput('原文', '超时替换');
    markerOf(expiring.signal);
    const session = storage.getSession('default');
    session.pendingDirectorInputAt = Date.now() - 301_000;
    storage.saveSession(session);
    expect((await call('story_get_state', { pullTurnContext: true })).turnDelta).toBeNull();
    await cancel(expiring.submissionId);
    const switched = await stageInput('原文', '换档替换');
    storage.saveConfig({ activeChatSlots: { hero: 'new' } });
    expect(markerOf(switched.signal)).toBe('');
    expect(storage.getSession('default').stagedScriptPromptScope).toBeUndefined();
  });

  it('reuses the running writer on the next turn instead of spawning a fresh one', () => {
    const first = markerOf('推开书店的门');
    expect(first).toContain('[Story Director · Turn Router]');
    expect(first).toContain('invoke_subagent(TypeName="story-writer"');
    bootWriter(turnIdOf(first));

    const lease = storage.getSession('default').writerLease;
    expect(lease?.conversationId).toBe(writerConv);
    expect(lease?.turnsServed).toBe(0);

    const second = markerOf('第二句台词');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    expect(second).toContain(`send_message(Recipient="${writerConv}"`);
    expect(second).toContain('pullTurnContext');
    // A reused writer is never killed and never spawned a second time.
    expect(second).not.toContain('invoke_subagent(TypeName="story-writer"');
    expect(second).not.toContain('manage_subagents');
    // Every dispatch marker carries the progress-note rule for the main window.
    expect(first).toContain('喵～');
    expect(second).toContain('喵～');
  });

  it.each(['inherit', 'pro'] as const)('checks a pre-upgrade %s writer before waking it', async (writerModel) => {
    const config = storage.saveConfig({ writerModel });
    const turnId = turnIdOf(markerOf('进门'));
    bootWriter(turnId);
    await call('story_commit_turn', { turnId, narrative: '门边放着花盆。' });
    const shared = storage.getSession('default');
    // The prior version recorded the requested tier even when the manifest forced inheritance.
    shared.writerLease!.contextSignature = computeLeaseSignature({
      storyKey: 'hero', cardId: 'hero', personaKey: `${config.userName}|${config.userPersona}`,
      contextEpoch: shared.storyContextEpoch, extra: writerModel,
      contentKey: computeLeaseContentKey({ card: storage.getCard('hero')!, preset: null, lorebooks: [] }),
    });
    storage.saveSession(shared);
    const next = markerOf('查看花盆');
    if (writerModel === 'inherit') {
      expect(next).toContain(`send_message(Recipient="${writerConv}"`);
    } else {
      expect(next).toContain('TypeName="story-writer", Role="Story Turn Writer", Model="pro"');
      const fresh = bootWriter(turnIdOf(next), 'replacement-writer');
      const prompt = fresh.injectSteps?.map(s => s.systemMessage.systemMessage).join('');
      expect(prompt?.split('门边放着花盆。')).toHaveLength(2);
      expect(markerOf('观察窗户')).toContain('send_message(Recipient="replacement-writer"');
    }
  });

  it.each(['self', 'story-writer-enhanced'] as const)('replaces only changed agents when switching a Flash writer to %s', async (directorSubagentType) => {
    storage.saveConfig({
      writerModel: 'flash',
      plotPlanner: { ...resolvePlotPlannerConfig(), enabled: true, interval: 1, subagentModel: 'flash_lite' },
    });
    const first = markerOf('推门进店');
    expect(first).toContain('TypeName="story-writer", Role="Story Turn Writer", Model="flash"');
    const boot = handleSessionStart({
      conversationId: switchPlanner, rootConversationId: mainWindow, lastUserInput: '[STORY_PLOT_JOB] 执行前置剧情规划',
    }, storage);
    const jobId = boot.injectSteps?.map(s => s.systemMessage.systemMessage).join('').match(/- jobId:\s*(\S+)/)?.[1];
    expect(jobId).toBeTruthy();
    await call('story_update_state', { analysisCommit: { jobId, content: '<plot>问路</plot>' } });
    bootWriter(turnIdOf(first));
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '店里站着一位老人。' });

    await call('story_app_call', { action: 'story_app_update_config', params: { directorSubagentType } });
    const second = markerOf('走向老人');
    expect(second).toContain(`manage_subagents(Action="kill", ConversationIds=["${writerConv}"])`);
    expect(second).not.toContain(`send_message(Recipient="${writerConv}"`);
    if (directorSubagentType === 'self') {
      expect(second).toContain('TypeName="self", Role="Story Turn Writer", Prompt=');
      expect(second).toContain(`send_message(Recipient="${switchPlanner}"`);
    } else {
      expect(second).toContain('TypeName="story-writer-enhanced", Role="Story Turn Writer", Model="flash"');
      expect(second).toContain('TypeName="story-plot-planner-enhanced", Role="Story Plot Planner", Model="flash_lite"');
    }
  });

  it('retires the lease once it served the configured number of turns', () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    const shared = storage.getSession('default');
    shared.writerLease!.turnsServed = 8;
    storage.saveSession(shared);

    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Replace]');
    expect(second).toContain(`manage_subagents(Action="kill", ConversationIds=["${writerConv}"])`);
    expect(second).toContain('invoke_subagent(TypeName="story-writer"');
  });

  it('retires the lease when the persona or the story scope changes', () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));

    storage.saveConfig({ userPersona: '换了一个人设' });
    const afterPersona = markerOf('第二句');
    expect(afterPersona).toContain('[Story Director · Turn Router · Replace]');

    // A retired lease is forgotten, so the next turn spawns a clean writer again.
    const third = markerOf('第三句');
    expect(third).toContain('[Story Director · Turn Router]');

    bootWriter(turnIdOf(third), 'sub-writer-2');
    const cardB = { ...storage.getCard('hero')!, id: 'hero2' };
    storage.saveCard(cardB);
    storage.saveConfig({ activeCardId: 'hero2' });
    const afterCard = markerOf('第四句');
    expect(afterCard).toContain('[Story Director · Turn Router · Replace]');
  });

  it('replaces the writer on hide and restore without losing the saved floor', async () => {
    const turnId = turnIdOf(markerOf('敲门'));
    bootWriter(turnId);
    await call('story_commit_turn', { turnId, narrative: '屋中密信' });
    const log = new StoryLogStore(dataDir);
    const setHidden = (hidden: boolean) => call('story_app_call', {
      action: 'story_app_set_hidden_turns',
      params: {
        range: '1', hidden,
        expected: { cardId: 'hero', chatSlot: 'default', revision: log.getFileRevision('hero')!.revision },
      },
    });
    await setHidden(true);
    const next = markerOf('进门');
    expect(next).toContain('Turn Router · Replace');
    const second = turnIdOf(next);
    expect(JSON.stringify(bootWriter(second, 'writer-2'))).not.toMatch(/屋中密信|敲门/);
    await call('story_commit_turn', { turnId: second, narrative: '寻物' });
    await setHidden(false);
    const restored = markerOf('再看一遍');
    expect(restored).toContain('Turn Router · Replace');
    expect(JSON.stringify(bootWriter(turnIdOf(restored), 'writer-3'))).toContain('屋中密信');
  });

  it('retires the lease when a floor the writer already served was rolled back', async () => {
    const first = markerOf('第一句');
    const turnId = turnIdOf(first);
    bootWriter(turnId);
    await call('story_commit_turn', { turnId, narrative: '第一层正文。' });
    expect(storage.getSession('default').writerLease?.turnsServed).toBe(1);

    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');

    // Roll the floor back: the leased writer still remembers the deleted prose.
    const logFile = path.join(dataDir, 'stories', 'hero.jsonl');
    fs.writeFileSync(logFile, '');

    const third = markerOf('第三句');
    expect(third).toContain('[Story Director · Turn Router · Replace]');
  });

  it('makes a reused writer pull the turn delta before it may commit', async () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    const second = markerOf('第二句');
    const turnId = turnIdOf(second);
    expect(second).toContain('[Story Director · Turn Router · Reuse]');

    const commitArgs = {
      name: 'mcp_tavern-in-agy_tavern-in-agy_story_commit_turn',
      args: { turnId, narrative: '第二层正文。' },
    };
    const denied = handlePreToolUse(
      { conversationId: writerConv, rootConversationId: mainWindow, toolCall: commitArgs },
      storage,
    );
    expect(denied.decision).toBe('deny');
    expect(denied.reason).toContain('pullTurnContext');

    const delta = await call('story_get_state', { pullTurnContext: true });
    expect(delta.turnDelta.turnId).toBe(turnId);
    expect(delta.turnDelta.userInput).toBe('第二句');
    expect(delta.turnDelta.text).toContain('第二句');

    const allowed = handlePreToolUse(
      { conversationId: writerConv, rootConversationId: mainWindow, toolCall: commitArgs },
      storage,
    );
    expect(allowed.decision).toBe('allow');
  });

  it('keeps the background analyzer disposable', () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    // The analyzer branch never opens a lease: only the writer and the planner do.
    expect(storage.getSession('default').plannerLease).toBeUndefined();
  });

  it('delivers the card\'s embedded world book entries the reused writer has not seen', async () => {
    const hero = storage.getCard('hero')!;
    storage.saveCard({
      ...hero,
      embeddedLorebook: {
        id: 'embedded-hero',
        name: '内嵌世界书',
        scanDepth: 4,
        tokenBudget: 4096,
        recursiveScanning: false,
        maxRecursionSteps: 0,
        importedAt: new Date().toISOString(),
        entries: [
          {
            uid: 'e1',
            keys: ['星图'],
            secondaryKeys: [],
            selective: false,
            selectiveLogic: 0,
            constant: false,
            content: '内嵌书正文：星图指向旧港口。',
            comment: '星图',
            enabled: true,
            order: 10,
            position: 'after_char',
          },
        ],
      },
    });

    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    const second = markerOf('展开星图');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');

    // The embedded book belongs to the scan: its entry reaches the reused writer on this turn.
    const delta = await call('story_get_state', { pullTurnContext: true });
    expect(delta.turnDelta.triggeredLoreText).toContain('内嵌书正文');
  });

  it('hands the script-injected prompts to the reused writer exactly once', async () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');

    const shared = storage.getSession('default');
    shared.pendingDirectorScriptPrompts = [
      { id: 'sp-1', content: 'SCRIPT_PROMPT_BLOCK', position: 'in_chat' },
    ];
    storage.saveSession(shared);

    const delta = await call('story_get_state', { pullTurnContext: true });
    expect(delta.turnDelta.scriptPromptsDelivered).toBe(true);
    expect(delta.turnDelta.text).toContain('SCRIPT_PROMPT_BLOCK');
    // The prompts belong to this turn only: they are dropped once handed over.
    expect(storage.getSession('default').pendingDirectorScriptPrompts).toBeUndefined();

    const again = await call('story_get_state', { pullTurnContext: true });
    expect(again.turnDelta.text).not.toContain('SCRIPT_PROMPT_BLOCK');
  });

  it('re-sends the Author\'s Note to a reused writer only after it changed', async () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');

    // The note rode along with the writer\'s first bundle, so the delta stays quiet about it.
    const before = await call('story_get_state', { pullTurnContext: true });
    expect(before.turnDelta.text).not.toContain("[Author's Note]");

    storage.saveConfig({ authorsNoteEnabled: true, authorsNote: '保持第一人称口吻' });
    const changed = await call('story_get_state', { pullTurnContext: true });
    expect(changed.turnDelta.staticPromptsDelivered).toBe(true);
    expect(changed.turnDelta.text).toContain("[Author's Note]");
    expect(changed.turnDelta.text).toContain('保持第一人称口吻');

    // Unchanged afterwards: the lease already holds it, so it is not repeated.
    const after = await call('story_get_state', { pullTurnContext: true });
    expect(after.turnDelta.text).not.toContain("[Author's Note]");
  });

  it('retires the lease when the card content changed', () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));

    const hero = storage.getCard('hero')!;
    storage.saveCard({ ...hero, description: '描述（已被修改）' });
    expect(markerOf('第二句')).toContain('[Story Director · Turn Router · Replace]');
  });

  it('retires the lease when an active world book changed', () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));

    storage.saveLorebook({
      id: 'book-a',
      name: '世界书 A',
      scanDepth: 4,
      tokenBudget: 4096,
      recursiveScanning: false,
      maxRecursionSteps: 0,
      importedAt: new Date().toISOString(),
      entries: [],
    });
    storage.saveConfig({ activeLorebookIds: ['book-a'] });
    expect(markerOf('第二句')).toContain('[Story Director · Turn Router · Replace]');
  });

  it('retires the lease when the active preset content changed', () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));

    storage.savePreset({
      id: 'preset-a',
      name: '预设 A',
      prompts: [
        {
          identifier: 'main',
          name: '主提示',
          role: 'system',
          content: '原始主提示',
          enabled: true,
          marker: false,
          injectionPosition: 0,
          injectionDepth: 0,
          injectionOrder: 0,
          isSectionHeader: false,
        },
      ],
      regexScripts: [],
      samplingMeta: {},
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activePresetId: 'preset-a' });
    expect(markerOf('第二句')).toContain('[Story Director · Turn Router · Replace]');
  });

  it('keeps the shared turn counter on the committed floor count in director mode', async () => {
    const first = markerOf('第一句');
    const firstId = turnIdOf(first);
    // Dispatching a turn does not advance the counter: only a committed floor does.
    expect(storage.getSession('default').turnCount).toBe(0);
    bootWriter(firstId);
    await call('story_get_state', { pullTurnContext: true });
    await call('story_commit_turn', { turnId: firstId, narrative: '第一层正文。' });
    expect(storage.getSession('default').turnCount).toBe(1);
    expect((await call('story_get_state')).turnCount).toBe(1);

    // The next turn is floor 2: {{lastMessageId}} in the reused writer's delta must say 2.
    const second = markerOf('第二句');
    const secondId = turnIdOf(second);
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    const shared = storage.getSession('default');
    shared.pendingDirectorScriptPrompts = [
      { id: 'sp-floor', content: '当前第{{lastMessageId}}楼', position: 'in_chat' },
    ];
    storage.saveSession(shared);
    const delta = await call('story_get_state', { pullTurnContext: true });
    expect(delta.turnDelta.text).toContain('当前第2楼');

    await call('story_commit_turn', { turnId: secondId, narrative: '第二层正文。' });
    expect(storage.getSession('default').turnCount).toBe(2);
  });

  it('does not inflate the shared turn counter when a dispatch is retried before commit', () => {
    markerOf('第一句');
    markerOf('第二句');
    markerOf('第三句');
    expect(storage.getSession('default').turnCount).toBe(0);
  });

  it('drops the shared turn counter back when a floor is rolled back', async () => {
    const first = markerOf('第一句');
    const firstId = turnIdOf(first);
    bootWriter(firstId);
    await call('story_get_state', { pullTurnContext: true });
    const committed = await call('story_commit_turn', { turnId: firstId, narrative: '第一层正文。' });
    expect(storage.getSession('default').turnCount).toBe(1);

    const rolled = await client.callTool({
      name: 'story_app_call',
      arguments: {
        action: 'story_app_rollback_turn',
        params: { turnId: committed.committedTurn.turnId, inclusive: false },
      },
    });
    expect(rolled.isError, JSON.stringify(rolled.content)).not.toBe(true);
    expect(storage.getSession('default').turnCount).toBe(0);
    expect((await call('story_get_state')).turnCount).toBe(0);
  });

  it('leases the plot planner too: reuses it, counts committed plans and retires it at the turn threshold', async () => {
    storage.saveConfig({
      plotPlanner: {
        ...resolvePlotPlannerConfig(),
        enabled: true,
        contextTurns: 6,
        includeTableDbContext: false,
        enableChronicleRecall: false,
        customPrompt: '',
        interval: 1,
      },
    });
    const plannerConv = 'sub-plot-1';
    const plannerBootInput = '[STORY_PLOT_JOB] 执行前置剧情规划并通过 story_update_state 提交结果。';
    const dir = path.join(homeDir, '.gemini', 'antigravity', 'brain', plannerConv, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'transcript.jsonl'),
      JSON.stringify({ type: 'GENERIC', input_tokens: 1200, cache_read_tokens: 300 }) + '\n',
    );

    // Turn 1: no planner yet → both the planner and the writer are spawned.
    const first = markerOf('第一句');
    expect(first).toContain('[Story Director · Two-Stage Plot + Turn Router]');
    expect(first).toContain('Role="Story Plot Planner"');
    expect(first).toContain('Role="Story Turn Writer"');

    const plotBoot = handleSessionStart(
      { conversationId: plannerConv, rootConversationId: mainWindow, lastUserInput: plannerBootInput },
      storage,
    );
    const plotSys = plotBoot.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? '';
    const plannerJobId = plotSys.match(/- jobId:\s*(\S+)/)?.[1] ?? '';
    expect(plannerJobId).toBeTruthy();
    expect(storage.getSession('default').plannerLease?.conversationId).toBe(plannerConv);
    expect(storage.getSession('default').plannerLease?.turnsServed).toBe(0);

    const plotCommit = await call('story_update_state', {
      analysisCommit: { jobId: plannerJobId, content: '<plot>推进占位</plot>' },
    });
    expect(plotCommit.analysisCommit.ok).toBe(true);
    expect(storage.getSession('default').plannerLease?.turnsServed).toBe(1);

    bootWriter(turnIdOf(first));
    await call('story_get_state', { pullTurnContext: true });
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '第一层正文。' });

    // Turn 2: both subagents are leased → both are woken with send_message.
    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Two-Stage Plot + Turn Router]');
    expect(second).toContain(`send_message(Recipient="${plannerConv}"`);
    expect(second).toContain(`send_message(Recipient="${writerConv}"`);

    // The reused planner pulls its job through story_get_state and commits a second plan.
    const pulled = await call('story_get_state', { pullAnalyzerJob: true });
    const pulledJobId = String(pulled.analyzerJob?.jobId ?? '');
    expect(pulledJobId).toBeTruthy();
    await call('story_update_state', {
      analysisCommit: { jobId: pulledJobId, content: '<plot>推进占位 2</plot>' },
    });
    expect(storage.getSession('default').plannerLease?.turnsServed).toBe(2);

    // Turn 3: the planner reached its turn threshold → killed and respawned; the writer stays leased.
    storage.saveConfig({ plannerLeaseMaxTurns: 2, writerLeaseMaxTurns: 8 });
    // The director runs on a floor cycle (interval 1): advance one committed floor so it is due.
    new StoryLogStore(path.join(dataDir)).appendTurn('hero', { userMessage: '第二句', narrative: '第二层正文。' });
    const third = markerOf('第三句');
    expect(third).toContain('[Story Director · Two-Stage Plot + Turn Router]');
    expect(third).toContain(`manage_subagents(Action="kill", ConversationIds=["${plannerConv}"])`);
    expect(third).toContain('Role="Story Plot Planner"');
    expect(third).toContain(`send_message(Recipient="${writerConv}"`);
    expect(storage.getSession('default').plannerLease).toBeUndefined();
  });

  it('delivers recalled TableDB chronicle rows to a reused writer through the delta, once', async () => {
    storage.saveConfig({ tableDatabase: resolveTableDatabaseConfig({ enabled: true }) });
    const db = createStoryTableDatabaseState('hero', 'hero', buildDefaultTableTemplate());
    applyTableEditCommands(db, ['sheet_chronicle'], [
      { op: 'insertRow', tableIdx: 0, values: { '0': '20:00', '1': '书店', '2': '旧铜钥匙秘密细节', '3': '旧铜钥匙', '4': 'AM0001' } },
    ]);
    storage.saveStoryTableDatabase('hero', db);

    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    await call('story_get_state', { pullTurnContext: true });
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '第一层正文。' });

    // Turn 2 reuses the writer; the planner's <recall> staged the plan before the delta pull.
    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    const shared = storage.getSession('default');
    shared.pendingPlotPlan = {
      inputHash: '',
      planText: '【规划指导·占位】',
      recalledCodes: ['AM0001'],
      createdAt: Date.now(),
      storyKey: 'hero',
    };
    storage.saveSession(shared);

    const delta = await call('story_get_state', { pullTurnContext: true });
    expect(delta.turnDelta.recalledLoreText).toContain('旧铜钥匙秘密细节');
    expect(delta.turnDelta.text).toContain('[Recalled Chronicle]');
    expect(delta.turnDelta.text).toContain('[Chronicle AM0001]');

    // Once: the writer now holds the row, so a second pull in the same turn does not repeat it.
    const again = await call('story_get_state', { pullTurnContext: true });
    expect(again.turnDelta.recalledLoreText).toBeUndefined();
    expect(again.turnDelta.text).not.toContain('[Recalled Chronicle]');
  });

  it('scans the recent story turns in the delta like the fresh bundle does', async () => {
    storage.saveLorebook({
      id: 'book-keyword',
      name: '关键词书',
      scanDepth: 4,
      tokenBudget: 4096,
      recursiveScanning: false,
      maxRecursionSteps: 0,
      importedAt: new Date().toISOString(),
      entries: [
        {
          uid: 'k1',
          keys: ['灯塔'],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: 0,
          constant: false,
          content: 'TRIGGERED_BY_PROSE',
          comment: '灯塔',
          enabled: true,
          order: 10,
          position: 'after_char',
        },
      ],
    });
    storage.saveConfig({ activeLorebookIds: ['book-keyword'] });

    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    await call('story_get_state', { pullTurnContext: true });
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '远方的灯塔亮了起来。' });

    // Turn 2's placeholder input has no keyword, but turn 1's prose does: the delta scans the same
    // recent-turn buffer as the fresh bundle, so the entry still reaches the reused writer.
    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    const delta = await call('story_get_state', { pullTurnContext: true });
    expect(delta.turnDelta.triggeredLoreText).toContain('TRIGGERED_BY_PROSE');
  });

  it('delivers new or changed TableDB constant entries to a reused writer, once', async () => {
    storage.saveConfig({ tableDatabase: resolveTableDatabaseConfig({ enabled: true, recentChronicleBlueLightCount: 1 }) });
    const db = createStoryTableDatabaseState('hero', 'hero', buildDefaultTableTemplate());
    applyTableEditCommands(db, ['sheet_chronicle'], [
      { op: 'insertRow', tableIdx: 0, values: { '0': '20:00', '1': '书店', '2': '初始纪要', '3': '初遇', '4': 'AM0001' } },
    ]);
    storage.saveStoryTableDatabase('hero', db);

    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    await call('story_get_state', { pullTurnContext: true });
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '第一层正文。' });

    // No database change yet: the reused writer's delta carries no [Updated World Info].
    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    const before = await call('story_get_state', { pullTurnContext: true });
    expect(before.turnDelta.text).not.toContain('[Updated World Info]');

    // The analyzer writes a new chronicle row: the next pull carries the changed table constants.
    const updated = JSON.parse(JSON.stringify(storage.getStoryTableDatabase('hero')));
    applyTableEditCommands(updated, ['sheet_chronicle'], [
      { op: 'insertRow', tableIdx: 0, values: { '0': '21:00', '1': '码头', '2': '新纪要内容', '3': '码头的船', '4': 'AM0002' } },
    ]);
    storage.saveStoryTableDatabase('hero', updated);
    const after = await call('story_get_state', { pullTurnContext: true });
    expect(after.turnDelta.updatedLoreText).toContain('新纪要内容');
    expect(after.turnDelta.text).toContain('[Updated World Info]');
    const again = await call('story_get_state', { pullTurnContext: true });
    expect(again.turnDelta.text).not.toContain('[Updated World Info]');
  });

  it('delivers planner-promoted lore to a reused writer once across pulls', async () => {
    storage.saveLorebook({
      id: 'book-promo',
      name: '提权书',
      scanDepth: 4,
      tokenBudget: 4096,
      recursiveScanning: false,
      maxRecursionSteps: 0,
      importedAt: new Date().toISOString(),
      entries: [
        {
          uid: 'p1',
          keys: ['不会出现在上下文里的词'],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: 0,
          constant: false,
          content: 'PROMOTED_LORE_TEXT',
          comment: '提权条目',
          enabled: true,
          order: 10,
          position: 'after_char',
        },
      ],
    });
    storage.saveConfig({ activeLorebookIds: ['book-promo'] });

    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    await call('story_get_state', { pullTurnContext: true });
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '第一层正文。' });

    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    const shared = storage.getSession('default');
    shared.pendingPlotPlan = {
      inputHash: '',
      planText: '【规划指导·占位】',
      recalledCodes: [],
      createdAt: Date.now(),
      storyKey: 'hero',
      promotedLore: [{ bookId: 'book-promo', uid: 'p1', comment: '提权条目' }],
    };
    storage.saveSession(shared);

    const delta = await call('story_get_state', { pullTurnContext: true });
    expect(delta.turnDelta.promotedLoreText).toContain('PROMOTED_LORE_TEXT');
    const again = await call('story_get_state', { pullTurnContext: true });
    expect(again.turnDelta.promotedLoreText).toBeUndefined();
  });

  it('retires the planner lease with a kill instruction when the plot planner is switched off', () => {
    const plotOn = { ...resolvePlotPlannerConfig(), enabled: true, contextTurns: 6, includeTableDbContext: false, enableChronicleRecall: false, customPrompt: '' };
    const plotOff = { ...plotOn, enabled: false };
    storage.saveConfig({ plotPlanner: plotOn });
    const plannerConv = 'sub-plot-1';
    markerOf('第一句');
    handleSessionStart(
      { conversationId: plannerConv, rootConversationId: mainWindow, lastUserInput: '[STORY_PLOT_JOB] 执行前置剧情规划并通过 story_update_state 提交结果。' },
      storage,
    );
    expect(storage.getSession('default').plannerLease?.conversationId).toBe(plannerConv);

    storage.saveConfig({ plotPlanner: plotOff });
    const second = markerOf('第二句');
    expect(second).not.toContain('Two-Stage Plot');
    expect(second).toContain(`manage_subagents(Action="kill", ConversationIds=["${plannerConv}"])`);
    expect(storage.getSession('default').plannerLease).toBeUndefined();
  });

  it('retires the writer lease when a floor is appended outside story_commit_turn', async () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    await call('story_get_state', { pullTurnContext: true });
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '第一层正文。' });
    expect(storage.getSession('default').writerLease).toBeDefined();

    const appended = await client.callTool({
      name: 'story_app_call',
      arguments: {
        action: 'story_app_append_turn',
        params: { narrative: '脚本追加的一楼。', userMessage: '脚本输入' },
      },
    });
    expect(appended.isError, JSON.stringify(appended.content)).not.toBe(true);
    expect(storage.getSession('default').writerLease).toBeUndefined();
  });

  it('serves a long plot-planner task prompt to a woken planner in parts', async () => {
    storage.saveLorebook({
      id: 'book-big',
      name: '大书',
      scanDepth: 4,
      tokenBudget: 4096,
      recursiveScanning: false,
      maxRecursionSteps: 0,
      importedAt: new Date().toISOString(),
      entries: Array.from({ length: 12 }, (_, i) => ({
        uid: `b${i}`,
        keys: ['大词'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0 as const,
        constant: false,
        content: '测'.repeat(800),
        comment: `条目${i}`,
        enabled: true,
        order: i,
        position: 'after_char' as const,
      })),
    });
    storage.saveConfig({
      activeLorebookIds: ['book-big'],
      plotPlanner: { ...resolvePlotPlannerConfig(), enabled: true, contextTurns: 6, includeTableDbContext: false, enableChronicleRecall: false, customPrompt: '' },
    });
    markerOf('大词'); // the director enqueues this turn's plot_plan job

    const pullText = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: 'story_get_state', arguments: args });
      const text = (res.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
      return { text, structured: res.structuredContent as Record<string, any> };
    };

    const first = await pullText({ pullAnalyzerJob: true });
    expect(first.structured.jobParts).toBeGreaterThan(1);
    expect(first.structured.jobPart).toBe(1);
    expect(first.text).toContain(`[Task instructions · Part 1/${first.structured.jobParts}`);
    let combined = first.text;
    for (let part = 2; part <= first.structured.jobParts; part += 1) {
      const next = await pullText({ pullAnalyzerJob: true, jobPart: part });
      expect(next.structured.analyzerJob?.jobId).toBe(first.structured.analyzerJob.jobId);
      expect(next.structured.jobPart).toBe(part);
      combined += `\n${next.text}`;
    }
    expect(combined).toContain(
      `[Task instructions · Part ${first.structured.jobParts}/${first.structured.jobParts} — final part`,
    );
    expect(combined).toContain('[Pre-Generation Plot Plan Delivery Contract]');

    // An out-of-range part is refused without touching the active job.
    const beyond = await pullText({ pullAnalyzerJob: true, jobPart: first.structured.jobParts + 1 });
    expect(beyond.structured.analyzerJob).toBeNull();
    expect(beyond.text).toContain(`No part ${first.structured.jobParts + 1}`);

    // Committing the job clears the stored parts.
    const commit = await call('story_update_state', {
      analysisCommit: { jobId: first.structured.analyzerJob.jobId, content: '<plot>大词之后的推进占位</plot>' },
    });
    expect(commit.analysisCommit.ok).toBe(true);
    expect(storage.getSession('default').activeAnalyzerJobParts).toBeUndefined();
  });

  it('injects the turn delta into a woken writer and opens the commit gate without a pull', () => {
    const first = markerOf('第一句');
    bootWriter(turnIdOf(first));
    const second = markerOf('第二句');
    const turnId = turnIdOf(second);
    expect(second).toContain('[Story Director · Turn Router · Reuse]');

    const commitCall = {
      name: 'mcp_tavern-in-agy_tavern-in-agy_story_commit_turn',
      args: { turnId, narrative: '第二层正文。' },
    };
    expect(
      handlePreToolUse({ conversationId: writerConv, rootConversationId: mainWindow, toolCall: commitCall }, storage)
        .decision,
    ).toBe('deny');

    // Waking the leased writer injects the delta through the hook, like its first bundle.
    const wake = { conversationId: writerConv, rootConversationId: mainWindow, lastUserInput: formatLeaseWakeUp('writer', turnId), invocationNum: 1 };
    expect(handlePreInvocation({ ...wake, rootConversationId: 'foreign-root' }, storage)).toEqual({});
    expect(storage.getSession('default').lastDeltaPullTurnId).not.toBe(turnId);
    const injected = handlePreInvocation(wake, storage);
    const text = injected.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? '';
    expect(text).toContain('[Current Story Turn · Delta]');
    expect(text).toContain('第二句');
    expect(storage.getSession('default').lastDeltaPullTurnId).toBe(turnId);

    expect(
      handlePreToolUse({ conversationId: writerConv, rootConversationId: mainWindow, toolCall: commitCall }, storage)
        .decision,
    ).toBe('allow');

    // A later model call of the same turn does not repeat the delta.
    expect(handlePreInvocation({ ...wake, invocationNum: 2 }, storage).injectSteps).toBeUndefined();
  });

  it('injects the plot-planner task into a woken planner instead of a tool result', async () => {
    storage.saveConfig({
      plotPlanner: { ...resolvePlotPlannerConfig(), enabled: true, contextTurns: 6, includeTableDbContext: false, enableChronicleRecall: false, customPrompt: '' },
    });
    const plannerConv = 'sub-plot-1';
    markerOf('第一句');
    handleSessionStart(
      { conversationId: plannerConv, rootConversationId: mainWindow, lastUserInput: '[STORY_PLOT_JOB] 执行前置剧情规划并通过 story_update_state 提交结果。' },
      storage,
    );
    expect(storage.getSession('default').plannerLease?.conversationId).toBe(plannerConv);

    const second = markerOf('第二句');
    expect(second).toContain(`send_message(Recipient="${plannerConv}"`);
    const turnId = turnIdOf(second);
    const wake = { conversationId: plannerConv, rootConversationId: mainWindow, lastUserInput: formatLeaseWakeUp('planner', turnId), invocationNum: 1 };
    const injected = handlePreInvocation(wake, storage);
    const text = injected.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? '';
    expect(text).toContain('[Pre-Generation Plot Plan Delivery Contract]');
    const jobId = text.match(/- jobId:\s*(\S+)/)?.[1] ?? '';
    expect(jobId).toBeTruthy();

    const commit = await call('story_update_state', {
      analysisCommit: { jobId, content: '<plot>注入路径的推进占位</plot>' },
    });
    expect(commit.analysisCommit.ok).toBe(true);
    expect(storage.getSession('default').plannerLease?.turnsServed).toBe(1);

    // The job is gone: a later model call of the same turn injects nothing.
    expect(handlePreInvocation({ ...wake, invocationNum: 2 }, storage).injectSteps).toBeUndefined();
  });

  it('binds the writer by root metadata even when the host delivers the dispatch as a message note, and accepts quoted tool args', () => {
    const first = markerOf('第一句');
    const turnId = turnIdOf(first);
    const liveWriter = 'sub-writer-live';
    // The live host puts the dispatch prompt in a [Message] system note, not in the hook's lastUserInput.
    handleSessionStart(
      { conversationId: liveWriter, rootConversationId: mainWindow, lastUserInput: 'Story Turn Writer' },
      storage,
    );
    expect(storage.getSession('default').writerLease?.conversationId).toBe(liveWriter);
    expect(storage.getSession(liveWriter).writerTurnBinding).toMatchObject({ turnId, rootConversationId: mainWindow });

    // Quoted JSON-string arguments (as the host hands them over) still match the commit gate.
    const gate = handlePreToolUse(
      {
        conversationId: liveWriter,
        rootConversationId: mainWindow,
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: '"tavern-in-agy_tavern-in-agy"',
            ToolName: '"story_commit_turn"',
            Arguments: JSON.stringify({ narrative: '占位正文。' }),
          },
        },
      },
      storage,
    );
    expect(gate.decision).toBe('allow');
    expect(gate.overwrite?.Arguments).toMatchObject({ turnId, narrative: '占位正文。' });

    // Next turn the writer lease is reused and the wake-up injects the delta.
    const second = markerOf('第二句');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    expect(second).toContain(`send_message(Recipient="${liveWriter}"`);
    const wake = handlePreInvocation(
      {
        conversationId: liveWriter,
        rootConversationId: mainWindow,
        lastUserInput: formatLeaseWakeUp('writer', turnIdOf(second)),
        invocationNum: 1,
      },
      storage,
    );
    expect(wake.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n')).toContain('[Current Story Turn · Delta]');
  });

  it('sends a reused planner only what changed since its previous task', async () => {
    storage.saveLorebook({
      id: 'book-lh',
      name: '灯塔书',
      scanDepth: 4,
      tokenBudget: 4096,
      recursiveScanning: false,
      maxRecursionSteps: 0,
      importedAt: new Date().toISOString(),
      entries: [
        {
          uid: 'lh1',
          keys: ['灯塔'],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: 0,
          constant: false,
          content: 'LIGHTHOUSE_LORE_BODY',
          comment: '灯塔',
          enabled: true,
          order: 10,
          position: 'after_char',
        },
      ],
    });
    storage.saveConfig({
      activeLorebookIds: ['book-lh'],
      tableDatabase: resolveTableDatabaseConfig({ enabled: true }),
      plotPlanner: { ...resolvePlotPlannerConfig(), enabled: true, contextTurns: 6, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '', interval: 1 },
    });
    const db = createStoryTableDatabaseState('hero', 'hero', buildDefaultTableTemplate());
    applyTableEditCommands(db, ['sheet_chronicle'], [
      { op: 'insertRow', tableIdx: 0, values: { '0': '20:00', '1': '书店', '2': '初始纪要内容', '3': '初遇', '4': 'AM0001' } },
    ]);
    storage.saveStoryTableDatabase('hero', db);
    const plannerConv = 'sub-plot-1';
    const pdir = path.join(homeDir, '.gemini', 'antigravity', 'brain', plannerConv, '.system_generated', 'logs');
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(
      path.join(pdir, 'transcript.jsonl'),
      JSON.stringify({ type: 'GENERIC', input_tokens: 1200, cache_read_tokens: 300 }) + '\n',
    );
    const injectText = (steps?: Array<{ systemMessage: { systemMessage: string } }>) =>
      (steps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');

    // Turn 1: a freshly spawned planner gets the full task.
    const first = markerOf('灯塔 第一句');
    const boot = handleSessionStart(
      { conversationId: plannerConv, rootConversationId: mainWindow, lastUserInput: '[STORY_PLOT_JOB] 执行前置剧情规划并通过 story_update_state 提交结果。' },
      storage,
    );
    const firstText = injectText(boot.injectSteps);
    expect(firstText).toContain('【世界书索引');
    expect(firstText).toContain('【本轮已命中的世界书词条（全文）】');
    expect(firstText).toContain('LIGHTHOUSE_LORE_BODY');
    // The planner sees the chronicle as a compact index (code, time, summary), not the full rows.
    expect(firstText).toContain('- AM0001');
    expect(firstText).toContain('初遇');
    expect(firstText).not.toContain('【本轮增量任务】');
    const job1 = firstText.match(/- jobId:\s*(\S+)/)?.[1] ?? '';
    expect((await call('story_update_state', { analysisCommit: { jobId: job1, content: '<plot>第一轮推进占位</plot>' } })).analysisCommit.ok).toBe(true);
    const lease1 = storage.getSession('default').plannerLease!;
    expect(lease1.turnsServed).toBe(1);
    expect(lease1.plannerPromptDigests?.index).toBeTruthy();
    expect(lease1.seenLorebookKeys?.length ?? 0).toBeGreaterThan(0);

    // Turn 2: the reused planner gets an incremental task without the unchanged parts.
    // The director runs on a floor cycle (interval 1): advance one committed floor so it is due.
    new StoryLogStore(path.join(dataDir)).appendTurn('hero', { userMessage: 'FIRST_TURN_INPUT', narrative: 'FIRST_TURN_PROSE' });
    const second = markerOf('灯塔 第二句');
    expect(second).toContain(`send_message(Recipient="${plannerConv}"`);
    const wake2 = handlePreInvocation(
      { conversationId: plannerConv, rootConversationId: mainWindow, lastUserInput: formatLeaseWakeUp('planner', turnIdOf(second)), invocationNum: 1 },
      storage,
    );
    const secondText = injectText(wake2.injectSteps);
    expect(secondText).toContain('【本轮增量任务】');
    expect(secondText).toContain('[Pre-Generation Plot Plan Delivery Contract]');
    expect(secondText).toContain('灯塔 第二句');
    expect(secondText).not.toContain('【世界书索引');
    expect(secondText).not.toContain('LIGHTHOUSE_LORE_BODY');
    expect(secondText).not.toContain('初遇');
    expect(secondText).not.toContain('【本轮已命中的世界书词条（全文）】');
    const job2 = secondText.match(/- jobId:\s*(\S+)/)?.[1] ?? '';
    expect((await call('story_update_state', { analysisCommit: { jobId: job2, content: '<plot>第二轮推进占位</plot>' } })).analysisCommit.ok).toBe(true);
    expect(storage.getSession('default').plannerLease?.turnsServed).toBe(2);

    // Turn 3: only the new floor and the new table row are sent.
    new StoryLogStore(path.join(dataDir)).appendTurn('hero', { userMessage: 'NEW_TURN_INPUT', narrative: 'NEW_TURN_PROSE' });
    const updatedDb = JSON.parse(JSON.stringify(storage.getStoryTableDatabase('hero')));
    applyTableEditCommands(updatedDb, ['sheet_chronicle'], [
      { op: 'insertRow', tableIdx: 0, values: { '0': '21:00', '1': '码头', '2': '第二阶段纪要', '3': '码头', '4': 'AM0002' } },
    ]);
    storage.saveStoryTableDatabase('hero', updatedDb);
    const third = markerOf('灯塔 第三句');
    const wake3 = handlePreInvocation(
      { conversationId: plannerConv, rootConversationId: mainWindow, lastUserInput: formatLeaseWakeUp('planner', turnIdOf(third)), invocationNum: 1 },
      storage,
    );
    const thirdText = injectText(wake3.injectSteps);
    expect(thirdText).toContain('【本轮增量任务】');
    expect(thirdText).toContain('- AM0002');
    expect(thirdText).toContain('【近期剧情（新增 1 轮）】');
    expect(thirdText).toContain('NEW_TURN_PROSE');
    expect(thirdText).not.toContain('初遇');
    expect(thirdText).not.toContain('LIGHTHOUSE_LORE_BODY');
  });

  it.each([false, true])('delivers a plain-text writer delta without a wake-up marker (replacement: %s)', async (replace) => {
    const first = markerOf(replace ? (await stageInput('第一轮输入', '甲轮写手文本')).signal : '第一轮输入');
    const t1 = turnIdOf(first);
    if (replace) {
      const boot = handleSessionStart({ conversationId: writerConv, rootConversationId: mainWindow }, storage);
      expect(JSON.stringify(boot)).toContain('甲轮写手文本');
      expect(JSON.stringify(boot)).not.toContain('第一轮输入');
    } else bootWriter(t1);

    // Commit turn 1 via Stop hook (plain_text_stop_hook mode)
    const transcript1 = path.join(homeDir, '.gemini', 'antigravity', 'brain', writerConv, '.system_generated', 'logs', 'transcript.jsonl');
    fs.writeFileSync(
      transcript1,
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'boot' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '第一轮正文内容' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const stop1 = await handleStopHook(
      { conversationId: writerConv, rootConversationId: mainWindow, transcriptPath: transcript1 },
      storage,
    );
    expect(stop1.decision).toBe('continue');
    // Second stop after receipt allows clean exit
    fs.appendFileSync(
      transcript1,
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '✦ 第 #1 楼已落笔至侧边栏' }) + '\n',
      'utf8',
    );
    const stop1Done = await handleStopHook(
      { conversationId: writerConv, rootConversationId: mainWindow, transcriptPath: transcript1, continuationActive: true },
      storage,
    );
    expect(stop1Done).toEqual({});

    // Turn 2: director reuses writerConv
    const second = markerOf(replace ? (await stageInput('第二轮神秘线索', '乙轮写手文本')).signal : '第二轮神秘线索');
    expect(second).toContain('[Story Director · Turn Router · Reuse]');
    expect(second).toContain(`send_message(Recipient="${writerConv}"`);

    // Host delivers send_message out-of-band so lastUserInput is empty (no wake-up marker)
    const wake2 = handlePreInvocation(
      { conversationId: writerConv, rootConversationId: mainWindow, lastUserInput: '', invocationNum: 2 },
      storage,
    );
    const deltaText = (wake2.injectSteps ?? []).map((s) => s.systemMessage?.systemMessage ?? '').join('\n');
    expect(deltaText).toContain(replace ? '乙轮写手文本' : '第二轮神秘线索');
    if (replace) expect(deltaText).not.toMatch(/第二轮神秘线索|甲轮写手文本/);

    // If turn 2 stops BEFORE the model writes any new reply, never commit turn 1's receipt line
    fs.appendFileSync(
      transcript1,
      JSON.stringify({ type: 'USER_INPUT', content: 'wake' }) + '\n',
      'utf8',
    );
    expect(readLatestAssistantReplyFromTranscript(transcript1)).toBeNull();
    const emptyStop2 = await handleStopHook(
      { conversationId: writerConv, rootConversationId: mainWindow, transcriptPath: transcript1 },
      storage,
    );
    expect(emptyStop2).toEqual({});
    expect(new StoryLogStore(dataDir).readTurns('hero')).toHaveLength(1);

    // Once turn 2 produces real prose, Stop hook commits floor #2 cleanly
    fs.appendFileSync(
      transcript1,
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '第二轮正文内容' }) + '\n',
      'utf8',
    );
    const stop2 = await handleStopHook(
      { conversationId: writerConv, rootConversationId: mainWindow, transcriptPath: transcript1 },
      storage,
    );
    expect(stop2.decision).toBe('continue');
    const turns = new StoryLogStore(dataDir).readTurns('hero');
    expect(turns).toHaveLength(2);
    expect(turns[1].narrative).toBe('第二轮正文内容');
    expect(turns.map(turn => turn.userMessage)).toEqual(['第一轮输入', '第二轮神秘线索']);
  });

  it('retires writer immediately after 1 turn when writerLeaseMaxTurns is set to 1 (reuse off)', () => {
    storage.saveConfig({ ...storage.getConfig(), writerLeaseMaxTurns: 1 });
    const first = markerOf('单轮一建第一句');
    bootWriter(turnIdOf(first), 'writer-once-1');
    const shared = storage.getSession('default');
    shared.writerLease!.turnsServed = 1;
    storage.saveSession(shared);

    const second = markerOf('单轮一建第二句');
    expect(second).toContain('[Story Director · Turn Router · Replace]');
    expect(second).toContain('manage_subagents(Action="kill", ConversationIds=["writer-once-1"])');
    expect(second).toContain('invoke_subagent(TypeName="story-writer"');
  });

  it('clears foreign-window leases on /rp bind while keeping same-window leases intact', async () => {
    const first = markerOf('窗口A第一句');
    const firstId = turnIdOf(first);
    bootWriter(firstId);
    await call('story_commit_turn', { turnId: firstId, narrative: '窗口A正文。' });
    expect(storage.getSession('default').writerLease?.rootConversationId).toBe(mainWindow);

    // Re-running /rp in the SAME window must NOT drop its active lease.
    handlePreInvocation({ conversationId: mainWindow, lastUserInput: '/rp' }, storage);
    expect(storage.getSession('default').writerLease?.conversationId).toBe(writerConv);

    // Binding /rp in a DIFFERENT window must clear the old window's leases immediately.
    handlePreInvocation({ conversationId: 'rp-window-2', lastUserInput: '/rp' }, storage);
    expect(storage.getSession('default').writerLease).toBeUndefined();
    expect(storage.getSession('default').plannerLease).toBeUndefined();
  });

  it('never reuses or kills another root window\'s writer/planner leases when dispatching from a new window', async () => {
    storage.saveConfig({
      plotPlanner: {
        ...resolvePlotPlannerConfig(),
        enabled: true,
        contextTurns: 6,
        includeTableDbContext: false,
        enableChronicleRecall: false,
        customPrompt: '',
        interval: 1,
      },
    });
    const plannerConv = 'sub-plot-win1';
    const plannerDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', plannerConv, '.system_generated', 'logs');
    fs.mkdirSync(plannerDir, { recursive: true });
    fs.writeFileSync(
      path.join(plannerDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'GENERIC', input_tokens: 1200, cache_read_tokens: 300 }) + '\n',
    );

    // Window 1 spawns and commits both planner and writer leases.
    const first = markerOf('窗口1第一句');
    const plotBoot = handleSessionStart(
      {
        conversationId: plannerConv,
        rootConversationId: mainWindow,
        lastUserInput: '[STORY_PLOT_JOB] 执行前置剧情规划并通过 story_update_state 提交结果。',
      },
      storage,
    );
    const plotJobId = (plotBoot.injectSteps?.[0]?.systemMessage.systemMessage ?? '').match(/- jobId:\s*(\S+)/)?.[1] ?? '';
    await call('story_update_state', {
      analysisCommit: { jobId: plotJobId, content: '<plot>窗口1规划</plot>' },
    });
    bootWriter(turnIdOf(first));
    await call('story_commit_turn', { turnId: turnIdOf(first), narrative: '窗口1第一楼正文。' });
    expect(storage.getSession('default').writerLease?.rootConversationId).toBe(mainWindow);
    expect(storage.getSession('default').plannerLease?.rootConversationId).toBe(mainWindow);

    // Simulate a second window already RP-bound while the old leases remain in default.json.
    const secondWindow = 'rp-window-2';
    const secondSession = storage.getSession(secondWindow);
    secondSession.rpModeActive = true;
    storage.saveSession(secondSession);

    const win2Marker =
      handlePreInvocation({ conversationId: secondWindow, lastUserInput: '新窗口继续第2楼', invocationNum: 1 }, storage)
        .injectSteps?.[0]?.systemMessage.systemMessage ?? '';

    // Must spawn fresh subagents directly: no cross-window send_message AND no cross-window kill!
    expect(win2Marker).not.toContain(`send_message(Recipient="${writerConv}"`);
    expect(win2Marker).not.toContain(`send_message(Recipient="${plannerConv}"`);
    expect(win2Marker).not.toContain(`ConversationIds=["${writerConv}"]`);
    expect(win2Marker).not.toContain(`ConversationIds=["${plannerConv}"]`);
    expect(win2Marker).toContain('invoke_subagent(TypeName="story-writer"');
    expect(win2Marker).toContain('Role="Story Plot Planner"');
    expect(storage.getSession('default').writerLease).toBeUndefined();
    expect(storage.getSession('default').plannerLease).toBeUndefined();
  });

  it('routes a repeated chat retry exactly once when the host advances its USER_INPUT step', async () => {
    const transcriptPath = path.join(dataDir, 'retry.jsonl');
    const send = (step_index: number, invocationNum = 1) => {
      fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', step_index, content: '继续' }) + '\n');
      return handlePreInvocation({ conversationId: mainWindow, lastUserInput: '继续', invocationNum, transcriptPath }, storage)
        .injectSteps?.[0]?.systemMessage.systemMessage;
    };
    const id = turnIdOf(send(1)!);
    bootWriter(id);
    await call('story_commit_turn', { turnId: id, narrative: '第一楼。' });
    expect(send(1)).toBeUndefined();
    expect(send(2)).toContain('Router · Reuse');
    expect(send(2, 2)).toBeUndefined();
    // No reply. A different transcript step with identical input is a real retry.
    expect(send(3)).toContain('Router · Replace');
    expect(send(3)).toBeUndefined();
  });

  it('revokes in-flight work on window takeover, preserving same-window work and background jobs', async () => {
    const firstId = turnIdOf(markerOf('第一轮'));
    bootWriter(firstId);
    await call('story_commit_turn', { turnId: firstId, narrative: '保留这楼' });
    const second = turnIdOf(markerOf('第二轮'));
    pre('/rp');
    expect(storage.getSession('default').lastTurnPersona).toBeDefined();
    expect(handlePreInvocation({ conversationId: writerConv, lastUserInput: formatLeaseWakeUp('writer', second) }, storage)
      .injectSteps).toBeDefined();
    const shared = storage.getSession('default');
    const job = {
      kind: 'plot_plan', jobId: 'old', createdAt: Date.now(), cardId: 'hero', storyKey: 'hero',
      taskKey: 'plot_plan', presetId: '', displayName: 'plot', source: 'auto', endOrdinal: 1,
    } as const;
    shared.activeAnalyzerJob = job;
    shared.activeAnalyzerJobParts = ['expired'];
    shared.pendingAnalyzerQueue = [job, { ...job, kind: 'table_db', jobId: 'keep' }];
    storage.saveSession(shared);
    handlePreInvocation({ conversationId: 'window-B', lastUserInput: '/rp' }, storage);
    const transcriptPath = path.join(dataDir, 'late.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'PLANNER_RESPONSE', content: '旧窗口迟到的正文' }));
    expect(await handleStopHook({ conversationId: writerConv, transcriptPath }, storage)).toEqual({});
    const state = storage.getSession('default');
    expect(state.activeAnalyzerJob).toBeUndefined();
    expect(state.activeAnalyzerJobParts).toBeUndefined();
    expect(state.pendingAnalyzerQueue?.map(job => job.jobId)).toEqual(['keep']);
    expect(state.activeRpConversationId).toBe('window-B');
    expect(new StoryLogStore(dataDir).readTurns('hero').map(t => t.narrative)).toEqual(['保留这楼']);
  });

  it('keeps reusing a healthy same-window writer across committed turns, and self-heals when a reuse turn never commits', async () => {
    // Turn 1: spawn + commit
    const t1Marker = markerOf('第一轮');
    const t1Id = turnIdOf(t1Marker);
    bootWriter(t1Id);
    await call('story_commit_turn', { turnId: t1Id, narrative: '第一楼正文。' });

    // Turn 2: reuse + commit -> healthy
    const t2Marker = markerOf('第二轮');
    const t2Id = turnIdOf(t2Marker);
    expect(t2Marker).toContain('[Story Director · Turn Router · Reuse]');
    expect(storage.getSession('default').writerLease?.pendingReuseTurnId).toBe(t2Id);
    await call('story_commit_turn', { turnId: t2Id, narrative: '第二楼正文。' });
    expect(storage.getSession('default').writerLease?.pendingReuseTurnId).toBeUndefined();

    // Turn 3: reuse + commit -> healthy (proves normal consecutive reuses are never falsely retired)
    const t3Marker = markerOf('第三轮');
    const t3Id = turnIdOf(t3Marker);
    expect(t3Marker).toContain('[Story Director · Turn Router · Reuse]');
    await call('story_commit_turn', { turnId: t3Id, narrative: '第三楼正文。' });

    // Turn 4: reuse dispatched, but simulate zombie subagent (undelivered, never commits!)
    const t4Marker = markerOf('第四轮被卡住');
    expect(t4Marker).toContain('[Story Director · Turn Router · Reuse]');
    expect(storage.getSession('default').writerLease?.pendingReuseTurnId).toBe(turnIdOf(t4Marker));

    // Turn 5: user retries -> plugin detects uncommitted reuse and replaces the zombie writer instead of looping
    const t5Marker = markerOf('第五轮重试');
    expect(t5Marker).toContain('[Story Director · Turn Router · Replace]');
    expect(t5Marker).not.toContain(`send_message(Recipient="${writerConv}"`);
    expect(t5Marker).toContain('invoke_subagent(TypeName="story-writer"');
    expect(storage.getSession('default').writerLease).toBeUndefined();
  });
});
