import { pairedSpans } from '../../core/paired-history.js';
import { z } from 'zod';
import { mergeChatAnalysisLorebooks } from '../../core/analyzer-engine.js';
import { resolveRegexScripts } from '../../core/regex-engine.js';
import { formatDirectorLedgerText } from '../../core/story-director.js';
import { buildStoryInput } from '../../core/story-input.js';
import { countHistoryMessages, estimateContextTokens, getActiveStoryKey } from '../../core/story-log.js';
import { resolvePeriodicAnalyzerConfig, type Lorebook } from '../../core/types.js';
import { DEFAULT_SESSION_ID, type ActionContext } from './context.js';
import { APP_ONLY_META } from './registry.js';

type Dependencies = Pick<ActionContext, 'registerAppAction' | 'storage' | 'storyLog' | 'getHeavySubsystems'>;

// 估算和插槽都按「用当前存档新建写手」计算。不能消费挂起的分支、用户输入、脚本或规划任务。
// 这里只取已保存的数据，在独立请求里组装，避免轮询或切换面板时阻塞 bootstrap。
export function registerContextPreviewAction({ registerAppAction, storage, storyLog, getHeavySubsystems }: Dependencies) {
  registerAppAction('story_app_preview_context', {
    title: 'Preview saved story context',
    inputSchema: {
      cardId: z.string().min(1),
      chatSlot: z.string().min(1),
      presetId: z.string(),
      revision: z.string().optional(),
      identifier: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  }, ({ cardId, chatSlot, presetId, revision, identifier }) => {
    const config = storage.getConfig();
    const storyKey = getActiveStoryKey(config);
    if (config.activeCardId !== cardId || (config.activePresetId || '') !== presetId ||
        (config.activeChatSlots?.[cardId] || 'default') !== chatSlot ||
        (revision && storyLog.getFileRevision(storyKey)?.revision !== revision)) {
      throw new Error('存档或预设已变更，请刷新后重试。');
    }
    const card = storage.getCard(cardId);
    if (!card) throw new Error('找不到当前角色卡。');
    const preset = presetId ? storage.getPreset(presetId) : null;
    if (identifier && !preset?.prompts.some(p => p.identifier === identifier && p.marker)) {
      throw new Error('预设插槽已变更，请刷新后重试。');
    }
    const { promptAssembler, tableDbRunner } = getHeavySubsystems();
    const turns = storyLog.readTurns(storyKey);
    const { history, scanMessages } = buildStoryInput(turns, '', config, card, storyKey);
    const regexScripts = resolveRegexScripts(storage.getGlobalRegexScripts(), preset, card);
    const books = config.activeLorebookIds.map(id => storage.getLorebook(id)).filter((b): b is Lorebook => !!b);
    const analysis = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer).enabled
      ? storage.getChatAnalysisLorebook(storyKey) : null;
    const merged = mergeChatAnalysisLorebooks(card.embeddedLorebook, books, analysis);
    const tables = tableDbRunner.loadActiveTableDbLorebook(storage, storyKey);
    const session = storage.getSession(DEFAULT_SESSION_ID);
    const slotParts: string[] = [];
    // 模拟下一次输入占据深度 0，不伪造输入内容触发世界书。沿用发送时的记忆窗口、深度和正则。
    const bundle = promptAssembler.assembleSessionStart({
      config,
      card: { ...card, embeddedLorebook: merged.embeddedLorebook },
      preset,
      lorebooks: tables ? [...merged.lorebooks, tables] : merged.lorebooks,
      session: { ...session, turnCount: turns.length, isWriterSubagent: config.directorMode !== false },
      directorLedgerText: formatDirectorLedgerText(storage.getStoryDirectorState(storyKey)),
      recentTurnTexts: scanMessages,
      regexScripts,
      greetingDepth: countHistoryMessages(history) + 1,
      resumedStoryBlock: depthPrompts => storyLog.formatForForkResume(
        history, card.name, config.legacyUserName || config.userName || 'User',
        { memoryPlugin: config.memoryPlugin, depthOffset: 1, depthPrompts,
          pairedSpans: pairedSpans(config, session.scopedVariables, storyKey, turns).spans }, regexScripts,
      ),
      preview: { onSlot: identifier ? (id, text) => {
        if (id === identifier) slotParts.push(text);
      } : undefined },
    });

    return {
      content: [],
      structuredContent: {
        estimatedContextTokens: estimateContextTokens(bundle.systemMessage),
        ...(identifier ? { slotContent: slotParts.join('\n\n') } : {}),
      },
    };
  });
}
