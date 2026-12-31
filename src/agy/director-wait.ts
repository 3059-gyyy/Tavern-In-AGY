import type { TavernStorage } from '../core/storage.js';
import { getActiveStoryKey } from '../core/story-log.js';
import { usesMcpOnce } from '../core/story-turn-handoff.js';
import type { TavernConfig } from '../core/types.js';
import { writerAction } from './director-instructions.js';
import type { PreInvocationInput } from './hook-pre-invocation.js';
import type { HookOutput } from './hook-session-start.js';
import { readTailLines } from './transcript-reader.js';

// A server restart can add this one system row between the hook and tool call.
// Never discard an arbitrary intervening message, even one from the system.
function restartNotice(row: Record<string, unknown>): boolean {
  if (row.type !== 'SYSTEM_MESSAGE' || row.source !== 'SYSTEM' || typeof row.content !== 'string') return false;
  const normalized = row.content.replace(/\r\n/g, '\n')
    .replace(/timestamp=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /, 'timestamp=UTC ');
  return normalized === 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n' +
    '<SYSTEM_MESSAGE>\n[Message] timestamp=UTC sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] ' +
    'All your subagents and background tasks have been stopped due to server restart. ' +
    'If you want a subagent to continue working, it needs to be revived by sending it a new message. ' +
    'If resuming work, please check on status and restart as needed.\n</SYSTEM_MESSAGE>';
}

// invocationNum can still be 1 after an asynchronous tool. Require the complete
// adjacent user → router → single action → success chain instead.
function confirmedChild(path: string, stamp: string, action: ReturnType<typeof writerAction>, input: string) {
  const tail = readTailLines(path, 64 * 1024).lines;
  const rows = tail.slice(-4).map(line => JSON.parse(line));
  if (rows.length !== 4) return;
  if (rows[0]?.type === 'SYSTEM_MESSAGE' && tail.length >= 5 && restartNotice(rows[1])) {
    rows.unshift(JSON.parse(tail[tail.length - 5]));
  }
  if (rows.some((row, i) => row?.status !== 'DONE' || row.error || !Number.isSafeInteger(row.step_index) ||
      (i > 0 && row.step_index !== rows[i - 1].step_index + 1) || (i !== rows.length - 2 && row.tool_calls))) return;
  const [user, router] = rows;
  const plan = rows[rows.length - 2], result = rows[rows.length - 1];
  if (user.type !== 'USER_INPUT' || user.source !== 'USER_EXPLICIT' ||
      `${user.step_index}|${user.created_at}` !== stamp || (input && user.content?.trim() !== input) ||
      router.type !== 'SYSTEM_MESSAGE' || router.source !== 'SYSTEM_SDK' || router.content !== action.message ||
      plan.type !== 'PLANNER_RESPONSE' || plan.source !== 'MODEL' ||
      !Array.isArray(plan.tool_calls) || plan.tool_calls.length !== 1 ||
      result.type !== 'GENERIC' || result.source !== 'MODEL' || typeof result.content !== 'string') return;
  // Do not stop a turn carrying a second instruction or a failed tool result.
  if (result.isError || result.is_error || plan.tool_calls[0]?.error) return;
  const { name, args } = plan.tool_calls[0];
  if (name !== action.name || !args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).length !== Object.keys(action.args).length) return;
  // Desktop encodes each string once as JSON. The CLI sends the literal value.
  for (const [key, value] of Object.entries(action.args)) {
    if (args[key] !== value && args[key] !== JSON.stringify(value)) return;
  }
  const body = result.content.replace(/\r\n/g, '\n').replace(/^Created At: [^\n]+\nCompleted At: [^\n]+\n/, '').trim();
  const recipient = action.args.Recipient;
  if (recipient) return body === `Message sent to "${recipient}".` ? recipient : undefined;
  const created = /^Created the following subagent:\n(\{[\s\S]+\})\nThe subagent will send you a message when it has completed its task or requires guidance\. There is no need to poll for its response\.$/.exec(body);
  if (!created) return;
  const id = JSON.parse(created[1]).conversationId;
  if (typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return id;
}

export function skipDirectorWait(
  storage: TavernStorage, config: TavernConfig, payload: PreInvocationInput,
): HookOutput | undefined {
  const root = payload.conversationId;
  const input = payload.lastUserInput?.trim() ?? '';
  if (!usesMcpOnce(config) || !root || root === 'default' || root !== payload.rootConversationId ||
      !payload.transcriptPath || input.startsWith('/')) return;
  try {
    const parent = storage.getSession(root);
    const wait = parent.pendingWriterWait, turn = parent.mcpOnceTurnId;
    if (!parent.rpModeActive || !wait || !turn || !parent.lastDispatchedUserStep) return;
    const action = writerAction(config, turn, wait.recipient);
    const child = confirmedChild(payload.transcriptPath, parent.lastDispatchedUserStep, action, input);
    if (!child || child === root) return;

    // SessionStart and commit can race with this hook. Read shared state last,
    // consume only the parent's one-shot flag and never write the shared session.
    const shared = storage.getSession('default'), lease = shared.writerLease;
    if (shared.lastIssuedCommitId !== turn || shared.directorTurnState !== 'dispatched' ||
        shared.directorOriginConversationId !== root || shared.activeRpConversationId !== root ||
        getActiveStoryKey(config) !== wait.storyKey || shared.activeAnalyzerJob || shared.pendingAnalyzerQueue?.length ||
        (lease && (lease.conversationId !== child || lease.rootConversationId !== root || lease.storyKey !== wait.storyKey)) ||
        (wait.recipient && lease?.pendingReuseTurnId !== turn)) return;
    // A new writer may not have consumed the side-pane input yet.
    if (shared.stagedSidePaneInput && (!shared.activeSubmissionId ||
        shared.stagedSubmissionId !== shared.activeSubmissionId ||
        shared.stagedSidePaneInputAt !== parent.lastDispatchedStagedAt ||
        shared.stagedSidePaneInput !== shared.lastUserInputForCommit)) return;
    parent.pendingWriterWait = undefined;
    storage.saveSession(parent);
    return { terminationBehavior: 'terminate' };
  } catch {
    // Missing or unfamiliar host records keep the ordinary model call.
    return;
  }
}
