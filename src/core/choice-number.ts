// Only an entire, explicit selection is actionable. Numbers inside prose, quantities and
// ambiguous menus must not silently become player actions.
export function choiceNumber(input: string): number | undefined {
  if (/^[1-9]\d?$/.test(input.trim())) return Number(input);
  const match = /^(?:(?:我)?(?:选择?|选项)\s*(?:第\s*)?|第\s*)([1-9]\d?|[一二三四五六七八九十两])\s*(?:个|项|条|种)?[。.!！]?$/.exec(input.trim());
  if (!match) return undefined;
  return match[1] === '两' ? 2 : Number(match[1]) || '一二三四五六七八九十'.indexOf(match[1]) + 1;
}
