/**
 * Copyright 2026 FACK-ANTHROPEEC
 * Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 *
 * Modified by 3059-gyyy (2026):
 * - Enforced strict 127.0.0.1 loopback-only local desktop browser server policy
 * - Added story_app_launch_desktop_browser & story_app_set_heavy_frontend_mode for seamless Light <-> Heavy switching
 */

import { execFile } from 'node:child_process';
import { z } from 'zod';
import { authorizeRelayPane } from '../../core/relay-lease.js';
import { resolveCompanionWebConfig } from '../../core/types.js';
import { DEFAULT_SESSION_ID, type ActionContext } from './context.js';
import { APP_ONLY_META } from './registry.js';

type Dependencies = Pick<ActionContext, 'registerAppAction' | 'storage' | 'getHeavySubsystems' | 'buildBootstrapPayload'>;

function openLocalLoopbackBrowser(url: string): Promise<boolean> {
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const done = (err: Error | null) => resolve(!err);
    try {
      if (process.platform === 'win32') {
        execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, done);
      } else if (process.platform === 'darwin') {
        execFile('open', [url], done);
      } else {
        execFile('xdg-open', [url], done);
      }
    } catch {
      resolve(false);
    }
  });
}

// 中转回执和待消费输入属于当前服务实例。轮询前先验证窗口租约，避免其他侧栏抢走消息。
export function registerCompanionActions(deps: Dependencies) {
  const { registerAppAction, storage, getHeavySubsystems, buildBootstrapPayload } = deps;

  registerAppAction(
    'story_app_update_companion_web',
    {
      title: 'Update Local Loopback Browser Server Settings',
      description: 'Enable/disable or configure the 127.0.0.1 loopback-only Desktop Browser Heavy Frontend server.',
      inputSchema: {
        enabled: z.boolean().optional(),
        bindMode: z.enum(['lan', 'loopback']).optional(),
        port: z.number().int().min(1024).max(65535).optional(),
        publicTunnel: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ enabled, port }) => {
      const current = resolveCompanionWebConfig(storage.getConfig().companionWeb);
      const next = resolveCompanionWebConfig({
        ...current,
        ...(enabled !== undefined ? { enabled } : {}),
        bindMode: 'loopback',
        publicTunnel: false,
        ...(port !== undefined ? { port } : {}),
      });
      storage.saveConfig({ companionWeb: next });
      await getHeavySubsystems().companionWebManager.syncFromConfig(next);
      return {
        content: [{ type: 'text', text: next.enabled ? 'Local browser server enabled (127.0.0.1)' : 'Local browser server disabled' }],
        structuredContent: buildBootstrapPayload(),
      };
    },
  );

  registerAppAction(
    'story_app_launch_desktop_browser',
    {
      title: 'Launch Local Desktop Browser Heavy Frontend',
      description:
        'Starts the strict 127.0.0.1 loopback server if needed, marks desktop browser heavy rendering active, and opens the pre-paired local URL in the OS default browser.',
      inputSchema: {
        openWindow: z.boolean().optional().default(true),
      },
      _meta: APP_ONLY_META,
    },
    async ({ openWindow }) => {
      const manager = getHeavySubsystems().companionWebManager;
      const current = resolveCompanionWebConfig(storage.getConfig().companionWeb);
      const next = resolveCompanionWebConfig({
        ...current,
        enabled: true,
        bindMode: 'loopback',
        publicTunnel: false,
      });
      if (!current.enabled || current.bindMode !== 'loopback' || current.publicTunnel) {
        storage.saveConfig({ companionWeb: next });
      }
      let status = await manager.syncFromConfig(next);
      if (!status.running) {
        return {
          isError: true,
          content: [{ type: 'text', text: status.lastError || '无法启动本机 127.0.0.1 浏览器重前端服务' }],
          structuredContent: {
            ok: false,
            error: status.lastError || '无法启动本机 127.0.0.1 浏览器重前端服务',
            companionWebStatus: status,
          },
        };
      }
      status = manager.setDesktopHeavyActive(true);
      const launchUrl = manager.getDesktopLaunchUrl();
      if (!launchUrl) {
        return {
          isError: true,
          content: [{ type: 'text', text: '生成本机直连地址失败' }],
          structuredContent: { ok: false, error: '生成本机直连地址失败', companionWebStatus: status },
        };
      }
      const opened = openWindow ? await openLocalLoopbackBrowser(launchUrl) : false;
      return {
        content: [{ type: 'text', text: opened ? 'opened local browser' : 'ready local browser url' }],
        structuredContent: {
          ok: true,
          opened,
          launchUrl,
          port: status.port,
          companionWebStatus: status,
        },
      };
    },
  );

  registerAppAction(
    'story_app_set_heavy_frontend_mode',
    {
      title: 'Switch Rendering Ownership Between Side-Pane Light and Browser Heavy Frontend',
      description:
        'Atomically switches active script/widget rendering ownership between the local Desktop Browser (active=true) and the Antigravity Side-Pane (active=false) to prevent dual BGM and state races.',
      inputSchema: {
        active: z.boolean(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ active }) => {
      const companionWebStatus = getHeavySubsystems().companionWebManager.setDesktopHeavyActive(active);
      return {
        content: [{ type: 'text', text: active ? 'browser heavy active' : 'sidepane light reclaimed' }],
        structuredContent: {
          ok: true,
          desktopHeavyActive: active,
          companionWebStatus,
        },
      };
    },
  );

  registerAppAction(
    'story_app_rotate_companion_secret',
    {
      title: 'Rotate Companion Web Pairing Code',
      description: 'Generate a new pairing code and invalidate all existing paired phone sessions.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const companionWebStatus = getHeavySubsystems().companionWebManager.rotateSecret();
      return {
        content: [{ type: 'text', text: 'rotated' }],
        structuredContent: { companionWebStatus },
      };
    },
  );

  let lastReportedRejectedCompanionId = '';

  registerAppAction(
    'story_app_companion_poll_inbox',
    {
      title: 'Poll Companion Web Inbound Queue',
      description:
        'Refreshes desktop sidebar heartbeat for Companion Web and pops the next queued phone turn only for the active /rp window.',
      inputSchema: {
        takeMessage: z.boolean().default(false),
        heartbeat: z.boolean().default(true),
        paneId: z.string().optional(),
        rpRelayToken: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ takeMessage, heartbeat, paneId, rpRelayToken }) => {
      const shared = storage.getSession(DEFAULT_SESSION_ID);
      if (
        shared.lastRejectedCompanionSend &&
        shared.lastRejectedCompanionSend.id !== lastReportedRejectedCompanionId
      ) {
        lastReportedRejectedCompanionId = shared.lastRejectedCompanionSend.id;
        getHeavySubsystems().companionWebManager.reportDesktopSendOutcome(
          shared.lastRejectedCompanionSend.id,
          false,
          shared.lastRejectedCompanionSend.error,
        );
      }
      const auth = authorizeRelayPane(shared, storage.getConfig(), { paneId, rpRelayToken });
      if (auth.sessionDirty) {
        storage.saveSession(shared);
      }
      if (auth.authorized && heartbeat) {
        getHeavySubsystems().companionWebManager.recordDesktopRelayHeartbeat();
      } else if (!auth.authorized && auth.reason === 'rp_not_bound') {
        getHeavySubsystems().companionWebManager.clearDesktopRelayHeartbeat();
      }
      const message =
        auth.authorized && takeMessage && heartbeat
          ? getHeavySubsystems().companionWebManager.popNextPendingInput()
          : null;
      return {
        content: [{ type: 'text', text: message ? 'message' : 'empty' }],
        structuredContent: {
          message,
          relayAuthorized: auth.authorized,
          ...(auth.reason ? { relayReason: auth.reason } : {}),
          companionWebStatus: getHeavySubsystems().companionWebManager.getStatus(),
        },
      };
    },
  );

  registerAppAction(
    'story_app_companion_report_result',
    {
      title: 'Report Companion Turn Relay Outcome',
      description: 'Reports desktop delivery failure back to the paired mobile PWA so it can unblock its composer.',
      inputSchema: {
        id: z.string(),
        ok: z.boolean(),
        error: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ id, ok, error }) => {
      getHeavySubsystems().companionWebManager.reportDesktopSendOutcome(id, ok, error);
      return {
        content: [{ type: 'text', text: ok ? 'ok' : 'reported_error' }],
        structuredContent: { ok: true },
      };
    },
  );
}
