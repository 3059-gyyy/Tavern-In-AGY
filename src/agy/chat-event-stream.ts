interface ChatToolCall {
  index: number;
  id?: string;
  type?: string;
  function: { name: string; arguments: string };
}

interface ChatChoice {
  index: number;
  message: {
    role: 'assistant';
    content?: string;
    reasoning?: string;
    reasoning_content?: string;
    refusal?: string;
    tool_calls?: ChatToolCall[];
  };
  finish_reason: string | null;
}

// 部分上游忽略 stream:false。MCP 仍返回一个完整结果，由 createChatApiFetch 按调用方要求封装。
// HTTP 分块可以切开汉字或事件。先由 Response.text() 解码，再按 SSE 空行和 data 字段组帧。
export function parseChatEventStream(text: string) {
  const choices = new Map<number, ChatChoice>();
  const meta: Record<string, unknown> = { object: 'chat.completion' };
  const frames = text.replace(/\r\n?/g, '\n').split('\n\n');
  frames.pop(); // 最后一个空行之后的残片不构成事件，不能把残缺的 [DONE] 当成功。
  for (const frame of frames) {
    const lines = frame.split('\n');
    if (lines.some(line => /^event: *error\s*$/.test(line))) return;
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n').trim();
    if (!data) continue;
    if (data === '[DONE]') {
      if (!choices.size) return;
      return { ...meta, choices: Array.from(choices.values()).sort((a, b) => a.index - b.index) };
    }
    let chunk;
    try { chunk = JSON.parse(data); } catch { return; }
    if (chunk?.error || chunk?.type === 'error' || !Array.isArray(chunk?.choices)) return;
    for (const key of ['id', 'model', 'created', 'usage', 'system_fingerprint']) {
      if (chunk[key] != null) meta[key] = chunk[key];
    }
    for (const [position, part] of chunk.choices.entries()) {
      const index = part?.index ?? position;
      if (!Number.isSafeInteger(index) || index < 0 || !part || part.error || part.finish_reason === 'error') return;
      const choice: ChatChoice = choices.get(index) ?? { index, message: { role: 'assistant' }, finish_reason: null };
      const delta = part.delta ?? part.message;
      if (!delta && !part.finish_reason) return;
      if (part.finish_reason) choice.finish_reason = part.finish_reason;
      const message = choice.message;
      for (const key of ['content', 'reasoning', 'reasoning_content', 'refusal'] as const) {
        const value = delta?.[key];
        if (typeof value === 'string') message[key] = (message[key] ?? '') + value;
      }
      if (Array.isArray(delta?.tool_calls)) {
        const calls: ChatToolCall[] = message.tool_calls ??= [];
        for (const [pos, tool] of delta.tool_calls.entries()) {
          const id = tool?.index ?? pos;
          if (!Number.isSafeInteger(id) || id < 0 || !tool) return;
          let call = calls.find(c => c.index === id);
          if (!call) {
            call = { index: id, function: { name: '', arguments: '' } };
            calls.push(call);
          }
          if (tool.id) call.id = tool.id;
          if (tool.type) call.type = tool.type;
          call.function.name += tool.function?.name ?? '';
          call.function.arguments += tool.function?.arguments ?? '';
        }
      }
      choices.set(index, choice);
    }
  }
}
