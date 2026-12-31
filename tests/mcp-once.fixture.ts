import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { handlePreToolUse } from '../src/agy/hook-pre-tool-use.js';
import { handleSessionStart } from '../src/agy/hook-session-start.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore } from '../src/core/story-log.js';
import { formatWriterDispatch } from '../src/core/story-turn-handoff.js';

export const root = 'rp-test';
export const writer = '7bc4518a-b3c1-47aa-982c-bddddbc323ba';
export const story = 'harbour';
export const prose = '港口的雾散了，船长摇了三次铃。';

export function writerFixture() {
  let home: string;
  let storage: TavernStorage;
  let client: Client;
  let server: (typeof import('../src/agy/mcp-server.js'))['server'];
  const transcript = (id = root) =>
    path.join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const append = (...rows: object[]) => fs.appendFileSync(transcript(), rows.map(r => JSON.stringify(r) + '\n').join(''));
  const shared = () => storage.getSession('default');
  const turn = () => shared().lastIssuedCommitId!;
  const pre = (id = root, input = '') => handlePreInvocation({
    conversationId: id, rootConversationId: root, transcriptPath: transcript(id), lastUserInput: input, invocationNum: 1,
  }, storage);

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-writer-'));
    vi.resetModules();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('TAVERN_DATA_DIR', path.join(home, 'data'));
    vi.stubEnv('TAVERN_APP_HTML', path.resolve('src/ui/index.html'));
    for (const id of [root, writer]) {
      fs.mkdirSync(path.dirname(transcript(id)), { recursive: true });
      fs.writeFileSync(transcript(id), '');
    }
    storage = new TavernStorage();
    storage.saveCard({
      id: story, name: '港口', description: '听潮', personality: '', scenario: '', firstMessage: '早上好',
      messageExample: '', systemPrompt: '', postHistoryInstructions: '', creatorNotes: '', tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: story, enabled: true, directorMode: true, writerCommitMode: 'mcp_once' });
    ({ server } = await import('../src/agy/mcp-server.js'));
    client = new Client({ name: 'writer-test', version: '1' });
    const [host, app] = InMemoryTransport.createLinkedPair();
    await server.connect(host);
    await client.connect(app);
    pre(root, '/rp');
  });
  afterEach(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const user = (step: number, content = '继续') => ({
    type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', step_index: step, content,
    created_at: '2026-01-01T10:00:00Z',
  });
  const dispatch = (step = 1, input = '继续') => {
    append(user(step, input));
    return pre(root, input).injectSteps?.[0]?.systemMessage.systemMessage ?? '';
  };
  const boot = () => handleSessionStart({
    conversationId: writer, rootConversationId: root, lastUserInput: formatWriterDispatch(turn(), storage.getConfig().writerCommitMode),
  }, storage);
  const tool = (args: object) => handlePreToolUse({
    conversationId: writer, rootConversationId: root,
    toolCall: { name: 'mcp_tavern-in-agy_tavern-in-agy_story_commit_turn', args },
  }, storage);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const commit = async () => {
    const args = { narrative: prose, turnId: turn(), location: '港口' };
    const gate = tool(args);
    expect(gate.decision).toBe('allow');
    const result = await call('story_commit_turn', { ...args, ...gate.overwrite });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result;
  };
  return {
    shared, turn, transcript, user, append, pre, dispatch, boot, tool, call, commit,
    get storage() { return storage; },
    get log() { return new StoryLogStore(storage.rootDir); },
  };
}
