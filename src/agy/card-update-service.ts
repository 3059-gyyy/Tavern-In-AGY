/**
 * Copyright 2026 FACK-ANTHROPEEC
 * Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 *
 * Added by 3059-gyyy (2026):
 * - Backend service to check, verify, atomically back up, apply, and roll back
 *   embedded signed card updates (`signed-patch-v1`) using system-proxy-aware HTTPS fetch.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  applySignedPatchToCard,
  detectCardUpdater,
  validateCardUpdaterBaseUrl,
  verifySignedManifest,
  type CardUpdateConflict,
  type CardUpdaterProtocol,
  type SignedUpdateManifest,
} from '../core/card-updater.js';
import { renameWithRetry, type TavernStorage } from '../core/storage.js';
import type { CharacterCard } from '../core/types.js';
import { createUpdateFetcher, type FetchResponseLike, type UpdateFetchLike } from './update-runtime.js';

export const MAX_CARD_MANIFEST_BYTES = 32 * 1024;
export const MAX_CARD_PATCH_BYTES = 36 * 1024 * 1024;
export const DEFAULT_MAX_UPDATE_STEPS = 8;
const MAX_BACKUPS_PER_CARD = 5;

export interface CardUpdateBackupInfo {
  available: boolean;
  fromBuild?: number;
  toBuild?: number;
  backedUpAt?: string;
}

export interface CardUpdateStepInfo {
  from: number;
  to: number;
  notes: string;
  sha256: string;
}

export type CheckCardEmbeddedUpdateResult =
  | {
      supported: false;
      backup: CardUpdateBackupInfo;
    }
  | {
      supported: true;
      protocol: CardUpdaterProtocol;
      product: string;
      scriptName: string;
      baseUrl: string;
      currentBuild: number;
      latestBuild: number;
      hasUpdate: boolean;
      steps: CardUpdateStepInfo[];
      notes: string;
      checkedAt: string;
      backup: CardUpdateBackupInfo;
    };

export type ApplyCardEmbeddedUpdateResult =
  | {
      ok: true;
      alreadyUpToDate: true;
      fromBuild: number;
      toBuild: number;
      appliedSteps: CardUpdateStepInfo[];
      overwrittenItems: CardUpdateConflict[];
      backup: CardUpdateBackupInfo;
    }
  | {
      ok: true;
      alreadyUpToDate: false;
      fromBuild: number;
      toBuild: number;
      appliedSteps: CardUpdateStepInfo[];
      overwrittenItems: CardUpdateConflict[];
      embeddedLorebookCount: number;
      worldbookName?: string;
      backup: CardUpdateBackupInfo;
    }
  | {
      ok: false;
      needsForce: true;
      conflicts: CardUpdateConflict[];
      fromBuild: number;
      toBuild: number;
    };

export interface RollbackCardEmbeddedUpdateResult {
  ok: true;
  cardId: string;
  restoredBuild?: number;
  backedUpAt?: string;
}

interface StoredCardBackupRecord {
  version: 1;
  cardId: string;
  cardName: string;
  fromBuild: number;
  toBuild: number;
  backedUpAt: string;
  card: CharacterCard;
}

function safeBackupSlug(cardId: string): string {
  return cardId.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
}

function getBackupDir(storage: TavernStorage): string {
  return path.join(storage.rootDir, 'backups', 'card-updates');
}

function getLatestBackupPath(storage: TavernStorage, cardId: string): string {
  return path.join(getBackupDir(storage), `${safeBackupSlug(cardId)}.latest.json`);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const tmpPath = `${filePath}.${nonce}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  renameWithRetry(tmpPath, filePath);
}

function readBackupRecord(filePath: string): StoredCardBackupRecord | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<StoredCardBackupRecord>;
    if (!raw || raw.version !== 1 || !raw.card || typeof raw.card !== 'object') return null;
    return raw as StoredCardBackupRecord;
  } catch {
    return null;
  }
}

export function getCardUpdateBackupInfo(storage: TavernStorage, cardId: string): CardUpdateBackupInfo {
  const record = readBackupRecord(getLatestBackupPath(storage, cardId));
  if (!record || record.card.id !== cardId) {
    return { available: false };
  }
  return {
    available: true,
    fromBuild: record.fromBuild,
    toBuild: record.toBuild,
    backedUpAt: record.backedUpAt,
  };
}

function pruneArchives(backupDir: string, slug: string): void {
  try {
    const prefix = `${slug}-`;
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.json') && !f.endsWith('.latest.json'))
      .map((f) => {
        const full = path.join(backupDir, f);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtimeMs: number } => x !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_BACKUPS_PER_CARD)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore prune failures
      }
    }
  } catch {
    // ignore prune failures
  }
}

function saveCardBackup(
  storage: TavernStorage,
  card: CharacterCard,
  fromBuild: number,
  toBuild: number,
): void {
  const backupDir = getBackupDir(storage);
  fs.mkdirSync(backupDir, { recursive: true });
  const slug = safeBackupSlug(card.id);
  const backedUpAt = new Date().toISOString();
  const record: StoredCardBackupRecord = {
    version: 1,
    cardId: card.id,
    cardName: card.name,
    fromBuild,
    toBuild,
    backedUpAt,
    card,
  };
  writeJsonAtomic(getLatestBackupPath(storage, card.id), record);
  const stamp = backedUpAt.replace(/[:.]/g, '-');
  const archivePath = path.join(backupDir, `${slug}-${fromBuild}-${stamp}.json`);
  try {
    writeJsonAtomic(archivePath, record);
    pruneArchives(backupDir, slug);
  } catch {
    // Latest rollback file is already written safely; archive prune errors are non-fatal.
  }
}

function headerValue(headers: FetchResponseLike['headers'], name: string): string {
  if (!headers) return '';
  const maybeGet = (headers as { get?: unknown }).get;
  if (typeof maybeGet === 'function') {
    return (maybeGet as (key: string) => string | null | undefined).call(headers, name) || '';
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== lower) continue;
    return Array.isArray(value) ? String(value[0] || '') : String(value ?? '');
  }
  return '';
}

async function drainBody(res: FetchResponseLike | null | undefined): Promise<void> {
  try {
    const body = res?.body as { cancel?: () => unknown } | null | undefined;
    await Promise.resolve(body?.cancel?.());
  } catch {
    // ignore
  }
}

export async function fetchTextWithLimit(
  rawUrl: string,
  opts: { maxBytes: number; timeoutMs: number; fetcher?: UpdateFetchLike; allowedOrigin?: string },
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的更新地址: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('仅允许使用无凭据的 HTTPS 地址读取角色卡更新');
  }
  if (opts.allowedOrigin && parsed.origin !== opts.allowedOrigin) {
    throw new Error('更新文件地址与角色卡声明的更新源不一致');
  }

  const fetcher = opts.fetcher ?? (await createUpdateFetcher());
  let res: FetchResponseLike;
  try {
    res = await fetcher(parsed.href, {
      method: 'GET',
      headers: {
        Accept: 'application/json,text/plain;q=0.9,*/*;q=0.8',
        'Cache-Control': 'no-store',
        'User-Agent': 'TavernInAGY-CardUpdater',
      },
      redirect: 'error',
      timeoutMs: opts.timeoutMs,
      signal: AbortSignal.timeout(Math.max(1000, opts.timeoutMs)),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`连接更新源失败（${parsed.hostname}）: ${message}`);
  }

  if (res.status >= 300 && res.status < 400) {
    await drainBody(res);
    throw new Error(`更新源返回了重定向（HTTP ${res.status}），已拒绝跟随`);
  }
  if (res.status < 200 || res.status >= 300) {
    await drainBody(res);
    throw new Error(
      res.status === 404
        ? '未找到对应的更新清单或补丁文件（HTTP 404）'
        : `更新源返回 HTTP ${res.status}，请稍后重试`,
    );
  }

  const contentLenRaw = headerValue(res.headers, 'content-length').trim();
  if (contentLenRaw) {
    const contentLen = Number(contentLenRaw);
    if (Number.isFinite(contentLen) && contentLen > opts.maxBytes) {
      await drainBody(res);
      throw new Error(`更新文件体积超出限制（${contentLen} > ${opts.maxBytes} 字节）`);
    }
  }

  const body = res.body as (AsyncIterable<unknown> & { cancel?: () => unknown }) | null | undefined;
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of body) {
      const buf =
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk as Uint8Array);
      totalBytes += buf.length;
      if (totalBytes > opts.maxBytes) {
        await drainBody(res);
        throw new Error(`更新文件体积超出限制（> ${opts.maxBytes} 字节）`);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > opts.maxBytes) {
      throw new Error(`更新文件体积超出限制（> ${opts.maxBytes} 字节）`);
    }
    return text;
  }

  throw new Error('更新源响应无法读取');
}

function assertValidUpdaterOrigin(baseUrl: string): string {
  const safe = validateCardUpdaterBaseUrl(baseUrl);
  if (!safe) throw new Error('角色卡声明的更新源地址不安全或无效');
  return new URL(safe).origin;
}

export async function checkCardEmbeddedUpdate(
  card: CharacterCard,
  opts?: { fetcher?: UpdateFetchLike; maxSteps?: number; backup?: CardUpdateBackupInfo },
): Promise<CheckCardEmbeddedUpdateResult> {
  const backup = opts?.backup ?? { available: false };
  const descriptor = detectCardUpdater(card);
  if (!descriptor) {
    return { supported: false, backup };
  }

  const allowedOrigin = assertValidUpdaterOrigin(descriptor.baseUrl);
  const fetcher = opts?.fetcher ?? (await createUpdateFetcher());
  const maxSteps = Math.max(1, Math.min(20, Math.trunc(opts?.maxSteps ?? DEFAULT_MAX_UPDATE_STEPS)));
  const visited = new Set<number>();
  const steps: CardUpdateStepInfo[] = [];
  let build = descriptor.currentBuild;

  for (let i = 0; i < maxSteps; i += 1) {
    if (visited.has(build)) {
      throw new Error(`更新清单出现循环引用（批次 ${build}）`);
    }
    visited.add(build);
    const manifestText = await fetchTextWithLimit(`${descriptor.baseUrl}${build}.json`, {
      maxBytes: MAX_CARD_MANIFEST_BYTES,
      timeoutMs: 25_000,
      fetcher,
      allowedOrigin,
    });
    const manifest: SignedUpdateManifest = verifySignedManifest(manifestText, {
      product: descriptor.product,
      publicKeySpkiBase64: descriptor.publicKeySpkiBase64,
      fromBuild: build,
    });
    if (manifest.to === build) {
      break;
    }
    steps.push({
      from: manifest.from,
      to: manifest.to,
      notes: manifest.notes,
      sha256: manifest.sha256,
    });
    build = manifest.to;
  }

  return {
    supported: true,
    protocol: descriptor.protocol,
    product: descriptor.product,
    scriptName: descriptor.scriptName,
    baseUrl: descriptor.baseUrl,
    currentBuild: descriptor.currentBuild,
    latestBuild: build,
    hasUpdate: steps.length > 0,
    steps,
    notes: steps
      .map((s) => s.notes.trim())
      .filter(Boolean)
      .join('\n\n'),
    checkedAt: new Date().toISOString(),
    backup,
  };
}

export async function applyCardEmbeddedUpdate(
  storage: TavernStorage,
  cardId: string,
  opts?: { forceOverwriteModified?: boolean; fetcher?: UpdateFetchLike; maxSteps?: number },
): Promise<ApplyCardEmbeddedUpdateResult> {
  const originalCard = storage.getCard(cardId);
  if (!originalCard) {
    throw new Error(`找不到角色卡: ${cardId}`);
  }
  const initialDescriptor = detectCardUpdater(originalCard);
  if (!initialDescriptor) {
    throw new Error(`角色卡「${originalCard.name}」不包含受支持的内置更新器`);
  }

  const allowedOrigin = assertValidUpdaterOrigin(initialDescriptor.baseUrl);
  const fetcher = opts?.fetcher ?? (await createUpdateFetcher());
  const maxSteps = Math.max(1, Math.min(20, Math.trunc(opts?.maxSteps ?? DEFAULT_MAX_UPDATE_STEPS)));
  const initialBuild = initialDescriptor.currentBuild;
  const visited = new Set<number>();

  let workingCard = originalCard;
  let currentDescriptor = initialDescriptor;
  let build = initialBuild;
  const appliedSteps: CardUpdateStepInfo[] = [];
  const overwrittenItems: CardUpdateConflict[] = [];

  for (let i = 0; i < maxSteps; i += 1) {
    if (visited.has(build)) {
      throw new Error(`更新清单出现循环引用（批次 ${build}）`);
    }
    visited.add(build);
    const manifestText = await fetchTextWithLimit(`${currentDescriptor.baseUrl}${build}.json`, {
      maxBytes: MAX_CARD_MANIFEST_BYTES,
      timeoutMs: 25_000,
      fetcher,
      allowedOrigin,
    });
    const manifest = verifySignedManifest(manifestText, {
      product: currentDescriptor.product,
      publicKeySpkiBase64: currentDescriptor.publicKeySpkiBase64,
      fromBuild: build,
    });
    if (manifest.to === build) {
      break;
    }

    const patchText = await fetchTextWithLimit(
      `${currentDescriptor.baseUrl}${build}-${manifest.to}.json`,
      {
        maxBytes: MAX_CARD_PATCH_BYTES,
        timeoutMs: 60_000,
        fetcher,
        allowedOrigin,
      },
    );

    const applied = applySignedPatchToCard(workingCard, patchText, {
      descriptor: currentDescriptor,
      manifest,
      forceOverwriteModified: opts?.forceOverwriteModified,
    });
    if (!applied.ok) {
      return {
        ok: false,
        needsForce: true,
        conflicts: applied.conflicts,
        fromBuild: initialBuild,
        toBuild: manifest.to,
      };
    }

    workingCard = applied.card;
    overwrittenItems.push(...applied.overwrittenItems);
    appliedSteps.push({
      from: manifest.from,
      to: manifest.to,
      notes: manifest.notes,
      sha256: manifest.sha256,
    });
    build = manifest.to;

    const nextDescriptor = detectCardUpdater(workingCard);
    if (!nextDescriptor) {
      throw new Error(`更新至批次 ${build} 后未检测到更新器入口，已取消写入`);
    }
    if (nextDescriptor.currentBuild !== build) {
      throw new Error(`更新后更新器批次不匹配（期望 ${build}，实际 ${nextDescriptor.currentBuild}）`);
    }
    currentDescriptor = nextDescriptor;
  }

  if (appliedSteps.length === 0) {
    return {
      ok: true,
      alreadyUpToDate: true,
      fromBuild: initialBuild,
      toBuild: initialBuild,
      appliedSteps: [],
      overwrittenItems: [],
      backup: getCardUpdateBackupInfo(storage, cardId),
    };
  }

  saveCardBackup(storage, originalCard, initialBuild, build);
  storage.saveCard(workingCard);

  return {
    ok: true,
    alreadyUpToDate: false,
    fromBuild: initialBuild,
    toBuild: build,
    appliedSteps,
    overwrittenItems,
    embeddedLorebookCount: workingCard.embeddedLorebook?.entries.length ?? 0,
    worldbookName: workingCard.embeddedLorebook?.name,
    backup: getCardUpdateBackupInfo(storage, cardId),
  };
}

export function rollbackCardEmbeddedUpdate(
  storage: TavernStorage,
  cardId: string,
): RollbackCardEmbeddedUpdateResult {
  const backupPath = getLatestBackupPath(storage, cardId);
  const record = readBackupRecord(backupPath);
  if (!record || record.card.id !== cardId) {
    throw new Error('未找到可恢复的角色卡更新前备份');
  }
  storage.saveCard(record.card);
  try {
    fs.unlinkSync(backupPath);
  } catch {
    // non-fatal cleanup failure
  }
  return {
    ok: true,
    cardId,
    restoredBuild: record.fromBuild,
    backedUpAt: record.backedUpAt,
  };
}
