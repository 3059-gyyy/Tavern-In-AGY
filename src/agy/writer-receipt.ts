import { hashText } from '../core/prompt-assembler.js';
import { getActiveStoryKey, StoryLogStore } from '../core/story-log.js';
import { usesMcpOnce } from '../core/story-turn-handoff.js';
import type { TavernStorage } from '../core/storage.js';
import type { TavernConfig } from '../core/types.js';
import { formatLeaseWakeUp } from '../core/writer-lease.js';
import { getBackgroundDispatchBudget, hasActiveAnalyzerJobInFlight } from './analyzer-runner.js';
import type { CommitStoryTurnResult } from './commit-turn.js';
import { completionNote, writerAction } from './director-instructions.js';
import type { PreInvocationInput } from './hook-pre-invocation.js';
import type { HookOutput } from './hook-session-start.js';
import { readLastUserInputStamp, resolveConversationTranscriptPath } from './transcript-reader.js';

// Follow the lease, never a conversation id or floor supplied only by a model.
// No receipt path rewrites the shared session: the commit and background queue own it.
function verifiedTurn(storage: TavernStorage, config: TavernConfig) {
  const shared = storage.getSession('default');
  const lease = shared.writerLease;
  const root = lease?.rootConversationId;
  const turn = shared.lastIssuedCommitId;
  if (!turn || !lease || !root || root === lease.conversationId || root === 'default' ||
      shared.directorTurnState !== 'committed' || shared.activeRpConversationId !== root ||
      lease.storyKey !== getActiveStoryKey(config) || shared.turnCount !== lease.servedFloor ||
      shared.stagedSidePaneInput) return;

  const parent = storage.getSession(root);
  if (!parent.rpModeActive || !parent.lastDispatchedUserStep || parent.mcpOnceTurnId !== turn) return;
  const child = storage.getSession(lease.conversationId);
  const binding = child.writerTurnBinding;
  if (!child.isWriterSubagent || child.isAnalyzerSubagent || !binding?.mcpSubmitted ||
      binding.turnId !== turn || binding.rootConversationId !== root ||
      (binding.requiresDelta && shared.lastDeltaPullTurnId !== turn)) return;
  return { parent, child, binding, lease };
}

/** Arm the writer's next hook only after the normal save and analyzer scheduling succeeded. */
export function rememberWriterReceipt(
  storage: TavernStorage,
  caller: { conversationId?: string | null; turnId?: string | null },
  committed: Extract<CommitStoryTurnResult, { ok: true }>,
): boolean {
  try {
    const config = storage.getConfig();
    if (!usesMcpOnce(config) || !committed.storyRevision || !committed.turn.narrative.trim()) return false;
    const active = verifiedTurn(storage, config);
    if (!active || active.binding.receipt || active.binding.turnId !== caller.turnId ||
        active.child.conversationId !== caller.conversationId || active.lease.servedFloor !== committed.turn.index) return false;
    active.binding.receipt = {
      floor: committed.turn.index, savedId: committed.turn.turnId,
      revision: committed.storyRevision, notice: committed.analyzerNotice,
    };
    storage.saveSession(active.child);
    return true;
  } catch {
    // The floor is already on disk. Fall back to a normal MCP reply, never request a second write.
    return false;
  }
}

export function handleWriterReceipt(
  storage: TavernStorage, config: TavernConfig, input: PreInvocationInput,
): HookOutput | undefined {
  if (!usesMcpOnce(config) || !input.conversationId || !input.rootConversationId ||
      input.lastUserInput?.trimStart().startsWith('/')) return;
  try {
    const active = verifiedTurn(storage, config);
    if (!active) return;
    const { parent, child, binding, lease } = active;
    const receipt = binding.receipt;
    if (input.rootConversationId !== parent.conversationId) return;
    const fromChild = input.conversationId === child.conversationId;
    if (fromChild ? receipt?.stopped : input.conversationId !== parent.conversationId) return;
    // A host may update the hook payload before flushing the next USER_INPUT to disk.
    const incoming = input.lastUserInput?.trim();
    if (incoming && hashText(incoming) !== parent.lastUserInputHash) {
      if (!fromChild) return;
      // 写手也可能在保存后收到新指令。只接受本轮的派发或复用消息。
      const { args } = writerAction(config, binding.turnId, binding.requiresDelta ? child.conversationId : undefined);
      if (incoming !== args.Prompt && incoming !== args.Message &&
          !(binding.requiresDelta && incoming === formatLeaseWakeUp('writer', binding.turnId))) return;
    }
    const path = fromChild ? resolveConversationTranscriptPath(parent.conversationId) : input.transcriptPath;
    if (readLastUserInputStamp(path) !== parent.lastDispatchedUserStep) return;

    // 主窗可能先于写手的工具回调醒来。让这次调用照常继续，避免常规去重把
    // committed 提前改为 idle，导致写手随后无法确认刚保存的楼层。
    if (!fromChild && !receipt?.stopped) return {};
    if (!receipt || receipt.floor !== lease.servedFloor) return;
    const log = new StoryLogStore(storage.rootDir);
    if (log.getFileRevision(lease.storyKey)?.revision !== receipt.revision) return;
    if (fromChild) {
      // The commit supplied the floor and revision. Check the last saved id without parsing the whole history.
      if (!log.checkLatestSnapshot(lease.storyKey, receipt.savedId)) return;
      receipt.stopped = true;
      storage.saveSession(child);
      return { terminationBehavior: 'terminate' };
    }

    // Host idle notices can arrive after this hook. The verified child stop is the acknowledgement.
    parent.mcpOnceTurnId = undefined;
    parent.pendingWriterWait = undefined;
    storage.saveSession(parent);
    // 提交到主窗收到回执之间，任务可能被取消或已由另一名分析员接手。
    const budget = receipt.notice ? getBackgroundDispatchBudget(storage) : undefined;
    const notice = budget?.queued && !budget.exhausted && !hasActiveAnalyzerJobInFlight(storage) ? receipt.notice : '';
    const message = completionNote(receipt.floor, notice);
    return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
  } catch {
    // Unreadable state or an unfamiliar host must not stop an invocation.
    return;
  }
}
