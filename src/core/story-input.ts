import { resolveActiveOpeningGreeting } from './analyzer-engine.js';
import { LORE_SCAN_RECENT_TURNS } from './lorebook-engine.js';
import { stripMemorySummaryTags } from './memory-engine.js';
import { promptOptionBody, stripPromptOptionBlocks } from './regex-engine.js';
import type { CharacterCard, StoryTurn, TavernConfig } from './types.js';

export function cleanAssistantHistory(text: string): string {
  return stripPromptOptionBlocks(stripMemorySummaryTags(text));
}

// Only an entire, explicit selection is actionable. Numbers inside prose, quantities and
// ambiguous menus must not silently become player actions.
export function choiceNumber(input: string): number | undefined {
  if (/^[1-9]\d?$/.test(input.trim())) return Number(input);
  const match = /^(?:(?:我)?(?:选择?|选项)\s*(?:第\s*)?|第\s*)([1-9]\d?|[一二三四五六七八九十两])\s*(?:个|项|条|种)?[。.!！]?$/.exec(input.trim());
  if (!match) return undefined;
  return match[1] === '两' ? 2 : Number(match[1]) || '一二三四五六七八九十'.indexOf(match[1]) + 1;
}

function numberedActions(text: string): string[] {
  const menu = promptOptionBody(text);
  const labels = [...menu.matchAll(/(?:^|\s)([1-9]\d?)[.、．)）:：](?!\d)\s*/g)];
  if (labels.some((m, i) => Number(m[1]) !== i + 1)) return [];
  return labels.map((label, i) => menu.slice(label.index + label[0].length, labels[i + 1]?.index).trim());
}

/** Resolve against the immediately preceding assistant only, never a stale session.latestOptions. */
export function withSelectedAction(input: string, previous?: StoryTurn, opening = ''): string {
  const number = choiceNumber(input);
  if (!number || previous?.userOnly || previous?.hidden) return input;
  const structured = previous?.options ?? [];
  const numbered = numberedActions(previous?.narrative ?? opening);
  // A host may have extracted only the first label of a one-line menu.
  const useMenu = numbered.length > structured.length;
  const count = useMenu ? numbered.length : structured.length;
  if (/^\d+$/.test(input.trim()) && count < 2) return input;
  const action = useMenu ? numbered[number - 1] : structured[number - 1]?.text?.trim();
  return action ? input + '\n【已选行动】' + action : input;
}

function recentStart(turns: readonly StoryTurn[], limit: number) {
  let i = turns.length;
  while (i > 0 && limit > 0) {
    if (!turns[--i].hidden) limit--;
  }
  return i;
}

/** 数字选项只引用原存档中紧邻的上一楼，隐藏后不能把更早的选项串到当前行动。 */
function promptHistory(turns: StoryTurn[], opening: string, recentOnly: boolean): StoryTurn[] {
  const history: StoryTurn[] = [];
  const start = recentOnly ? recentStart(turns, LORE_SCAN_RECENT_TURNS) : 0;
  for (let i = start; i < turns.length; i++) {
    const turn = turns[i];
    if (turn.hidden) continue;
    const userMessage = turn.userMessage && withSelectedAction(turn.userMessage, turns[i - 1], opening);
    history.push(userMessage === turn.userMessage ? turn : { ...turn, userMessage });
  }
  return history;
}

export function recentStoryMessages(turns: readonly StoryTurn[], limit = LORE_SCAN_RECENT_TURNS): string[] {
  const messages: string[] = [];
  for (let i = recentStart(turns, limit); i < turns.length; i++) {
    const turn = turns[i];
    if (turn.hidden) continue;
    if (turn.userMessage) messages.push(turn.userMessage);
    const narrative = cleanAssistantHistory(turn.narrative || '');
    if (narrative) messages.push(narrative);
  }
  return messages;
}

export function buildStoryInput(
  turns: StoryTurn[], input: string, config: TavernConfig, card: CharacterCard | null, storyKey: string,
  options: { recentOnly?: boolean } = {},
) {
  const opening = card ? resolveActiveOpeningGreeting(card, config.activeGreetingIndices?.[storyKey]) : '';
  const userInput = withSelectedAction(input, turns.at(-1), opening);
  const history = promptHistory(turns, opening, Boolean(options.recentOnly));
  const scanMessages = recentStoryMessages(history);
  if (userInput) scanMessages.push(userInput);
  return { userInput, history, scanMessages };
}
