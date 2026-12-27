import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { fullscreenErrorMessage, matchesFullscreenKey } from '../src/ui/PanelFullscreen';
import { BLOCKED_COMPANION_ACTIONS } from '../src/agy/companion-web';
import { resetFullscreenSessionForTest, toggleFullscreen } from '../src/agy/panel-fullscreen';

function makeFakeChild() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

describe('panel fullscreen', () => {
  afterEach(() => {
    resetFullscreenSessionForTest();
  });

  it('explains how to restart an outdated MCP server and preserves unrelated errors', () => {
    const stale = new Error('Unknown app action: story_app_toggle_fullscreen');
    expect(fullscreenErrorMessage(stale)).toContain('更多操作 → 重启');
    expect(fullscreenErrorMessage('Panel unavailable')).toBe('Panel unavailable');
  });

  const key = { code: 'KeyF', altKey: true, shiftKey: true } as KeyboardEvent;
  it('only responds to the selected shortcut', () => {
    expect(matchesFullscreenKey(key, 'Alt+Shift+F')).toBe(true);
    expect(matchesFullscreenKey(key, '')).toBe(false);
    expect(matchesFullscreenKey(key, 'Ctrl+Shift+F')).toBe(false);
    expect(matchesFullscreenKey({ code: 'F9' } as KeyboardEvent, 'F9')).toBe(true);
  });

  it('leaves text editing, composition, held keys and consumed events alone', () => {
    for (const patch of [{ isComposing: true }, { repeat: true }, { metaKey: true }, { defaultPrevented: true },
      { target: { isContentEditable: true } }, { target: { closest: () => true } }]) {
      expect(matchesFullscreenKey({ ...key, ...patch } as KeyboardEvent, 'Alt+Shift+F')).toBe(false);
    }
  });

  it('blocks remote desktop window changes from Companion Web', () => {
    expect(BLOCKED_COMPANION_ACTIONS.has('story_app_toggle_fullscreen')).toBe(true);
  });

  it('clears session on spawn error so subsequent toggles are not wedged', async () => {
    let calls = 0;
    const spawnImpl = (() => {
      calls += 1;
      const child = makeFakeChild();
      queueMicrotask(() => {
        if (calls === 1) child.emit('error', new Error('ENOENT'));
        else child.stdout.write('READY\n');
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    await expect(
      toggleFullscreen(process.cwd(), { platform: 'win32', scriptPath: 'fake.ps1', spawnImpl, timeoutMs: 200 }),
    ).rejects.toThrow('ENOENT');

    await expect(
      toggleFullscreen(process.cwd(), { platform: 'win32', scriptPath: 'fake.ps1', spawnImpl, timeoutMs: 200 }),
    ).resolves.toBe(true);
    expect(calls).toBe(2);
  });

  it('ignores non-protocol stdout noise without disarming timeout and recovers cleanly after timeout', async () => {
    let calls = 0;
    const spawnImpl = (() => {
      calls += 1;
      const child = makeFakeChild();
      queueMicrotask(() => {
        if (calls === 1) {
          child.stdout.write('WARNING: benign PowerShell noise\n');
        } else {
          child.stdout.write('WARNING: noise before ready\nREADY\n');
        }
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    await expect(
      toggleFullscreen(process.cwd(), { platform: 'win32', scriptPath: 'fake.ps1', spawnImpl, timeoutMs: 40 }),
    ).rejects.toThrow('全屏请求超时');

    await expect(
      toggleFullscreen(process.cwd(), { platform: 'win32', scriptPath: 'fake.ps1', spawnImpl, timeoutMs: 200 }),
    ).resolves.toBe(true);
    expect(calls).toBe(2);
  });
});
