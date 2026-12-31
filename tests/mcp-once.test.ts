import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { clearPendingAnalyzerQueue, MAX_BACKGROUND_DISPATCHES_PER_TURN } from '../src/agy/analyzer-runner.js';
import { handlePreToolUse } from '../src/agy/hook-pre-tool-use.js';
import { handleStopHook } from '../src/agy/hook-stop.js';
import { createDefaultConfig, resolvePeriodicAnalyzerConfig, resolveTableDatabaseConfig } from '../src/core/types.js';
import { prose, root, story, writer, writerFixture } from './mcp-once.fixture.js';

describe('MCP single submission', () => {
  const f = writerFixture();

  it('is opt-in through the existing settings action', async () => {
    expect(createDefaultConfig().writerCommitMode).toBe('plain_text_stop_hook');
    f.storage.saveConfig({ writerCommitMode: 'mcp_tool' });
    const result = await f.call('story_app_call', {
      action: 'story_app_update_config', params: { writerCommitMode: 'mcp_once' },
    });
    expect(result.isError).not.toBe(true);
    expect(f.storage.getConfig().writerCommitMode).toBe('mcp_once');
  });

  it('ends only the saved writer invocation and gives the parent a single short receipt across reuse', async () => {
    for (const floor of [1, 2]) {
      const marker = f.dispatch(floor * 10);
      expect(marker).toContain(floor === 1 ? 'invoke_subagent' : 'send_message');
      if (floor === 1) f.boot();
      else {
        expect(f.tool({ narrative: prose }).decision).toBe('deny');
        expect(JSON.stringify(f.pre(writer))).toContain('Current Story Turn');
      }
      expect(f.pre(writer).terminationBehavior).toBeUndefined();
      const saved = await f.commit();
      expect(JSON.stringify(saved)).not.toContain(prose);
      expect(f.log.readTurns(story)).toHaveLength(floor);
      expect(f.log.readTurns(story).at(-1)?.narrative).toBe(prose);
      expect(f.shared().writerLease).toMatchObject({ conversationId: writer, turnsServed: floor });
      expect(f.pre(writer)).toEqual({ terminationBehavior: 'terminate' });
      expect(f.pre(writer).terminationBehavior).toBeUndefined();
      const note = f.pre().injectSteps?.[0].systemMessage.systemMessage;
      expect(note).toContain(`第 #${floor} 楼已保存`);
      expect(note).not.toContain(prose);
      expect(f.pre().injectSteps).toBeUndefined();
    }
  });

  it('keeps the configured lease and sends a new world book entry once across real commits', async () => {
    f.storage.saveCard({
      ...f.storage.getCard(story)!,
      embeddedLorebook: {
        id: 'signals', name: '航海', scanDepth: 4, tokenBudget: 4096, recursiveScanning: false,
        maxRecursionSteps: 0, importedAt: new Date().toISOString(),
        entries: [{
          uid: 'flag', keys: ['信号旗'], secondaryKeys: [], selective: false, selectiveLogic: 0,
          constant: false, content: '白旗表示等潮。', comment: '旗语', enabled: true, order: 10, position: 'after_char',
        }],
      },
    });
    const limit = f.storage.getConfig().writerLeaseMaxTurns!;
    for (let floor = 1; floor <= limit; floor++) {
      const marker = f.dispatch(floor * 10, floor === 1 ? '到港' : '看看信号旗');
      if (floor === 1) f.boot();
      else {
        expect(marker).toContain('Turn Router · Reuse');
        const delta = JSON.stringify(f.pre(writer));
        expect(delta).toContain('Current Story Turn');
        expect(delta.includes('白旗表示等潮。')).toBe(floor === 2);
      }
      await f.commit();
      expect(f.pre(writer).terminationBehavior).toBe('terminate');
      expect(JSON.stringify(f.pre())).toContain(`第 #${floor} 楼已保存`);
    }
    expect(f.log.readTurns(story)).toHaveLength(limit);
    expect(f.dispatch((limit + 1) * 10)).toContain('Turn Router · Replace');
  });

  it('keeps the writer prefix and never replays saved prose in a reuse delta', async () => {
    const anchor = 'STATIC_HARBOUR_173';
    f.storage.saveCard({ ...f.storage.getCard(story)!, description: anchor });
    f.dispatch(1, 'FIRST_INPUT_13');
    const initial = JSON.stringify(f.boot());
    expect(initial).toContain(anchor);
    expect(initial).toContain('FIRST_INPUT_13');
    await f.commit();
    f.pre(writer);
    f.pre();
    const lease = f.shared().writerLease!;
    expect(f.dispatch(11, 'NEXT_INPUT_14')).toContain('send_message');
    const delta = JSON.stringify(f.pre(writer));
    expect(delta).toContain('NEXT_INPUT_14');
    for (const old of [anchor, prose, 'FIRST_INPUT_13']) expect(delta).not.toContain(old);
    expect(f.shared().writerLease?.contextSignature).toEqual(lease.contextSignature);
    expect(JSON.stringify(f.pre(writer))).not.toContain('NEXT_INPUT_14');
  });

  it('retires a writer at the context limit even before the turn ceiling', async () => {
    f.dispatch();
    f.boot();
    await f.commit();
    f.pre(writer);
    f.pre();
    const s = f.shared();
    s.writerLease!.contextTokens = 100_000;
    f.storage.saveSession(s);
    expect(f.dispatch(11)).toContain('Turn Router · Replace');
  });

  it('does not answer a new parent input with a receipt while the transcript is behind', async () => {
    f.dispatch();
    f.boot();
    await f.commit();
    expect(f.pre(writer).terminationBehavior).toBe('terminate');
    expect(JSON.stringify(f.pre(root, '换个方向'))).not.toContain('Local writer receipt');
    expect(f.log.readTurns(story)).toHaveLength(1);
  });

  it('preserves the save if the parent wakes before the writer post-tool hook', async () => {
    f.dispatch();
    f.boot();
    await f.commit();
    expect(f.pre(root, '继续')).toEqual({});
    expect(f.pre(writer)).toEqual({ terminationBehavior: 'terminate' });
    expect(JSON.stringify(f.pre(root, '继续'))).toContain('第 #1 楼已保存');
    expect(f.pre(root, '继续')).toEqual({});
    expect(f.log.readTurns(story)).toHaveLength(1);
  });

  it('does not stop a new instruction sent to the same writer after saving', async () => {
    f.dispatch();
    f.boot();
    await f.commit();
    expect(f.pre(writer, '上一轮的记录有问题，请检查。').terminationBehavior).toBeUndefined();
    expect(f.pre().injectSteps).toBeUndefined();
  });

  it('binds eager and JSON-quoted lazy tools to the actual writer and preserves the payload', () => {
    f.dispatch();
    f.boot();
    const input = { conversationId: 'other', turnId: f.turn(), narrative: prose, mood: '平静' };
    expect(f.tool(input).overwrite).toMatchObject({ conversationId: writer, turnId: f.turn() });
    const lazy = handlePreToolUse({
      conversationId: writer, rootConversationId: root,
      toolCall: { name: 'call_mcp_tool', args: {
        ServerName: JSON.stringify('tavern-in-agy_tavern-in-agy'),
        ToolName: JSON.stringify('story_commit_turn'), Arguments: JSON.stringify(input),
      } },
    }, f.storage);
    expect(lazy.overwrite).toEqual({ Arguments: { ...input, conversationId: writer } });
    expect(f.tool({ narrative: ' ' }).decision).toBe('deny');
    expect(f.tool({ ...input, turnId: 'old' }).decision).toBe('deny');
    f.storage.saveSession({ ...f.shared(), directorOriginConversationId: 'other' });
    expect(f.tool(input).decision).toBe('deny');
  });

  it('does not create a receipt for empty, stale or duplicate commits', async () => {
    f.dispatch();
    f.boot();
    for (const args of [{ narrative: ' ', turnId: f.turn() }, { narrative: prose, turnId: 'old' }]) {
      expect((await f.call('story_commit_turn', { ...args, conversationId: writer })).isError).toBe(true);
      expect(f.log.readTurns(story)).toHaveLength(0);
      expect(f.pre(writer).terminationBehavior).toBeUndefined();
    }
    await f.commit();
    expect((await f.call('story_commit_turn', {
      narrative: prose, turnId: f.turn(), conversationId: writer,
    })).isError).toBe(true);
    expect(f.log.readTurns(story)).toHaveLength(1);
    expect(f.pre(writer)).toEqual({ terminationBehavior: 'terminate' });
  });

  it.each(['new input', 'slot', 'edited file', 'owner', 'mode', 'missing transcript'])(
    'preserves ordinary completion after a change to %s',
    async change => {
      f.dispatch();
      f.boot();
      await f.commit();
      if (change === 'new input') f.append(f.user(20));
      if (change === 'slot') f.storage.saveConfig({ activeChatSlots: { [story]: 'another' } });
      if (change === 'edited file') f.log.editTurn(story, f.log.readTurns(story)[0].turnId, '另外一份正文');
      if (change === 'owner') f.storage.saveSession({ ...f.shared(), activeRpConversationId: 'other' });
      if (change === 'mode') f.storage.saveConfig({ writerCommitMode: 'mcp_tool' });
      if (change === 'missing transcript') fs.unlinkSync(f.transcript());
      expect(f.pre(writer).terminationBehavior).toBeUndefined();
      expect(f.pre().injectSteps).toBeUndefined();
    },
  );

  it('keeps the ordinary MCP result if no host binding can confirm the tool caller', async () => {
    f.dispatch();
    f.boot();
    const result = await f.call('story_commit_turn', { turnId: f.turn(), narrative: prose });
    expect(result.structuredContent).toMatchObject({ committedTurn: { narrative: prose } });
    expect(f.pre(writer).terminationBehavior).toBeUndefined();
    expect(f.pre().injectSteps).toBeUndefined();
  });

  it('does not trust a caller-supplied conversation id without PreToolUse', async () => {
    f.dispatch();
    f.boot();
    const result = await f.call('story_commit_turn', {
      narrative: prose, turnId: f.turn(), conversationId: writer,
    });
    expect(result.structuredContent).toMatchObject({ committedTurn: { narrative: prose } });
    expect(f.pre(writer).terminationBehavior).toBeUndefined();
  });

  it('delivers the real pending analysis marker once and leaves the jobs for the analyzer', async () => {
    f.storage.saveConfig({
      tableDatabase: resolveTableDatabaseConfig({ enabled: true, autoUpdateFrequency: 1 }),
      periodicAnalyzer: resolvePeriodicAnalyzerConfig({ executor: 'subagent', subagentModel: 'flash' }),
    });
    f.dispatch();
    f.boot();
    const result = await f.commit();
    const pending = f.shared().pendingAnalyzerQueue;
    expect(pending?.length).toBeGreaterThan(0);
    const tag = `[PENDING_ANALYSIS:${pending?.length} model=flash]`;
    expect(JSON.stringify(result.content)).toContain(tag);
    expect(f.pre(writer)).toEqual({ terminationBehavior: 'terminate' });
    expect(JSON.stringify(f.pre())).toContain(tag);
    expect(f.pre().injectSteps).toBeUndefined();
    expect(f.shared().pendingAnalyzerQueue).toEqual(pending);
  });

  it('cannot acknowledge the last save from another root or after replacing its candidate', async () => {
    f.dispatch();
    f.boot();
    await f.commit();
    expect(f.pre('other')).toEqual({});
    expect(f.pre(writer)).toEqual({ terminationBehavior: 'terminate' });
    f.log.editTurn(story, f.log.readTurns(story)[0].turnId, '换过的正文');
    expect(f.pre().injectSteps).toBeUndefined();
  });

  it.each(['canceled', 'in flight', 'over budget'])('skips analysis when the queue is %s by receipt time', async state => {
    f.storage.saveConfig({
      tableDatabase: resolveTableDatabaseConfig({ enabled: true, autoUpdateFrequency: 1 }),
      periodicAnalyzer: resolvePeriodicAnalyzerConfig({ executor: 'subagent' }),
    });
    f.dispatch();
    f.boot();
    await f.commit();
    expect(f.pre(writer).terminationBehavior).toBe('terminate');
    const shared = f.shared();
    const pending = shared.pendingAnalyzerQueue?.[0];
    expect(pending).toBeDefined();
    if (state === 'canceled') clearPendingAnalyzerQueue(f.storage);
    if (state === 'in flight') f.storage.saveSession({ ...shared, activeAnalyzerJob: { ...pending!, jobId: 'running' } });
    if (state === 'over budget') f.storage.saveSession({ ...shared, analyzerDispatchCount: MAX_BACKGROUND_DISPATCHES_PER_TURN });
    const note = f.pre().injectSteps?.[0].systemMessage.systemMessage;
    expect(note).toContain('第 #1 楼已保存');
    expect(note).not.toContain('invoke_subagent');
  });

  it.each(['story-writer-enhanced', 'self'] as const)('keeps ordinary MCP for %s', async directorSubagentType => {
    f.storage.saveConfig({ directorSubagentType });
    f.dispatch();
    f.boot();
    const result = await f.commit();
    expect(result.structuredContent).toMatchObject({ committedTurn: { narrative: prose } });
    expect(f.pre(writer).terminationBehavior).toBeUndefined();
  });

  it('preserves classic MCP and starts a new writer when changing delivery contracts', async () => {
    f.storage.saveConfig({ writerCommitMode: 'mcp_tool' });
    f.dispatch();
    f.boot();
    const result = await f.commit();
    expect(result.structuredContent).toMatchObject({ committedTurn: { narrative: prose } });
    expect(f.pre(writer).terminationBehavior).toBeUndefined();
    f.storage.saveConfig({ writerCommitMode: 'mcp_once' });
    expect(f.dispatch(10)).toContain('invoke_subagent');
  });

  it.each(['story-writer-enhanced', 'self'] as const)(
    'retires the no-tools %s writer when switching from plain text to MCP fallback',
    async directorSubagentType => {
      f.storage.saveConfig({ directorSubagentType, writerCommitMode: 'plain_text_stop_hook' });
      f.dispatch();
      expect(JSON.stringify(f.boot())).toContain('Plain-Text Stop-Hook Delivery Mode Active');
      const transcriptPath = f.transcript(writer);
      fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: prose }) + '\n');
      const saved = await handleStopHook({ conversationId: writer, transcriptPath }, f.storage);
      expect(saved.decision).toBe('continue');
      expect(f.log.readTurns(story)).toHaveLength(1);

      const result = await f.call('story_app_call', {
        action: 'story_app_update_config', params: { writerCommitMode: 'mcp_once' },
      });
      expect(result.isError).not.toBe(true);
      expect(f.dispatch(10)).toContain('Turn Router · Replace');
    },
  );
});
