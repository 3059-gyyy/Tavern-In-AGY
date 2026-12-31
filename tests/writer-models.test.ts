import { describe, expect, it } from 'vitest';
import { WRITER_MODEL_NAMES, WRITER_TIERS, resolveDirectorWriterModel } from '../src/core/types.js';
import { root, writerFixture } from './mcp-once.fixture.js';

it('keeps the legacy writer tiers and accepts every offered Gemini display name', () => {
  expect(WRITER_TIERS).toEqual(['inherit', 'pro', 'flash', 'flash_lite']);
  expect(WRITER_MODEL_NAMES).toHaveLength(15);
  for (const model of [...WRITER_TIERS, ...WRITER_MODEL_NAMES]) {
    expect(resolveDirectorWriterModel(model)).toBe(model);
  }
  expect(resolveDirectorWriterModel('bad\nname')).toBe('inherit');
});

describe('writer models with single-submit saving', () => {
  const f = writerFixture();
  const writerModel = 'Gemini Neon (Extra)';

  it.each(['story-writer', 'story-writer-enhanced', 'self'])(
    'dispatches the requested model only for named writers (%s)', async directorSubagentType => {
      const result = await f.call('story_app_call', {
        action: 'story_app_update_config', params: { directorSubagentType, writerModel, writerCommitMode: 'mcp_once' },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const message = f.dispatch();
      expect(message).toContain('TypeName="' + directorSubagentType + '"');
      if (directorSubagentType === 'self') {
        expect(message).not.toContain('Model=');
      } else {
        expect(message).toContain('Model="' + writerModel + '"');
      }
      if (directorSubagentType === 'story-writer') {
        expect(f.storage.getSession(root).pendingWriterWait).toBeDefined();
        f.boot();
        await f.commit();
        const reuse = f.dispatch(2, '走进港口');
        expect(reuse).toContain('send_message(');
        expect(reuse).not.toContain('Model=');
      }
    },
  );
});
