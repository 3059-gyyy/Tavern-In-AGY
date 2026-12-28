import { z } from 'zod';
import { resolveStoryKey } from '../../core/story-log.js';
import { DEFAULT_SESSION_ID, getActiveStoryKey, type ActionContext } from './context.js';
import { APP_ONLY_META } from './registry.js';

type Dependencies = Pick<
  ActionContext,
  'registerAppAction' | 'storage' | 'storyLog' | 'getHeavySubsystems' | 'buildBootstrapPayload' | 'syncSessionToStoryKey' | 'ensureEjsReadyForActiveOpening'
>;

export function registerSlotActions(deps: Dependencies) {
  const {
    registerAppAction,
    storage,
    storyLog,
    buildBootstrapPayload,
    syncSessionToStoryKey,
    ensureEjsReadyForActiveOpening,
  } = deps;

  registerAppAction(
    'story_app_select_greeting',
    {
      title: 'Select Opening Greeting (Alternate Greetings)',
      description: 'Switch the active opening greeting index (0 = first_mes, 1..N = alternate_greetings) for the current card/slot.',
      inputSchema: {
        index: z.number().int().min(0),
      },
      _meta: APP_ONLY_META,
    },
    async ({ index }) => {
      const config = storage.getConfig();
      if (!config.activeCardId) {
        return {
          content: [{ type: 'text', text: 'no active card' }],
          structuredContent: buildBootstrapPayload(),
        };
      }
      const card = storage.getCard(config.activeCardId);
      const total = card ? 1 + (card.alternateGreetings?.length ?? 0) : 1;
      const clamped = Math.max(0, Math.min(total - 1, index));
      const storyKey = getActiveStoryKey(config);
      const nextConfig = storage.saveConfig({
        activeGreetingIndices: {
          ...(config.activeGreetingIndices ?? {}),
          [storyKey]: clamped,
        },
      });
      // When no turns have been committed yet, re-initialize MVU stat_data with this opening's embedded <update> patch
      if (storyLog.readTurns(storyKey).length === 0) {
        syncSessionToStoryKey(nextConfig, storyKey);
      }
      await ensureEjsReadyForActiveOpening();
      return {
        content: [{ type: 'text', text: `selected greeting ${clamped + 1}/${total}` }],
        structuredContent: buildBootstrapPayload(),
      };
    },
  );

  registerAppAction(
    'story_app_edit_greeting',
    {
      title: 'Edit Active Opening Greeting Content',
      description: 'Edit the text of the currently selected opening greeting (firstMessage or alternateGreeting) on the active card.',
      inputSchema: {
        index: z.number().int().min(0),
        content: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ index, content }) => {
      const config = storage.getConfig();
      if (!config.activeCardId) {
        throw new Error('No active character card');
      }
      const card = storage.getCard(config.activeCardId);
      if (!card) {
        throw new Error(`Card not found: ${config.activeCardId}`);
      }
      if (index === 0) {
        card.firstMessage = content;
      } else {
        const alts = [...(card.alternateGreetings ?? [])];
        if (index - 1 >= 0 && index - 1 < alts.length) {
          alts[index - 1] = content;
          card.alternateGreetings = alts;
        }
      }
      storage.saveCard(card);
      await ensureEjsReadyForActiveOpening();
      return {
        content: [{ type: 'text', text: `edited greeting #${index}` }],
        structuredContent: buildBootstrapPayload(),
      };
    },
  );

  registerAppAction(
    'story_app_new_chat_slot',
    {
      title: 'Start New Playthrough Chat Slot',
      description:
        'Create a brand-new playthrough chat log for the active card without deleting previous playthroughs, and reset MVU stat_data from [initvar].',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const config = storage.getConfig();
      if (!config.activeCardId) {
        return {
          content: [{ type: 'text', text: 'no active card' }],
          structuredContent: buildBootstrapPayload(),
        };
      }
      const { slotId, storyKey } = storyLog.createSlot(config.activeCardId);
      const next = storage.saveConfig({
        activeChatSlots: {
          ...(config.activeChatSlots ?? {}),
          [config.activeCardId]: slotId,
        },
      });
      syncSessionToStoryKey(next, storyKey);
      await ensureEjsReadyForActiveOpening();
      return {
        content: [{ type: 'text', text: `created new playthrough slot ${slotId}` }],
        structuredContent: buildBootstrapPayload(),
      };
    },
  );

  registerAppAction(
    'story_app_switch_chat_slot',
    {
      title: 'Switch Playthrough Chat Slot',
      description: 'Switch the active character card to an existing saved playthrough chat slot.',
      inputSchema: {
        slotId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slotId }) => {
      const config = storage.getConfig();
      if (!config.activeCardId) {
        return {
          content: [{ type: 'text', text: 'no active card' }],
          structuredContent: buildBootstrapPayload(),
        };
      }
      const target = slotId || 'default';
      // Reject unknown slot ids instead of persisting them: a stale id in `activeChatSlots` would
      // point every later read at a file that does not exist.
      const knownSlots = storyLog.listSlots(
        config.activeCardId,
        config.activeChatSlots?.[config.activeCardId] || 'default',
      );
      if (!knownSlots.some((s) => s.slotId === target)) {
        return {
          content: [{ type: 'text', text: `slot not found: ${target}` }],
          structuredContent: buildBootstrapPayload(),
        };
      }
      if (target === (config.activeChatSlots?.[config.activeCardId] || 'default')) {
        return { content: [{ type: 'text', text: 'slot already active' }], structuredContent: buildBootstrapPayload() };
      }
      const next = storage.saveConfig({
        activeChatSlots: {
          ...(config.activeChatSlots ?? {}),
          [config.activeCardId]: target,
        },
      });
      syncSessionToStoryKey(next, getActiveStoryKey(next));
      await ensureEjsReadyForActiveOpening();
      return {
        content: [{ type: 'text', text: `switched to slot ${target}` }],
        structuredContent: buildBootstrapPayload(),
      };
    },
  );

  registerAppAction(
    'story_app_delete_chat_slot',
    {
      title: 'Delete Playthrough Chat Slot',
      description: 'Permanently delete a specific playthrough chat slot for the active card.',
      inputSchema: {
        slotId: z.string().min(1),
        expectedStoryKey: z.string().optional(),
        expectedRevision: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ slotId, expectedStoryKey, expectedRevision }) => {
      const config = storage.getConfig();
      if (!config.activeCardId) throw new Error('请先选择角色卡。');
      const storyKey = resolveStoryKey(config.activeCardId, slotId);
      if ((expectedStoryKey !== undefined && expectedStoryKey !== storyKey) ||
          (expectedRevision !== undefined && storyLog.getFileRevision(storyKey)?.revision !== expectedRevision) ||
          (storyKey === getActiveStoryKey(config) && deps.getHeavySubsystems().imDispatcher.isDirectorBusy(storage))) {
        throw new Error('存档已变化或正在生成，请刷新后重新确认。');
      }
      storyLog.deleteSlot(storyKey);
      storage.deleteChatAnalysisLorebook(storyKey);
      storage.deleteStoryAnalyzerState(storyKey);
      storage.deleteStoryDirectorState(storyKey);
      storage.deleteStoryTableDatabase(storyKey);
      const sessionForCleanup = storage.getSession(DEFAULT_SESSION_ID);
      if (sessionForCleanup.scopedVariables) {
        let cleaned = false;
        if (sessionForCleanup.scopedVariables.chatByStoryKey && storyKey in sessionForCleanup.scopedVariables.chatByStoryKey) {
          delete sessionForCleanup.scopedVariables.chatByStoryKey[storyKey];
          cleaned = true;
        }
        if (sessionForCleanup.scopedVariables.messageFieldsByStoryKey?.[storyKey]) {
          delete sessionForCleanup.scopedVariables.messageFieldsByStoryKey[storyKey];
          cleaned = true;
        }
        if (sessionForCleanup.scopedVariables.metadataByStoryKey?.[storyKey]) {
          delete sessionForCleanup.scopedVariables.metadataByStoryKey[storyKey];
          cleaned = true;
        }
        if (sessionForCleanup.scopedVariables.scriptByStoryKey && storyKey in sessionForCleanup.scopedVariables.scriptByStoryKey) {
          delete sessionForCleanup.scopedVariables.scriptByStoryKey[storyKey];
          cleaned = true;
        }
        if (cleaned) storage.saveSession(sessionForCleanup);
      }
      const currentSlot = config.activeChatSlots?.[config.activeCardId] || 'default';
      let next = config;
      if (currentSlot === slotId) {
        next = storage.saveConfig({
          activeChatSlots: {
            ...(config.activeChatSlots ?? {}),
            [config.activeCardId]: 'default',
          },
        });
      }
      if (currentSlot === slotId) syncSessionToStoryKey(next, getActiveStoryKey(next));
      return {
        content: [{ type: 'text', text: `deleted slot ${slotId}` }],
        structuredContent: buildBootstrapPayload(),
      };
    },
  );
}
