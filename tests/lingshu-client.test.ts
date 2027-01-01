import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { parsePresetJson, isLingShuPreset } from '../src/core/preset-parser.js';
import { assembleSessionStart } from '../src/core/prompt-assembler.js';
import { stripPromptOptionBlocks } from '../src/core/regex-engine.js';
import { beginTurnHandoff } from '../src/core/story-turn-handoff.js';
import {
  prepareLingShuForTurn,
  resolveStrictLoopbackLingShuBaseUrl,
} from '../src/agy/lingshu-client.js';
import { buildTurnDelta } from '../src/agy/turn-delta.js';
import { commitStoryTurn } from '../src/agy/commit-turn.js';
import type { CharacterCard } from '../src/core/types.js';

const tempDirs: string[] = [];
const prevEnvUrl = process.env.TAVERN_LINGSHU_URL;

afterEach(() => {
  if (prevEnvUrl === undefined) {
    delete process.env.TAVERN_LINGSHU_URL;
  } else {
    process.env.TAVERN_LINGSHU_URL = prevEnvUrl;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup race
    }
  }
});

function makeLingShuTestPreset() {
  return parsePresetJson(
    {
      prompts: [
        {
          identifier: 'ls_cfg',
          name: 'LingShu Switch',
          role: 'system',
          content:
            '{{.lingshu_v20_enable_foxclock = true}}{{.lingshu_v20_enable_foxchoice = true}}Core LingShu narrative rule.',
          marker: false,
        },
        {
          identifier: 'ls_cot',
          name: 'LingShu CoT',
          role: 'system',
          content: '{{#if .lingshu_v20_enable_foxchoice}}<lingshu slot="native_cot"/>{{/if}}',
          marker: false,
        },
        { identifier: 'chatHistory', name: 'Chat History', role: 'system', content: '', marker: true },
        {
          identifier: 'ls_clock',
          name: 'FoxClock Slot',
          role: 'system',
          content: '{{#if .lingshu_v20_enable_foxclock}}<lingshu slot="foxclock"/>{{/if}}',
          marker: false,
          injection_position: 1,
          injection_depth: 1,
          injection_order: 20,
        },
        {
          identifier: 'ls_choice',
          name: 'FoxChoice Slot',
          role: 'system',
          content: '{{#if .lingshu_v20_enable_foxchoice}}<lingshu slot="foxchoice"/>{{/if}}',
          marker: false,
          injection_position: 1,
          injection_depth: 0,
          injection_order: 50,
        },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'ls_cfg', enabled: true },
            { identifier: 'ls_cot', enabled: true },
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'ls_clock', enabled: true },
            { identifier: 'ls_choice', enabled: true },
          ],
        },
      ],
    },
    { id: 'lingshu-v20-test', name: 'LingShu-V20' },
  );
}

const sampleCard: CharacterCard = {
  id: 'card-ls-1',
  name: '苏狸',
  description: '灵枢阁掌灯人。',
  personality: '敏锐沉静',
  scenario: '雨夜书阁',
  firstMessage: '灯芯轻跳，苏狸抬眼望向来人。<fox_selc>1. 走近书案</fox_selc>',
  systemPrompt: '',
  postHistoryInstructions: '',
  alternateGreetings: [],
  tags: [],
  importedAt: new Date().toISOString(),
};

describe('LingShu local loopback co-processor integration', () => {
  it('strictly enforces 127.0.0.1 / localhost loopback URLs and strips <fox_selc> option blocks', () => {
    expect(resolveStrictLoopbackLingShuBaseUrl('http://127.0.0.1:8787').origin).toBe('http://127.0.0.1:8787');
    expect(resolveStrictLoopbackLingShuBaseUrl('http://localhost:8787').origin).toBe('http://localhost:8787');
    expect(() => resolveStrictLoopbackLingShuBaseUrl('http://0.0.0.0:8787')).toThrow(/non-loopback/);
    expect(() => resolveStrictLoopbackLingShuBaseUrl('http://192.168.1.50:8787')).toThrow(/non-loopback/);
    expect(() => resolveStrictLoopbackLingShuBaseUrl('https://remote.example.com')).toThrow(/http:\/\/ loopback/);

    const stripped = stripPromptOptionBlocks('正文段落。\n<fox_selc>\n1. 推门\n2. 驻足\n</fox_selc>');
    expect(stripped.trim()).toBe('正文段落。');
  });

  it('executes full two-phase prepare -> assembleSessionStart / buildTurnDelta -> commitStoryTurn lifecycle on 127.0.0.1', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-lingshu-test-'));
    tempDirs.push(rootDir);
    const storage = new TavernStorage(rootDir);
    const storyLog = new StoryLogStore(rootDir);

    const preset = makeLingShuTestPreset();
    expect(isLingShuPreset(preset)).toBe(true);
    storage.saveCard(sampleCard);
    storage.savePreset(preset);
    storage.saveConfig({
      enabled: true,
      directorMode: true,
      activeCardId: sampleCard.id,
      activePresetId: preset.id,
      userName: '旅人',
    });

    const prepareBodies: Array<Record<string, unknown>> = [];
    const commitBodies: Array<Record<string, unknown>> = [];

    const mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        if (req.url === '/api/agy/prepare') {
          prepareBodies.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              request_id: 'req_test_001',
              generation_id: 'agy_gen_001',
              injection_messages: {
                native_cot: [{ role: 'system', content: '[灵枢思维链规范]' }],
                foxclock: [{ role: 'system', content: '[当前时刻：子夜三刻]' }],
                foxchoice: [{ role: 'system', content: '[输出 <fox_selc> 选项块]' }],
              },
              injected_modules: ['foxchoice', 'foxclock', 'native_cot'],
              user_tail_text: '[灵枢尾缀提醒：注意环境细节]',
              reply_prefix: '<think>',
              warnings: [],
            }),
          );
          return;
        }
        if (req.url === '/api/agy/commit') {
          commitBodies.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              request_id: body.request_id,
              revision: 2,
              post_hooks_scheduled: true,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    process.env.TAVERN_LINGSHU_URL = `http://127.0.0.1:${port}`;

    try {
      const storyKey = resolveStoryKey(sampleCard.id, 'default');
      const shared = storage.getSession('default');
      shared.pendingDirectorInput = '向苏狸询问古籍下落';
      shared.pendingDirectorInputAt = Date.now();
      const turnId = beginTurnHandoff(shared, storage.getConfig(), storyKey, shared.pendingDirectorInput);
      storage.saveSession(shared);

      const prepared = await prepareLingShuForTurn(storage, {
        pendingUserInput: shared.pendingDirectorInput,
        turnId,
      });
      expect(prepared).not.toBeNull();
      expect(prepared?.requestId).toBe('req_test_001');
      expect(prepareBodies).toHaveLength(1);

      // Verify prepare sent <lingshu slot="..."/> placeholders intact to LingShu backend
      const sentMessages = prepareBodies[0].messages as Array<{ role: string; content: string }>;
      expect(sentMessages.some((m) => m.content.includes('<lingshu slot="foxclock"/>'))).toBe(true);
      expect(sentMessages.some((m) => m.content.includes('<lingshu slot="foxchoice"/>'))).toBe(true);

      const prepFloors = prepareBodies[0].floors as Array<{ msg_id: string; role: string }>;
      expect(prepFloors.map((f) => f.msg_id)).toEqual(['agy_f0', 'agy_t1_u']);

      // Verify SessionStart prompt assembly injects every resolved LingShu slot + tail + prefix
      const reloadedSession = storage.getSession('default');
      const bundle = assembleSessionStart({
        config: storage.getConfig(),
        card: sampleCard,
        preset,
        lorebooks: [],
        session: reloadedSession,
        currentUserInput: '向苏狸询问古籍下落',
      });
      expect(bundle.systemMessage).toContain('[灵枢思维链规范]');
      expect(bundle.systemMessage).toContain('[当前时刻：子夜三刻]');
      expect(bundle.systemMessage).toContain('[输出 <fox_selc> 选项块]');
      expect(bundle.systemMessage).toContain('[灵枢尾缀提醒：注意环境细节]');
      expect(bundle.systemMessage).toContain('[LingShu Continuation Anchor]\n<think>');
      expect(bundle.systemMessage).not.toContain('<lingshu');
      // Opening scene's <fox_selc>1. 走近书案</fox_selc> must be stripped from prompt history
      expect(bundle.systemMessage).not.toContain('1. 走近书案');

      // Verify reused writer TurnDelta also includes dynamic LingShu context
      const delta = buildTurnDelta({ storage, storyKey });
      expect(delta).not.toBeNull();
      expect(delta?.text).toContain('[LingShu Co-Processor Context]');
      expect(delta?.text).toContain('[当前时刻：子夜三刻]');
      expect(delta?.text).toContain('[输出 <fox_selc> 选项块]');

      // Verify commitStoryTurn triggers /api/agy/commit with matching deterministic floor IDs
      const committed = await commitStoryTurn(
        {
          turnId,
          narrative: '苏狸指尖轻叩书脊：「你要找的那卷残谱，就在第三层暗格里。」\n<fox_selc>1. 打开暗格</fox_selc>',
          thought: '确认来人身份无误。',
        },
        storage,
        storyLog,
      );
      expect(committed.ok).toBe(true);
      expect(commitBodies).toHaveLength(1);
      expect(commitBodies[0].request_id).toBe('req_test_001');
      expect(commitBodies[0].status).toBe('ok');
      const commitFloors = commitBodies[0].floors as Array<{ msg_id: string; role: string }>;
      expect(commitFloors.map((f) => f.msg_id)).toEqual(['agy_f0', 'agy_t1_u', 'agy_t1_a']);
      expect(storage.getSession('default').activeLingShuTurn).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('degrades gracefully with zero residual <lingshu/> tags when local LingShu service is offline', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-lingshu-offline-'));
    tempDirs.push(rootDir);
    const storage = new TavernStorage(rootDir);
    const preset = makeLingShuTestPreset();
    storage.saveCard(sampleCard);
    storage.savePreset(preset);
    storage.saveConfig({
      enabled: true,
      directorMode: true,
      activeCardId: sampleCard.id,
      activePresetId: preset.id,
    });

    // Bind and immediately close to guarantee an unused loopback port
    const closedServer = http.createServer();
    await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = closedServer.address();
    const closedPort = typeof addr === 'object' && addr ? addr.port : 59999;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));
    process.env.TAVERN_LINGSHU_URL = `http://127.0.0.1:${closedPort}`;

    const prepared = await prepareLingShuForTurn(storage, { pendingUserInput: '继续' });
    expect(prepared).toBeNull();

    const bundle = assembleSessionStart({
      config: storage.getConfig(),
      card: sampleCard,
      preset,
      lorebooks: [],
      session: storage.getSession('default'),
      currentUserInput: '继续',
    });
    expect(bundle.systemMessage).toContain('Core LingShu narrative rule.');
    expect(bundle.systemMessage).not.toContain('<lingshu');
  });
});
