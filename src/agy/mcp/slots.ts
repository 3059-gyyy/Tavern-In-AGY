import { z } from 'zod';
import {
  CHAT_SLOT_NAME_LIMIT, duplicateSlotName, normalizeChatSlotName, slotMetadataPatch, updateSlotVariables,
} from '../../core/chat-slots.js';
import type { TavernConfig } from '../../core/types.js';
import { resolveStoryKey } from '../../core/story-log.js';
import { DEFAULT_SESSION_ID, getActiveStoryKey, type ActionContext } from './context.js';
import { APP_ONLY_META } from './registry.js';

type Dependencies = Pick<
  ActionContext,
  'registerAppAction' | 'storage' | 'storyLog' | 'getHeavySubsystems' | 'buildBootstrapPayload' | 'syncSessionToStoryKey' | 'ensureEjsReadyForActiveOpening'
>;

const slotTarget = z.object({
  slotId: z.string().min(1),
  expectedStoryKey: z.string().min(1),
  expectedRevision: z.string().optional(),
  expectedName: z.string().optional(),
});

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
      const knownSlots = storyLog.listSlotIds(
        config.activeCardId,
        config.activeChatSlots?.[config.activeCardId] || 'default',
      );
      if (!knownSlots.includes(target)) {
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

  function resolveTarget(args: z.infer<typeof slotTarget>) {
    const config = storage.getConfig();
    const cardId = config.activeCardId;
    if (!cardId) throw new Error('请先选择角色卡。');
    const storyKey = resolveStoryKey(cardId, args.slotId);
    const slotIds = storyLog.listSlotIds(cardId);
    const position = slotIds.indexOf(args.slotId) + 1;
    const stamp = storyLog.getFileRevision(storyKey);
    if (!position || !stamp || storyKey !== args.expectedStoryKey || (!stamp.exists && args.slotId !== 'default') ||
        (args.expectedRevision !== undefined && stamp.revision !== args.expectedRevision) ||
        (args.expectedName !== undefined && (config.chatSlotNames?.[storyKey] ?? '') !== args.expectedName) ||
        (storyKey === getActiveStoryKey(config) && deps.getHeavySubsystems().imDispatcher.isDirectorBusy(storage))) {
      throw new Error('存档已变化或正在生成，请刷新后重新确认。');
    }
    return { cardId, config, storyKey, revision: stamp.revision, slotIds, position };
  }

  registerAppAction(
    'story_app_rename_chat_slot',
    {
      title: 'Rename Playthrough Chat Slot',
      description: 'Change only the display name of an existing slot. An empty name restores the default label.',
      inputSchema: { ...slotTarget.shape, name: z.string() },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { storyKey, config } = resolveTarget(args);
      if (Array.from(args.name.trim()).length > CHAT_SLOT_NAME_LIMIT) throw new Error(`存档名称最多 ${CHAT_SLOT_NAME_LIMIT} 个字`);
      const name = normalizeChatSlotName(args.name);
      const chatSlotNames = { ...config.chatSlotNames };
      if (name) chatSlotNames[storyKey] = name;
      else delete chatSlotNames[storyKey];
      storage.saveConfig({ chatSlotNames });
      return { content: [], structuredContent: buildBootstrapPayload() };
    },
  );

  registerAppAction(
    'story_app_duplicate_chat_slot',
    {
      title: 'Duplicate Playthrough Chat Slot',
      description: 'Copy a saved playthrough and its per-story data into a new independent slot without switching.',
      inputSchema: slotTarget.shape,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { cardId, storyKey: source, revision } = resolveTarget(args);
      const { slotId, storyKey, turnIds } = storyLog.duplicateSlot(cardId, source);
      let copiedData = false;
      let copiedVariables = false;
      try {
        storage.duplicateStoryData(source, storyKey);
        copiedData = true;
        // 大存档复制期间其他窗口可能提交新楼。最后核对源版本并重读配置，绝不切走当前对话。
        const { config, slotIds, position } = resolveTarget({ ...args, expectedRevision: revision });
        const names = slotIds.map(id => config.chatSlotNames?.[resolveStoryKey(cardId, id)]);
        const session = storage.getSession(DEFAULT_SESSION_ID, true);
        if (updateSlotVariables(session.scopedVariables, storyKey, { source, turnIds })) {
          storage.saveSession(session);
          copiedVariables = true;
        }
        storage.saveConfig({
          ...slotMetadataPatch(config, storyKey, source),
          chatSlotNames: { ...config.chatSlotNames, [storyKey]: duplicateSlotName(position, names) },
        });
      } catch (error) {
        storyLog.deleteSlot(storyKey);
        if (copiedData) storage.deleteStoryData(storyKey);
        if (copiedVariables) {
          const session = storage.getSession(DEFAULT_SESSION_ID, true);
          if (updateSlotVariables(session.scopedVariables, storyKey)) storage.saveSession(session);
        }
        throw error;
      }
      return { content: [], structuredContent: { ...buildBootstrapPayload(), duplicatedSlotId: slotId } };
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
      storage.deleteStoryData(storyKey);
      const session = storage.getSession(DEFAULT_SESSION_ID);
      if (updateSlotVariables(session.scopedVariables, storyKey)) storage.saveSession(session);
      const currentSlot = config.activeChatSlots?.[config.activeCardId] || 'default';
      const patch: Partial<TavernConfig> = {};
      if (slotId !== 'default') {
        const chatSlotNames = { ...config.chatSlotNames };
        delete chatSlotNames[storyKey];
        Object.assign(patch, slotMetadataPatch(config, storyKey), { chatSlotNames });
      }
      if (currentSlot === slotId) {
        patch.activeChatSlots = { ...config.activeChatSlots, [config.activeCardId]: 'default' };
      }
      const next = Object.keys(patch).length ? storage.saveConfig(patch) : config;
      if (currentSlot === slotId) syncSessionToStoryKey(next, getActiveStoryKey(next));
      return {
        content: [{ type: 'text', text: `deleted slot ${slotId}` }],
        structuredContent: buildBootstrapPayload(),
      };
    },
  );
}
