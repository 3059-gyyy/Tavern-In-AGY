import { choiceNumber } from '../../core/choice-number';
import type { BootstrapData } from '../app-model';
import type { HelperScriptItem } from '../TavernFrontendHost';

type Context = Pick<BootstrapData, 'config' | 'globalHelperScripts'>;
type Host = { getScriptHostExport(id: string, key: string): unknown };
type TwintailApi = {
  getStatus(): { installed?: boolean; settings?: { pluginEnabled?: boolean } };
  prepareRequest(payload: string, url: string): unknown;
};

function activeAdapter(data?: Context | null) {
  return data?.globalHelperScripts?.find(s => s.enabled && s.writerAdapter);
}

// 只使用脚本公开的同步接口。AGY 没有酒馆的 HTTP 请求，不能转发 body、请求头或工具调用。
function prepareTwintail(value: unknown, text: string, type: 'normal' | 'swipe', model?: string) {
  const api = value as TwintailApi | undefined;
  if (typeof api?.prepareRequest !== 'function' || typeof api.getStatus !== 'function') {
    throw new Error('双马尾接口未就绪，请检查所选脚本或关闭写手适配');
  }
  const status = api.getStatus();
  if (status?.settings?.pluginEnabled === false) return;
  if (!status?.installed || status.settings?.pluginEnabled !== true) {
    throw new Error('双马尾尚未完成初始化，请稍后重试');
  }
  const result = api.prepareRequest(JSON.stringify({
    type, stream: false, messages: [{ role: 'user', content: text }], ...(model ? { model } : {}),
  }), '/api/backends/chat-completions/generate') as {
    kind?: string;
    request?: Record<string, unknown>;
  } | null;
  if (result?.kind === 'bypass') return;
  const request = result?.request;
  const messages = request?.messages;
  if (result?.kind !== 'prepared' || !request || !Array.isArray(messages) || messages.length !== 1 ||
      messages[0]?.role !== 'user' || typeof messages[0].content !== 'string' ||
      ['tools', 'tool_choice', 'functions', 'function_call', 'response_format'].some(k => request[k] != null) ||
      messages[0].tool_calls != null || messages[0].function_call != null) {
    throw new Error('当前双马尾配置需要多条消息、工具或其他请求格式，请切换为单条用户文本或关闭写手适配');
  }
  const content: string = messages[0].content.trim();
  if (!content || content.length > 64 * 1024) throw new Error('写手文本为空或超过 65536 字符，请调整脚本设置');
  if (content !== text) return content;
}

/** 在提交前调用一次，禁止在预览或轮询时消耗脚本的下一次发送设置。 */
export function prepareWriterInput(
  text: string, type: 'normal' | 'swipe', base: Context | null | undefined, current: Context | null | undefined,
  scripts: HelperScriptItem[] | undefined, host: Host | null,
): string | undefined {
  if (!base?.config.directorMode || choiceNumber(text) !== undefined) return;
  const selected = activeAdapter(base);
  const latest = activeAdapter(current);
  if (!selected && !latest) return;
  if (!selected || !latest || selected.id !== latest.id || selected.contentHash !== latest.contentHash ||
      selected.writerAdapter !== latest.writerAdapter || !current?.config.directorMode) {
    throw new Error('写手适配设置已变化，请重新发送');
  }
  if (current.config.allowHostDomHelperMount === false) throw new Error('请允许脚本挂载到侧栏，或关闭写手适配');
  if (!host || !scripts?.some(s => s.enabled && s.source === 'global' && s.id === selected.id &&
      s.contentHash === selected.contentHash && s.writerAdapter === selected.writerAdapter)) {
    throw new Error('写手适配脚本尚未就绪，请稍后重试');
  }
  const { directorSubagentType, writerModel } = current.config;
  const model = directorSubagentType !== 'self' && writerModel !== 'inherit' ? writerModel : undefined;
  if (selected.writerAdapter === 'twintail') {
    const api = host.getScriptHostExport(selected.id, '__twintailPlugin__');
    return prepareTwintail(api, text, type, model);
  }
  throw new Error('无法识别写手适配类型，请更新插件');
}
