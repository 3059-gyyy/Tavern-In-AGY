import { describe, expect, it, vi } from 'vitest';
import { createDefaultConfig } from '../src/core/types';
import { prepareWriterInput } from '../src/ui/compat/writer-adapters';

function fixture() {
  const config = createDefaultConfig();
  const script = {
    source: 'global' as const, id: 'selected', contentHash: 'revision', writerAdapter: 'twintail' as const,
    name: 'sample', content: '', enabled: true, index: 0, charLength: 0,
  };
  const data = { config, globalHelperScripts: [script] };
  const status = { installed: true, settings: { pluginEnabled: true } };
  const api = {
    getStatus: () => status,
    prepareRequest: vi.fn((_json: string, _url: string): unknown => ({
      kind: 'prepared', body: 'transport-only',
      request: { messages: [{ role: 'user', content: 'converted text' }], max_tokens: 100 },
    })),
  };
  const host = { getScriptHostExport: vi.fn((_id: string, _key: string): unknown => api) };
  const send = (text = 'hello') => prepareWriterInput(text, 'normal', data, data, [script], host);
  return { data, script, status, api, host, send };
}

describe('writer input adapter', () => {
  it('passes only the current text to the selected export once and ignores wire formatting', () => {
    const { data, script, api, host } = fixture();
    data.config.writerModel = 'pro';
    expect(prepareWriterInput('原文', 'swipe', data, data, [script], host)).toBe('converted text');
    expect(host.getScriptHostExport).toHaveBeenCalledWith('selected', '__twintailPlugin__');
    expect(api.prepareRequest).toHaveBeenCalledTimes(1);
    const [input, endpoint] = api.prepareRequest.mock.calls[0];
    expect(endpoint).toBe('/api/backends/chat-completions/generate');
    expect(JSON.parse(input)).toEqual({ stream: false, type: 'swipe', model: 'pro', messages: [{ role: 'user', content: '原文' }] });
  });

  it('keeps original director, disabled, and choice paths free of request side effects', () => {
    const { data, script, status, api, host, send } = fixture();
    expect(send('我选择第2个')).toBeUndefined();
    expect(send('1')).toBeUndefined();
    data.config.directorMode = false;
    expect(send()).toBeUndefined();
    data.config.directorMode = true;
    script.enabled = false;
    expect(send()).toBeUndefined();
    expect(host.getScriptHostExport).not.toHaveBeenCalled();
    script.enabled = true;
    status.settings.pluginEnabled = false;
    expect(send()).toBeUndefined();
    expect(api.prepareRequest).not.toHaveBeenCalled();
  });

  it('does not invent a model, duplicate plain text, or turn explicit bypass into failure', () => {
    const { api, send, data } = fixture();
    expect(send('converted text')).toBeUndefined();
    data.config.directorSubagentType = 'self';
    data.config.writerModel = 'pro';
    api.prepareRequest.mockReturnValue({ kind: 'bypass' });
    expect(send()).toBeUndefined();
    for (const [body] of api.prepareRequest.mock.calls) expect(JSON.parse(body)).not.toHaveProperty('model');
  });

  it('blocks stale, mismatched, unavailable or unmounted scripts before submission', () => {
    const { data, script, api, host, send } = fixture();
    const changed = { ...data, globalHelperScripts: [{ ...script, contentHash: 'replacement' }] };
    expect(() => prepareWriterInput('x', 'normal', data, changed, [script], host)).toThrow(/变化/);
    expect(() => prepareWriterInput('x', 'normal', data, data, [{ ...script, source: 'card' }], host)).toThrow(/未就绪/);
    expect(() => prepareWriterInput('x', 'normal', data, data, [script], null)).toThrow(/未就绪/);
    host.getScriptHostExport.mockReturnValue(undefined);
    expect(() => send()).toThrow(/接口/);
    data.config.allowHostDomHelperMount = false;
    expect(() => send()).toThrow(/挂载/);
    expect(api.prepareRequest).not.toHaveBeenCalled();
  });

  it('rejects ambiguous or oversized changes without silently dropping any messages', () => {
    const { api, send } = fixture();
    const user = { role: 'user', content: 'text' };
    for (const request of [
      { messages: [{ role: 'system', content: 'instruction' }] },
      { messages: [user, user] }, { messages: [user], tools: [{}] },
      { messages: [{ ...user, content: [] }] }, { messages: [{ ...user, content: ' ' }] },
      { messages: [{ ...user, content: 'x'.repeat(65537) }] },
    ]) {
      api.prepareRequest.mockReturnValue({ kind: 'prepared', request });
      expect(() => send()).toThrow();
    }
  });
});
