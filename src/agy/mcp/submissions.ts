import { z } from 'zod';
import { clearTurnHandoff } from '../../core/story-turn-handoff.js';
import { DEFAULT_SESSION_ID, getActiveStoryKey, type ActionContext } from './context.js';
import { APP_ONLY_META } from './registry.js';

type Dependencies = Pick<ActionContext, 'registerAppAction' | 'storage' | 'storyLog' | 'getHeavySubsystems'>;

// 这里只暂存或撤销请求。导演唤醒后由钩子绑定这次提交，写入回复走 commitStoryTurn。
export function registerSubmissionActions(deps: Dependencies) {
  const { registerAppAction, storage, storyLog, getHeavySubsystems } = deps;

  registerAppAction(
    'story_app_stage_director_input',
    {
      title: 'Stage Real User Input for Director Mode',
      description:
        'Stages the real user turn text and any pre-generation helper-script prompt injections locally so the side-pane reader can send only a minimal floor-trigger signal to the main director chat.',
      inputSchema: {
        text: z.string().optional(),
        submissionId: z.string().uuid().optional(),
        paneId: z.string().optional(),
        companionId: z.string().optional(),
        promptsOnly: z.boolean().optional(),
        source: z.enum(['ui', 'im']).optional(),
        imTarget: z.object({
          provider: z.enum(['telegram', 'feishu', 'discord', 'matrix']),
          chatId: z.string(),
          receiveIdType: z.enum(['chat_id', 'open_id']).optional(),
          replyToMessageId: z.string().optional(),
        }).optional(),
        injectedPrompts: z.array(z.object({
          id: z.string(),
          content: z.string(),
          position: z.string().optional(),
          depth: z.number().optional(),
          role: z.enum(['system', 'user', 'assistant']).optional(),
          should_scan: z.boolean().optional(),
        })).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ text, submissionId, paneId, companionId, promptsOnly, source, imTarget, injectedPrompts }) => {
      const trimmed = (text ?? '').trim();
      const now = Date.now();
      const session = storage.getSession(DEFAULT_SESSION_ID);
      // Stage ONLY into stagedSidePaneInput (never pendingDirectorInput directly) so unbound / failed sends
      // can never hijack unrelated sessions or subagents; PreInvocation promotes it only after verifying rpModeActive.
      if (!promptsOnly) {
        session.stagedSidePaneInput = trimmed || undefined;
        session.stagedSidePaneInputAt = trimmed ? now : undefined;
        session.stagedSubmissionId = trimmed ? submissionId : undefined;
        session.stagedPaneId = trimmed ? paneId?.trim() || undefined : undefined;
        session.stagedCompanionId = trimmed ? companionId?.trim() || undefined : undefined;
        session.lastTurnSource = source ?? 'ui';
        session.lastTurnImTarget = source === 'im' ? imTarget : undefined;
      }
      const cleanedPrompts = (injectedPrompts ?? []).filter((p) => p && typeof p.content === 'string' && p.content.trim().length > 0);
      session.stagedScriptPrompts = cleanedPrompts.length > 0 ? cleanedPrompts : undefined;
      session.stagedScriptPromptsAt = cleanedPrompts.length > 0 ? now : undefined;
      storage.saveSession(session);
      // The side pane only holds the latest 200 turns, so it cannot number the next floor on its own.
      // Count the whole log here so its trigger signal matches the index the next commit will get.
      const nextTurnIndex = promptsOnly ? undefined : storyLog.readTurns(getActiveStoryKey(storage.getConfig())).length + 1;
      // IM process output (relay / sidebar path): post the quiet "正在构思…" placeholder for this floor.
      if (!promptsOnly && source === 'im' && imTarget) {
        void getHeavySubsystems().imProgress.emitImProcessStage(storage, 'started', { target: imTarget, ...(nextTurnIndex ? { floor: nextTurnIndex } : {}) }).catch(
          () => undefined,
        );
      }
      return {
        content: [{ type: 'text', text: 'staged' }],
        structuredContent: {
          ok: true,
          promptCount: cleanedPrompts.length,
          ...(nextTurnIndex !== undefined ? { nextTurnIndex } : {}),
        },
      };
    },
  );

  registerAppAction(
    'story_app_cancel_submission',
    {
      title: 'Cancel precisely one sidebar submission',
      inputSchema: { submissionId: z.string().uuid() },
      _meta: APP_ONLY_META,
    },
    async ({ submissionId }) => {
      const session = storage.getSession(DEFAULT_SESSION_ID);
      const activeMatches = submissionId === session.activeSubmissionId;
      const stagedMatches = submissionId === session.stagedSubmissionId;
      // An old pane or a delayed click must not invalidate a newer/other turn.
      const canceled = (activeMatches && (!session.stagedSubmissionId || stagedMatches)) ||
        (stagedMatches && (!session.activeSubmissionId || activeMatches));
      if (canceled) {
        clearTurnHandoff(session);
        storage.saveSession(session);
      }
      return {
        content: [{ type: 'text', text: canceled ? 'submission canceled' : 'submission no longer active' }],
        structuredContent: { canceled },
      };
    },
  );
}
