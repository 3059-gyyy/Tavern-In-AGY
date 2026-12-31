/**
 * Copyright 2026 FACK-ANTHROPEEC
 * Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 *
 * Modified by 3059-gyyy (2026):
 * - Converted CompanionWebSettings into strict 127.0.0.1 loopback-only Local Desktop Browser Heavy Frontend controls
 * - Removed LAN 0.0.0.0, Cloudflare public tunnel, remote QR, and reverse-proxy exposure UI
 * - Retained upstream three-tier copyTextWithFallback helper
 */

import React, { useEffect, useState } from 'react';
import type { CompanionBindMode, CompanionWebConfig, CompanionWebStatusSummary } from '../core/types';

interface Props {
  config?: CompanionWebConfig;
  status?: CompanionWebStatusSummary;
  relayAuthorized?: boolean | null;
  onSave: (patch: {
    enabled?: boolean;
    bindMode?: CompanionBindMode;
    port?: number;
    publicTunnel?: boolean;
  }) => Promise<void>;
  onRotateSecret: () => Promise<void>;
  onCopyFallback?: (text: string) => Promise<boolean>;
  onLaunchDesktopBrowser?: () => Promise<void>;
  onReclaimSidePaneRender?: () => Promise<void>;
}

/**
 * Three-tier clipboard copy:
 * 1. `navigator.clipboard.writeText` (may reject with NotAllowedError inside sandboxed iframes)
 * 2. Legacy `textarea + document.execCommand('copy')` (only succeeds when return value is true)
 * 3. Optional host-side MCP clipboard fallback (`story_app_copy_clipboard`)
 */
export async function copyTextWithFallback(
  text: string,
  fallback?: (text: string) => Promise<boolean>,
): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // A restricted iframe can deny access to the getter itself or reject writeText.
  }

  if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    try {
      ta.focus();
      ta.select();
      if (typeof ta.setSelectionRange === 'function') {
        ta.setSelectionRange(0, text.length);
      }
      if (document.execCommand('copy')) {
        return true;
      }
    } catch {
      // Fall through to host clipboard fallback.
    } finally {
      ta.remove();
    }
  }

  if (fallback) {
    try {
      return Boolean(await fallback(text));
    } catch {
      return false;
    }
  }

  return false;
}

export function CompanionWebSettings({
  config,
  status,
  relayAuthorized,
  onSave,
  onRotateSecret,
  onCopyFallback,
  onLaunchDesktopBrowser,
  onReclaimSidePaneRender,
}: Props) {
  const enabled = Boolean(config?.enabled);
  const currentPort = config?.port ?? 18765;

  const [portDraft, setPortDraft] = useState<string>(String(currentPort));
  const [busy, setBusy] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<'ok' | 'fail' | null>(null);

  useEffect(() => {
    setPortDraft(String(currentPort));
  }, [currentPort]);

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const commitPort = () => {
    const parsed = Number(portDraft.trim());
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      setPortDraft(String(currentPort));
      return;
    }
    if (parsed === currentPort) return;
    void runAction(() => onSave({ port: parsed, bindMode: 'loopback', publicTunnel: false }));
  };

  const copyPairUrl = async () => {
    if (!status?.pairUrl) return;
    const ok = await copyTextWithFallback(status.pairUrl, onCopyFallback);
    setCopiedUrl(ok ? 'ok' : 'fail');
    window.setTimeout(() => setCopiedUrl(null), 1800);
  };

  return (
    <div className="card-box companion-settings-card">
      <div className="row">
        <div>
          <strong>本机浏览器重前端服务（127.0.0.1 纯本地环回）</strong>
          <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
            将大型角色卡 UI、助手脚本与音频交给本机 Chrome / Edge 独立渲染，Antigravity 仅负责文字逻辑与发话中继
          </div>
        </div>
        <label className="st-switch" title="开启或关闭本机 127.0.0.1 浏览器重前端服务">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={(e) => {
              const nextEnabled = e.currentTarget.checked;
              void runAction(() =>
                onSave({ enabled: nextEnabled, bindMode: 'loopback', publicTunnel: false }),
              );
            }}
          />
          <span className="st-slider" />
        </label>
      </div>

      {status?.lastError && (
        <div className="companion-alert-error" role="alert">
          启动异常：{status.lastError}
        </div>
      )}

      <div className="companion-settings-body" style={{ marginTop: 10 }}>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <span className={`companion-pill ${status?.running ? 'ok' : 'muted-pill'}`}>
            {status?.running ? `运行中 · 127.0.0.1:${status.port}` : '按需待命（点击顶栏「🌐 浏览器重前端」自动拉起）'}
          </span>
          <span
            className="companion-pill ok"
            title="物理绑定 127.0.0.1，拒绝 0.0.0.0 局域网、公网隧道及一切 X-Forwarded / CF 反向代理请求头"
          >
            🔒 仅本机 127.0.0.1 · 零远程接口
          </span>
          <span className="companion-pill ok">
            🛡️ ChaCha20-Poly1305 + HMAC 鉴权
          </span>
          <span className={`companion-pill ${status?.desktopRelayOnline ? 'ok' : 'muted-pill'}`}>
            {status?.desktopRelayOnline ? '侧栏发话中继在线' : '等待 /rp 窗口接管'}
          </span>
          {relayAuthorized === false && (
            <span className="companion-pill muted-pill">
              当前窗口未开 /rp（不抢单）
            </span>
          )}
          <span className="companion-pill muted-pill">
            已连本机标签页：{status?.connectedClients ?? 0}
          </span>
        </div>

        <div className="row" style={{ gap: 10, flexWrap: 'wrap', marginTop: 8 }}>
          <label className="companion-field" style={{ maxWidth: 180 }}>
            <span className="muted">本机环回端口（127.0.0.1）</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="input"
                type="number"
                min={1024}
                max={65535}
                value={portDraft}
                disabled={busy}
                onChange={(e) => setPortDraft(e.target.value)}
                onBlur={commitPort}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitPort();
                }}
              />
              <button type="button" className="btn btn-xs" disabled={busy} onClick={commitPort}>
                应用
              </button>
            </div>
          </label>

          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {onLaunchDesktopBrowser && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={busy}
                onClick={() => void runAction(onLaunchDesktopBrowser)}
              >
                🌐 在本机浏览器打开重前端
              </button>
            )}
            {status?.desktopHeavyActive && onReclaimSidePaneRender && (
              <button
                type="button"
                className="btn btn-xs"
                disabled={busy}
                onClick={() => void runAction(onReclaimSidePaneRender)}
              >
                ↩ 收回至侧边栏渲染
              </button>
            )}
            {status?.running && status.pairUrl && (
              <button
                type="button"
                className="btn btn-xs"
                disabled={busy}
                onClick={() => void copyPairUrl()}
              >
                {copiedUrl === 'ok' ? '已复制本机地址' : copiedUrl === 'fail' ? '复制失败' : '复制本机地址'}
              </button>
            )}
            {enabled && (
              <button
                type="button"
                className="btn btn-xs"
                disabled={busy}
                onClick={() => void runAction(onRotateSecret)}
                title="重置本机加密会话密钥并断开已打开的浏览器标签页"
              >
                重置本机密钥
              </button>
            )}
          </div>
        </div>

        <div className="muted" style={{ fontSize: 11.5, lineHeight: 1.55, marginTop: 6 }}>
          安全说明：本分支已物理移除 <code>0.0.0.0</code> 局域网监听与 <code>cloudflared</code> 公网隧道，并在网关层拦截所有非环回 <code>Host</code> / <code>Origin</code> 与反向代理请求头（<code>X-Forwarded-*</code> / <code>CF-*</code>），杜绝任何远程暴露或反代风险。
        </div>
      </div>
    </div>
  );
}
