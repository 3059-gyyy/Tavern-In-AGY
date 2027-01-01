import crypto from 'node:crypto';
import http from 'node:http';
import type {
  CharacterCard,
  Lorebook,
  Preset,
  SessionRuntime,
  StoryTurn,
  TavernConfig,
} from '../core/types.js';
import {
  compareInChatDepthBlocks,
  compilePreset,
  isLingShuPreset,
} from '../core/preset-parser.js';
import type { MacroContext } from '../core/macro-engine.js';
import { scanLorebooks } from '../core/lorebook-engine.js';
import { stripMemorySummaryTags } from '../core/memory-engine.js';
import { splitMvuNarrative } from '../core/mvu-engine.js';
import { stripInitVarBlocks } from '../core/regex-engine.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import type { TavernStorage } from '../core/storage.js';
import { isFreshSubmission } from './submission-scope.js';
import { isAnalyzerSubagentPromptText } from './analyzer-runner.js';

export const DEFAULT_LINGSHU_LOCAL_URL = 'http://127.0.0.1:8787';
const STRICT_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const PREPARE_TIMEOUT_MS = 4500;
const COMMIT_TIMEOUT_MS = 3500;
const ACTIVE_TURN_TTL_MS = 10 * 60 * 1000;

export interface LingShuFloorPayload {
  floor: number;
  msg_id: string;
  swipe_id: number;
  role: 'user' | 'assistant' | 'system';
  name: string;
  is_hidden: boolean;
  content: string;
  content_hash: string;
}

export interface LingShuPrepareResponse {
  ok: boolean;
  request_id?: string;
  generation_id?: string;
  final_messages?: Array<{ role: string; content: string }>;
  injection_messages?: Record<string, Array<{ role?: string; content?: string }>>;
  injected_modules?: string[];
  reply_prefix?: string;
  reasoning_prefix?: string;
  user_tail_text?: string;
  warnings?: string[];
  abort_error?: string;
}

export interface LingShuCommitResponse {
  ok: boolean;
  request_id?: string;
  revision?: number;
  post_hooks_scheduled?: boolean;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Enforces strict local-only security policy: LingShu co-processor calls may ONLY target
 * loopback (`127.0.0.1`, `localhost`, `[::1]`) over plain local HTTP and never any LAN/remote host.
 */
export function resolveStrictLoopbackLingShuBaseUrl(rawUrl?: string): URL {
  const candidate = (rawUrl ?? process.env.TAVERN_LINGSHU_URL ?? DEFAULT_LINGSHU_LOCAL_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid LingShu local URL: ${candidate}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`Strict local-only policy: LingShu bridge only allows local http:// loopback (${candidate})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!STRICT_LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Strict local-only policy: non-loopback LingShu host rejected (${parsed.hostname})`);
  }
  return parsed;
}

export function computeLingShuChatIntegrity(cardId: string, storyKey: string): string {
  const digest = crypto.createHash('sha1').update(`${cardId}::${storyKey}`, 'utf8').digest('hex').slice(0, 16);
  return `agy_${digest}`;
}

function postLoopbackJson<T>(
  endpointPath: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  baseUrlOverride?: string,
): Promise<T | null> {
  let base: URL;
  try {
    base = resolveStrictLoopbackLingShuBaseUrl(baseUrlOverride);
  } catch {
    return Promise.resolve(null);
  }

  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const port = base.port ? Number(base.port) : 8787;
  const hostname = base.hostname === 'localhost' ? '127.0.0.1' : base.hostname.replace(/^\[|\]$/g, '');

  return new Promise<T | null>((resolve) => {
    let settled = false;
    const finish = (val: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const req = http.request(
      {
        protocol: 'http:',
        hostname,
        port,
        path: endpointPath,
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(bodyBuf.byteLength),
          Accept: 'application/json',
          Connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
            finish(null);
            return;
          }
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            finish(JSON.parse(raw) as T);
          } catch {
            finish(null);
          }
        });
        res.on('error', () => finish(null));
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    req.on('error', () => finish(null));
    req.end(bodyBuf);
  });
}

function resolveSelectedOpeningGreeting(
  config: TavernConfig,
  card: CharacterCard,
  storyKey: string,
): { greetingText: string; greetingIndex: number } {
  const allGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const rawIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
  const greetingIndex = Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), rawIdx));
  const rawGreeting = allGreetings[greetingIndex] || card.firstMessage || '';
  const cleaned = stripMemorySummaryTags(stripInitVarBlocks(splitMvuNarrative(rawGreeting).cleanedText)).trim();
  return { greetingText: cleaned, greetingIndex };
}

export function buildLingShuFloors(params: {
  config: TavernConfig;
  card: CharacterCard;
  storyKey: string;
  turns: StoryTurn[];
  userName: string;
  pendingUserInput?: string;
}): LingShuFloorPayload[] {
  const { config, card, storyKey, turns, userName, pendingUserInput } = params;
  const floors: LingShuFloorPayload[] = [];
  const { greetingText, greetingIndex } = resolveSelectedOpeningGreeting(config, card, storyKey);

  if (greetingText) {
    floors.push({
      floor: floors.length,
      msg_id: 'agy_f0',
      swipe_id: greetingIndex,
      role: 'assistant',
      name: card.name,
      is_hidden: false,
      content: greetingText,
      content_hash: sha256Hex(greetingText),
    });
  }

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const turnNo = i + 1;
    const hidden = Boolean(t.hidden);
    const uMsg = t.userMessage?.trim() ?? '';
    if (uMsg) {
      floors.push({
        floor: floors.length,
        msg_id: `agy_t${turnNo}_u`,
        swipe_id: 0,
        role: 'user',
        name: t.userName || userName,
        is_hidden: hidden,
        content: uMsg,
        content_hash: sha256Hex(uMsg),
      });
    }
    if (!t.userOnly) {
      const aMsg = (t.displayNarrative ?? t.narrative ?? '').trim();
      if (aMsg) {
        floors.push({
          floor: floors.length,
          msg_id: `agy_t${turnNo}_a`,
          swipe_id: 0,
          role: 'assistant',
          name: card.name,
          is_hidden: hidden,
          content: aMsg,
          content_hash: sha256Hex(aMsg),
        });
      }
    }
  }

  const trimmedPending = pendingUserInput?.trim() ?? '';
  if (trimmedPending) {
    const nextTurnNo = turns.length + 1;
    floors.push({
      floor: floors.length,
      msg_id: `agy_t${nextTurnNo}_u`,
      swipe_id: 0,
      role: 'user',
      name: userName,
      is_hidden: false,
      content: trimmedPending,
      content_hash: sha256Hex(trimmedPending),
    });
  }

  return floors;
}

function buildLingShuMessagesForPrepare(params: {
  config: TavernConfig;
  card: CharacterCard;
  preset: Preset;
  lorebooks: Lorebook[];
  session: SessionRuntime;
  floors: LingShuFloorPayload[];
  userName: string;
  pendingUserInput: string;
}): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const { config, card, preset, lorebooks, session, floors, userName, pendingUserInput } = params;
  const allBooks = card.embeddedLorebook ? [card.embeddedLorebook, ...lorebooks] : lorebooks;
  const recentTexts = floors.slice(-10).map((f) => f.content);

  const scan = scanLorebooks(allBooks, {
    recentMessages: recentTexts,
    currentTurn: Math.max(1, turnsCountFromFloors(floors)),
    cooldownTurns: config.cooldownTurns,
    injectedLorebookTurns: {},
  });
  const allActiveLore = [...scan.constantBefore, ...scan.constantAfter, ...scan.triggered];
  const wiBefore = allActiveLore
    .filter((x) => x.entry.position === 'before_char')
    .sort((a, b) => a.entry.order - b.entry.order)
    .map((x) => x.entry.content)
    .join('\n');
  const wiAfter = allActiveLore
    .filter((x) => x.entry.position === 'after_char')
    .sort((a, b) => a.entry.order - b.entry.order)
    .map((x) => x.entry.content)
    .join('\n');

  const ctx: MacroContext = {
    char: card.name,
    user: userName,
    persona: config.userPersona,
    scenario: card.scenario,
    vars: { ...session.variables },
    statData: { ...(session.statData ?? {}) },
    lastUserMessage: pendingUserInput || undefined,
    lastMessage: pendingUserInput || undefined,
  };

  const compiled = compilePreset(
    preset,
    ctx,
    {
      worldInfoBefore: wiBefore,
      personaDescription: config.userPersona,
      charDescription: card.description,
      charPersonality: card.personality,
      scenario: card.scenario,
      worldInfoAfter: wiAfter,
      dialogueExamples: card.messageExample,
    },
    { preserveLingShuSlots: true },
  );

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
  if (compiled.staticText.trim()) {
    messages.push({ role: 'system', content: compiled.staticText.trim() });
  }

  const visibleFloors = floors.filter((f) => !f.is_hidden);
  const hasTrailingPendingUser =
    Boolean(pendingUserInput.trim()) &&
    visibleFloors.length > 0 &&
    visibleFloors[visibleFloors.length - 1].role === 'user';
  const priorFloors = hasTrailingPendingUser
    ? visibleFloors.slice(0, -1).slice(-24)
    : visibleFloors.slice(-24);

  for (const f of priorFloors) {
    messages.push({ role: f.role, content: f.content });
  }

  const preUserDepth = compiled.depthBlocks.filter((b) => b.depth >= 1).sort(compareInChatDepthBlocks);
  const postUserDepth = compiled.depthBlocks.filter((b) => b.depth <= 0).sort(compareInChatDepthBlocks);

  for (const blk of preUserDepth) {
    messages.push({ role: blk.role, content: blk.text });
  }
  if (pendingUserInput.trim()) {
    messages.push({ role: 'user', content: pendingUserInput.trim() });
  }
  for (const blk of postUserDepth) {
    messages.push({ role: blk.role, content: blk.text });
  }
  for (const post of compiled.trailingPostBlocks) {
    if (post.trim()) {
      messages.push({ role: 'system', content: post.trim() });
    }
  }
  if (messages.length === 0) {
    messages.push({ role: 'user', content: pendingUserInput.trim() || 'Continue.' });
  }
  return messages;
}

function turnsCountFromFloors(floors: LingShuFloorPayload[]): number {
  return Math.max(1, floors.filter((f) => f.role === 'user').length);
}

function extractSlotOutputs(
  injectionMessages?: Record<string, Array<{ role?: string; content?: string }>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!injectionMessages || typeof injectionMessages !== 'object') return out;
  for (const [moduleId, list] of Object.entries(injectionMessages)) {
    if (!Array.isArray(list)) continue;
    const joined = list
      .map((item) => (typeof item?.content === 'string' ? item.content.trim() : ''))
      .filter(Boolean)
      .join('\n\n');
    if (joined) {
      out[moduleId] = joined;
    }
  }
  return out;
}

export async function prepareLingShuForTurn(
  storage: TavernStorage,
  opts: {
    pendingUserInput?: string;
    turnId?: string;
    targetConversationId?: string;
    baseUrl?: string;
  } = {},
): Promise<SessionRuntime['activeLingShuTurn'] | null> {
  const config = storage.getConfig();
  if (!config.enabled || !config.activeCardId || !config.activePresetId) return null;
  const preset = storage.getPreset(config.activePresetId);
  if (!isLingShuPreset(preset) || !preset) return null;
  const card = storage.getCard(config.activeCardId);
  if (!card) return null;

  const shared = storage.getSession('default');
  const activeSlot = config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const effectiveTurnId = opts.turnId ?? shared.lastIssuedCommitId;

  // Reuse fresh preparation for the exact same turnId & playthrough
  const existing = shared.activeLingShuTurn;
  if (
    existing &&
    existing.storyKey === storyKey &&
    effectiveTurnId &&
    existing.turnId === effectiveTurnId &&
    Date.now() - existing.createdAt < 60_000
  ) {
    if (opts.targetConversationId && opts.targetConversationId !== 'default') {
      const target = storage.getSession(opts.targetConversationId);
      target.activeLingShuTurn = existing;
      storage.saveSession(target);
    }
    return existing;
  }

  const userName =
    shared.lastTurnPersona?.storyKey === storyKey
      ? shared.lastTurnPersona.userName
      : (config.userName || 'User');
  const pendingUserInput = (
    opts.pendingUserInput ??
    shared.pendingDirectorInput ??
    shared.lastUserInputForCommit ??
    ''
  ).trim();

  const storyLog = new StoryLogStore(storage.rootDir);
  const turns = (() => {
    try {
      return storyLog.readTurns(storyKey);
    } catch {
      return [];
    }
  })();
  const lorebooks = storage.getMountedExternalLorebooks({ config, card, storyKey });
  const chatIntegrity = computeLingShuChatIntegrity(card.id, storyKey);
  const floors = buildLingShuFloors({
    config,
    card,
    storyKey,
    turns,
    userName,
    pendingUserInput,
  });
  const messages = buildLingShuMessagesForPrepare({
    config,
    card,
    preset,
    lorebooks,
    session: shared,
    floors,
    userName,
    pendingUserInput,
  });

  const res = await postLoopbackJson<LingShuPrepareResponse>(
    '/api/agy/prepare',
    {
      chat_integrity: chatIntegrity,
      chat_id: storyKey,
      char_name: card.name,
      user_name: userName,
      gen_type: 'normal',
      model: 'antigravity-native',
      floors,
      messages,
    },
    PREPARE_TIMEOUT_MS,
    opts.baseUrl,
  );

  if (!res || !res.ok || !res.request_id) {
    // Clear stale turn from an earlier round if LingShu is currently offline so old slots never leak
    if (shared.activeLingShuTurn) {
      shared.activeLingShuTurn = undefined;
      storage.saveSession(shared);
    }
    return null;
  }

  const prepared: NonNullable<SessionRuntime['activeLingShuTurn']> = {
    requestId: res.request_id,
    chatIntegrity,
    storyKey,
    charName: card.name,
    userName,
    slotOutputs: extractSlotOutputs(res.injection_messages),
    ...(res.reply_prefix?.trim() ? { replyPrefix: res.reply_prefix.trim() } : {}),
    ...(res.user_tail_text?.trim() ? { userTailText: res.user_tail_text.trim() } : {}),
    ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
    createdAt: Date.now(),
  };

  shared.activeLingShuTurn = prepared;
  storage.saveSession(shared);
  if (opts.targetConversationId && opts.targetConversationId !== 'default') {
    const target = storage.getSession(opts.targetConversationId);
    target.activeLingShuTurn = prepared;
    storage.saveSession(target);
  }
  return prepared;
}

export async function prepareLingShuForSessionStartHook(
  payload: { conversationId?: string; lastUserInput?: string },
  storage: TavernStorage,
): Promise<void> {
  const config = storage.getConfig();
  if (!config.enabled || !config.activeCardId || !config.activePresetId) return;
  const preset = storage.getPreset(config.activePresetId);
  if (!isLingShuPreset(preset)) return;

  const convId = payload.conversationId || 'default';
  const session = storage.getSession(convId);
  const shared = convId === 'default' ? session : storage.getSession('default');

  if (isAnalyzerSubagentPromptText(payload.lastUserInput)) return;

  if (config.directorMode) {
    const hasFreshDirectorInput =
      Boolean(shared.pendingDirectorInput) && isFreshSubmission(shared.pendingDirectorInputAt);
    if (!hasFreshDirectorInput || session.isWriterSubagent || session.isAnalyzerSubagent) return;
    await prepareLingShuForTurn(storage, {
      pendingUserInput: shared.pendingDirectorInput,
      turnId: shared.lastIssuedCommitId,
      targetConversationId: convId,
    });
    return;
  }

  if (!session.rpModeActive && !config.statelessPerTurn) return;
  await prepareLingShuForTurn(storage, {
    pendingUserInput: payload.lastUserInput,
    targetConversationId: convId,
  });
}

export async function prepareLingShuForPreInvocationHook(
  payload: { conversationId?: string; lastUserInput?: string },
  storage: TavernStorage,
): Promise<void> {
  const config = storage.getConfig();
  if (!config.enabled || !config.activeCardId || !config.activePresetId) return;
  const preset = storage.getPreset(config.activePresetId);
  if (!isLingShuPreset(preset)) return;

  const convId = payload.conversationId || 'default';
  const session = storage.getSession(convId);
  const shared = convId === 'default' ? session : storage.getSession('default');
  const lastUserInput = (payload.lastUserInput ?? '').trim();

  if (config.directorMode) {
    // Only prepare during PreInvocation when waking a leased writer subagent for an active turn
    const activeTurnId = shared.lastIssuedCommitId;
    const isLeasedWriterWake =
      convId !== 'default' &&
      Boolean(activeTurnId) &&
      shared.directorTurnState === 'dispatched' &&
      shared.writerLease?.conversationId === convId &&
      shared.lastDeltaPullTurnId !== activeTurnId;
    if (!isLeasedWriterWake) return;
    await prepareLingShuForTurn(storage, {
      pendingUserInput: shared.pendingDirectorInput ?? shared.lastUserInputForCommit,
      turnId: activeTurnId,
      targetConversationId: convId,
    });
    return;
  }

  if (!lastUserInput || /^\/[a-z0-9_-]+(?:\s|$)/i.test(lastUserInput)) return;
  if (!session.rpModeActive && !config.statelessPerTurn) return;
  await prepareLingShuForTurn(storage, {
    pendingUserInput: lastUserInput,
    targetConversationId: convId,
  });
}

export async function commitLingShuTurnIfActive(params: {
  storage: TavernStorage;
  storyLog: StoryLogStore;
  storyKey: string;
  rawNarrative: string;
  thought?: string | null;
  baseUrl?: string;
}): Promise<LingShuCommitResponse | null> {
  const { storage, storyLog, storyKey, rawNarrative, thought, baseUrl } = params;
  const config = storage.getConfig();
  const shared = storage.getSession('default');
  const activeTurn = shared.activeLingShuTurn;
  const preset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
  const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;

  const hasFreshActiveTurn =
    Boolean(activeTurn) &&
    activeTurn!.storyKey === storyKey &&
    Date.now() - activeTurn!.createdAt <= ACTIVE_TURN_TTL_MS;

  if (!hasFreshActiveTurn && !isLingShuPreset(preset)) {
    return null;
  }

  if (shared.activeLingShuTurn) {
    shared.activeLingShuTurn = undefined;
    storage.saveSession(shared);
  }

  if (!card) return null;

  const userName = activeTurn?.userName ?? (config.userName || 'User');
  const chatIntegrity = activeTurn?.chatIntegrity ?? computeLingShuChatIntegrity(card.id, storyKey);
  const turns = (() => {
    try {
      return storyLog.readTurns(storyKey);
    } catch {
      return [];
    }
  })();
  const floors = buildLingShuFloors({
    config,
    card,
    storyKey,
    turns,
    userName,
  });

  const lastCommittedTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
  const settledReplyText =
    (lastCommittedTurn && !lastCommittedTurn.userOnly
      ? (lastCommittedTurn.displayNarrative ?? lastCommittedTurn.narrative)
      : undefined) || rawNarrative;

  return postLoopbackJson<LingShuCommitResponse>(
    '/api/agy/commit',
    {
      request_id: activeTurn?.requestId ?? '',
      chat_integrity: chatIntegrity,
      chat_id: storyKey,
      char_name: card.name,
      user_name: userName,
      gen_type: 'normal',
      status: 'ok',
      reply_text: settledReplyText,
      reasoning_text: thought ?? '',
      floors,
    },
    COMMIT_TIMEOUT_MS,
    baseUrl,
  );
}
