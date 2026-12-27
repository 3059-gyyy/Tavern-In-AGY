/**
 * Copyright 2026 FACK-ANTHROPEEC
 * Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 *
 * Modified by 3059-gyyy (2026):
 * - Disabled remote IM bidirectional bridge configuration UI under strict local-only security policy
 */

import React from 'react';
import type { ImBridgeConfig } from '../core/types';

export interface ImBridgeStatusSummary {
  hasTelegramToken: boolean;
  hasFeishuSecret: boolean;
  hasDiscordToken: boolean;
  hasMatrixToken: boolean;
  activeRpConversationId: string | null;
  sidecarOnline: boolean;
  relayOnline: boolean;
  effectiveOwner: 'sidecar' | 'relay' | 'none';
  pendingQueueLength: number;
  connectionState: 'idle' | 'connecting' | 'connected' | 'error';
  connectionError?: string;
  lastInboundAt?: number;
  lastInboundPreview?: string;
  lastOutboundAt?: number;
  lastOutboundStatus?: 'ok' | 'error' | 'skipped';
  lastOutboundDetail?: string;
  lastOutboundTurnId?: string;
  lastOutboundChunks?: number;
}

interface ImBridgeSettingsProps {
  config?: ImBridgeConfig;
  status?: ImBridgeStatusSummary;
  onSave: (payload: {
    imBridge?: Partial<ImBridgeConfig>;
    telegramBotToken?: string;
    clearTelegramBotToken?: boolean;
    feishuAppSecret?: string;
    clearFeishuAppSecret?: boolean;
    discordBotToken?: string;
    clearDiscordBotToken?: boolean;
    matrixAccessToken?: string;
    clearMatrixAccessToken?: boolean;
  }) => Promise<void>;
  onTestSend: () => Promise<void>;
}

export function ImBridgeSettings(_props: ImBridgeSettingsProps) {
  return (
    <div className="card-box">
      <div className="row">
        <strong>外部远程 IM 通道（严格纯本地策略已禁用）</strong>
        <span className="badge">🔒 已物理隔离</span>
      </div>
      <div className="muted" style={{ fontSize: 12, lineHeight: 1.6, marginTop: 6 }}>
        为严格保障账号安全、杜绝任何远程入站控制或“反向代理 / 远程中继”误判风险，本本地化分支已彻底移除后台 <code>im-bridge</code> 守护进程并封锁 Telegram / 飞书 / Discord / Matrix 远程触发接口。所有演绎交互仅限本机 Antigravity 窗口与本机 <code>127.0.0.1</code> 浏览器重前端执行。
      </div>
    </div>
  );
}
