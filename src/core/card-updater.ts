/**
 * Copyright 2026 FACK-ANTHROPEEC
 * Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 *
 * Added by 3059-gyyy (2026):
 * - Pure core detector, ECDSA P-256 manifest verifier, and signed-patch applier
 *   for character cards embedding the `signed-patch-v1` (e.g. Daliang `update618`) updater protocol.
 */

import crypto from 'node:crypto';
import { addCardMediaOrigins, extractOriginsFromText } from './card-parser.js';
import { parseLorebookJson } from './lorebook-engine.js';
import { normalizeScriptButtons } from './helper-scripts.js';
import { parseRegexPlacement } from './tavern-helper-compat.js';
import type { CharacterCard, RegexScript, TavernHelperScript } from './types.js';

export type CardUpdaterProtocol = 'signed-patch-v1';

export interface CardUpdaterDescriptor {
  protocol: CardUpdaterProtocol;
  scriptId: string;
  scriptName: string;
  product: string;
  currentBuild: number;
  publicKeySpkiBase64: string;
  baseUrl: string;
}

export interface CardUpdaterInfo {
  protocol: CardUpdaterProtocol;
  product: string;
  currentBuild: number;
  scriptName: string;
  baseHost: string;
}

export interface SignedUpdateManifest {
  product: string;
  key: string;
  from: number;
  to: number;
  notes: string;
  sha256: string;
}

export interface CardUpdateConflict {
  kind: 'scripts' | 'regex' | 'entries';
  id: string;
  name: string;
}

export type ApplySignedPatchResult =
  | {
      ok: true;
      card: CharacterCard;
      changedCount: number;
      addedCount: number;
      overwrittenItems: CardUpdateConflict[];
      worldbookUpdated: boolean;
      embeddedLorebookCount: number;
    }
  | {
      ok: false;
      needsForce: true;
      conflicts: CardUpdateConflict[];
    };

const UPDATER_HEADER_RE =
  /\bconst\s+build\s*=\s*(\d{6,14})\s*,\s*pub\s*=\s*['"]([A-Za-z0-9+/=]{40,200})['"]\s*,\s*base\s*=\s*['"](https:\/\/[^'"]+\/)['"]/;
const UPDATER_PRODUCT_RE = /m\.product\s*===\s*['"]([a-zA-Z0-9._-]+)['"]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const FORBIDDEN_PATCH_KEYS = new Set([
  'id',
  'uid',
  'enabled',
  'disabled',
  'disable',
  'data',
  '__proto__',
  'prototype',
  'constructor',
]);

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '::'
  ) {
    return true;
  }
  // Reject IPv6 link-local (fe80::/10) and unique-local (fc00::/7)
  if (host.includes(':')) {
    if (/^(?:fe[89ab]|f[cd])[0-9a-f]{0,2}:/i.test(host)) return true;
    // IPv4-mapped IPv6
    const mapped = host.match(/::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
    if (mapped) return isPrivateOrLocalHostname(mapped[1]);
    return false;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) return true;
  return false;
}

/**
 * Validates that a card-declared updater base URL is a strict public HTTPS directory URL
 * with no credentials, query string, or hash fragment.
 */
export function validateCardUpdaterBaseUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (!parsed.pathname.endsWith('/')) return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  return parsed.href;
}

export function detectCardUpdater(
  card: Pick<CharacterCard, 'tavernHelperScripts'> | null | undefined,
): CardUpdaterDescriptor | null {
  const scripts = card?.tavernHelperScripts;
  if (!Array.isArray(scripts)) return null;
  for (const script of scripts) {
    if (!script || typeof script.content !== 'string') continue;
    const header = UPDATER_HEADER_RE.exec(script.content);
    if (!header) continue;
    const productMatch = UPDATER_PRODUCT_RE.exec(script.content);
    if (!productMatch) continue;
    const build = Number(header[1]);
    if (!Number.isSafeInteger(build) || build <= 0) continue;
    const baseUrl = validateCardUpdaterBaseUrl(header[3]);
    if (!baseUrl) continue;
    return {
      protocol: 'signed-patch-v1',
      scriptId: typeof script.id === 'string' ? script.id : '',
      scriptName: String(script.name || 'Card Updater'),
      product: productMatch[1],
      currentBuild: build,
      publicKeySpkiBase64: header[2],
      baseUrl,
    };
  }
  return null;
}

export function summarizeCardUpdater(
  card: Pick<CharacterCard, 'tavernHelperScripts'> | null | undefined,
): CardUpdaterInfo | undefined {
  const descriptor = detectCardUpdater(card);
  if (!descriptor) return undefined;
  let baseHost = '';
  try {
    baseHost = new URL(descriptor.baseUrl).hostname;
  } catch {
    baseHost = '';
  }
  return {
    protocol: descriptor.protocol,
    product: descriptor.product,
    currentBuild: descriptor.currentBuild,
    scriptName: descriptor.scriptName,
    baseHost,
  };
}

/**
 * Canonical recursive key-sorted JSON serialization matching `update618`'s `stable(x)`.
 */
export function stableJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v as Record<string, unknown>)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]]),
        )
      : v,
  );
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function pickOwnKeys(obj: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(obj, key)) {
      out[key] = obj[key];
    }
  }
  return out;
}

/**
 * Verifies an ECDSA P-256 SHA-256 signed update manifest (IEEE P1363 raw r||s signature,
 * matching WebCrypto SubtleCrypto output) against the card's pinned public key and build.
 */
export function verifySignedManifest(
  rawJsonText: string,
  expected: { product: string; publicKeySpkiBase64: string; fromBuild: number },
): SignedUpdateManifest {
  let envelope: unknown;
  try {
    envelope = JSON.parse(rawJsonText);
  } catch {
    throw new Error('更新清单不是有效的 JSON');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('更新清单格式无效');
  }
  const { payload, signature } = envelope as { payload?: unknown; signature?: unknown };
  if (typeof payload !== 'string' || typeof signature !== 'string' || !payload || !signature) {
    throw new Error('更新清单缺少 payload 或 signature');
  }

  let verified = false;
  try {
    const pubKey = crypto.createPublicKey({
      key: Buffer.from(expected.publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    verified = crypto.verify(
      'sha256',
      Buffer.from(payload, 'utf8'),
      { key: pubKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64'),
    );
  } catch {
    throw new Error('更新清单公钥或签名格式无效');
  }
  if (!verified) {
    throw new Error('更新清单签名校验失败，已取消更新');
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(payload);
  } catch {
    throw new Error('更新清单 payload 不是有效的 JSON');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('更新清单 payload 格式无效');
  }
  const m = manifest as Record<string, unknown>;
  if (m.product !== expected.product) {
    throw new Error('更新清单 product 与当前角色卡不匹配');
  }
  if (m.key !== expected.publicKeySpkiBase64) {
    throw new Error('更新清单公钥与当前角色卡不匹配');
  }
  if (m.from !== expected.fromBuild) {
    throw new Error('更新清单起始批次与当前角色卡不匹配');
  }
  if (typeof m.to !== 'number' || !Number.isSafeInteger(m.to) || m.to < expected.fromBuild) {
    throw new Error('更新清单目标批次无效');
  }
  if (typeof m.sha256 !== 'string' || !SHA256_HEX_RE.test(m.sha256)) {
    throw new Error('更新清单缺少合法的 SHA-256 摘要');
  }
  return {
    product: m.product,
    key: m.key,
    from: m.from,
    to: m.to,
    notes: typeof m.notes === 'string' ? m.notes : '',
    sha256: m.sha256,
  };
}

interface RawPatchChange {
  kind: string;
  id: unknown;
  before: string | null;
  value: Record<string, unknown>;
}

function normalizeAddedHelperScript(value: Record<string, unknown>): TavernHelperScript {
  const rawButton =
    value.button && typeof value.button === 'object' && !Array.isArray(value.button)
      ? (value.button as Record<string, unknown>)
      : undefined;
  const normalizedButton = rawButton
    ? { enabled: rawButton.enabled !== false, buttons: normalizeScriptButtons(rawButton.buttons) }
    : undefined;
  const dataObj =
    value.data && typeof value.data === 'object' && !Array.isArray(value.data)
      ? (value.data as Record<string, unknown>)
      : undefined;
  return {
    id: typeof value.id === 'string' ? value.id : undefined,
    name: String(value.name ?? 'Unnamed Script'),
    content: String(value.content ?? ''),
    enabled: value.enabled !== false,
    ...(typeof value.info === 'string' ? { info: value.info } : {}),
    ...(dataObj ? { data: dataObj } : {}),
    ...(normalizedButton ? { button: normalizedButton } : {}),
  };
}

function normalizeAddedRegexScript(value: Record<string, unknown>): RegexScript {
  return {
    id: typeof value.id === 'string' ? value.id : undefined,
    scriptName: String(value.scriptName ?? 'Unnamed Regex'),
    findRegex: String(value.findRegex ?? ''),
    replaceString: String(value.replaceString ?? ''),
    disabled: Boolean(value.disabled),
    placement: parseRegexPlacement(value.placement),
    trimStrings: Array.isArray(value.trimStrings) ? value.trimStrings.map(String) : undefined,
    markdownOnly: Boolean(value.markdownOnly),
    promptOnly: Boolean(value.promptOnly),
    runOnEdit: value.runOnEdit !== undefined ? Boolean(value.runOnEdit) : undefined,
    minDepth: typeof value.minDepth === 'number' ? value.minDepth : null,
    maxDepth: typeof value.maxDepth === 'number' ? value.maxDepth : null,
    substituteRegex: typeof value.substituteRegex === 'number' ? value.substituteRegex : 0,
  };
}

function assertAllowedPatchKeys(keys: readonly string[]): void {
  for (const k of keys) {
    if (FORBIDDEN_PATCH_KEYS.has(k)) {
      throw new Error(`更新补丁包含不允许修改的字段: ${k}`);
    }
  }
}

function computeCardResourceOrigins(card: CharacterCard): string[] {
  const origins = new Set<string>();
  addCardMediaOrigins(card.embeddedLorebook, card.customExtensions, origins);
  for (const rx of card.regexScripts ?? []) {
    if (rx.replaceString) extractOriginsFromText(rx.replaceString, origins);
  }
  for (const sc of card.tavernHelperScripts ?? []) {
    if (sc.content) extractOriginsFromText(sc.content, origins);
  }
  return Array.from(origins);
}

function cloneCard(card: CharacterCard): CharacterCard {
  return JSON.parse(JSON.stringify(card)) as CharacterCard;
}

/**
 * Applies a verified Format-1 (array of changes) or Format-2 (changes + full lorebook)
 * signed patch to a cloned CharacterCard without mutating the input card.
 */
export function applySignedPatchToCard(
  card: CharacterCard,
  rawPatchText: string,
  opts: {
    descriptor: CardUpdaterDescriptor;
    manifest: SignedUpdateManifest;
    forceOverwriteModified?: boolean;
  },
): ApplySignedPatchResult {
  if (sha256Hex(rawPatchText) !== opts.manifest.sha256) {
    throw new Error('更新补丁 SHA-256 校验失败，已停止安装');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPatchText);
  } catch {
    throw new Error('更新补丁不是有效的 JSON');
  }

  const nextCard = cloneCard(card);
  nextCard.tavernHelperScripts = Array.isArray(nextCard.tavernHelperScripts)
    ? nextCard.tavernHelperScripts
    : [];
  nextCard.regexScripts = Array.isArray(nextCard.regexScripts) ? nextCard.regexScripts : [];

  let changes: RawPatchChange[];
  let worldbookUpdated = false;

  if (Array.isArray(parsed)) {
    changes = parsed as RawPatchChange[];
  } else if (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).format === 2) {
    const obj = parsed as Record<string, unknown>;
    const rawChanges = obj.changes;
    const rawEntries = obj.entries;
    const rawBook = obj.book as Record<string, unknown> | undefined;
    const rawBookEntries =
      rawBook && rawBook.entries && typeof rawBook.entries === 'object' && !Array.isArray(rawBook.entries)
        ? (rawBook.entries as Record<string, Record<string, unknown>>)
        : null;

    if (
      !Array.isArray(rawChanges) ||
      !Array.isArray(rawEntries) ||
      rawEntries.length === 0 ||
      !rawBook ||
      !rawBookEntries ||
      Object.keys(rawBookEntries).length !== rawEntries.length
    ) {
      throw new Error('更新补丁缺少完整配套的世界书');
    }

    const entriesValid = rawEntries.every((entry, i) => {
      if (!entry || typeof entry !== 'object') return false;
      const e = entry as Record<string, unknown>;
      const bookEntry = rawBookEntries[String(i)];
      return e.id === i && bookEntry?.uid === i && bookEntry.content === e.content;
    });
    if (!entriesValid) {
      throw new Error('更新补丁世界书条目一致性校验失败');
    }

    changes = rawChanges as RawPatchChange[];
    const bookName = String(rawBook.name || nextCard.embeddedLorebook?.name || nextCard.name);
    const bookInput: Record<string, unknown> = {
      ...(nextCard.embeddedLorebook?.nativeFields ?? {}),
      name: bookName,
      ...(typeof rawBook.description === 'string'
        ? { description: rawBook.description }
        : nextCard.embeddedLorebook?.description !== undefined
          ? { description: nextCard.embeddedLorebook.description }
          : {}),
      entries: rawEntries,
    };
    const prevImportedAt = nextCard.embeddedLorebook?.importedAt ?? new Date().toISOString();
    const prevBookId = nextCard.embeddedLorebook?.id;
    const parsedBook = parseLorebookJson(bookInput, bookName, prevBookId);
    parsedBook.importedAt = prevImportedAt;
    nextCard.embeddedLorebook = parsedBook;
    if (typeof rawBook.name === 'string' && rawBook.name.trim()) {
      nextCard.customExtensions = {
        ...(nextCard.customExtensions ?? {}),
        world: rawBook.name.trim(),
      };
    }
    worldbookUpdated = true;
  } else {
    throw new Error('不支持的更新补丁格式');
  }

  let changedCount = 0;
  let addedCount = 0;
  const conflicts: CardUpdateConflict[] = [];
  const overwrittenItems: CardUpdateConflict[] = [];

  for (const item of changes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('更新补丁变更项格式无效');
    }
    const { kind, id, before, value } = item;
    // TavernInAGY stores lorebooks inline inside `embeddedLorebook`; standalone ST `world` patches are skipped.
    if (kind === 'world') continue;
    if (kind !== 'scripts' && kind !== 'regex' && kind !== 'entries') {
      throw new Error(`不支持的更新补丁类型: ${String(kind)}`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('更新补丁变更内容必须是对象');
    }
    if (typeof id !== 'string' && typeof id !== 'number') {
      throw new Error('更新补丁变更项缺少有效的 ID');
    }

    if (kind === 'scripts') {
      const list = nextCard.tavernHelperScripts;
      const hits = list.filter((row) => row.id === String(id));
      if (before === null) {
        if (hits.length > 0 || value.id !== id) {
          throw new Error(`新增脚本编号冲突: ${String(id)}`);
        }
        list.push(normalizeAddedHelperScript(value));
        addedCount += 1;
        continue;
      }
      if (hits.length !== 1) {
        throw new Error(`脚本编号 ${String(id)} 匹配到 ${hits.length} 项，无法安全更新`);
      }
      const row = hits[0] as unknown as Record<string, unknown>;
      const keys = Object.keys(value);
      assertAllowedPatchKeys(keys);
      const picked = pickOwnKeys(row, keys);
      const current = stableJsonStringify(picked);
      if (current === stableJsonStringify(value)) continue;
      const lfPicked = Object.fromEntries(
        Object.entries(picked).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/\r\n/g, '\n') : v]),
      );
      const lfCurrent = stableJsonStringify(lfPicked);
      if (sha256Hex(current) === before || sha256Hex(lfCurrent) === before) {
        Object.assign(row, value);
        changedCount += 1;
      } else {
        const conflict: CardUpdateConflict = {
          kind: 'scripts',
          id: String(id),
          name: String(row.name || id),
        };
        if (opts.forceOverwriteModified) {
          Object.assign(row, value);
          overwrittenItems.push(conflict);
          changedCount += 1;
        } else {
          conflicts.push(conflict);
        }
      }
    } else if (kind === 'regex') {
      const list = nextCard.regexScripts;
      const hits = list.filter((row) => row.id === String(id));
      if (before === null) {
        if (hits.length > 0 || value.id !== id) {
          throw new Error(`新增正则编号冲突: ${String(id)}`);
        }
        list.push(normalizeAddedRegexScript(value));
        addedCount += 1;
        continue;
      }
      if (hits.length !== 1) {
        throw new Error(`正则编号 ${String(id)} 匹配到 ${hits.length} 项，无法安全更新`);
      }
      const row = hits[0] as unknown as Record<string, unknown>;
      const keys = Object.keys(value);
      assertAllowedPatchKeys(keys);
      const picked = pickOwnKeys(row, keys);
      const current = stableJsonStringify(picked);
      if (current === stableJsonStringify(value)) continue;
      const lfPicked = Object.fromEntries(
        Object.entries(picked).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/\r\n/g, '\n') : v]),
      );
      const lfCurrent = stableJsonStringify(lfPicked);
      if (sha256Hex(current) === before || sha256Hex(lfCurrent) === before) {
        Object.assign(row, value);
        changedCount += 1;
      } else {
        const conflict: CardUpdateConflict = {
          kind: 'regex',
          id: String(id),
          name: String(row.scriptName || id),
        };
        if (opts.forceOverwriteModified) {
          Object.assign(row, value);
          overwrittenItems.push(conflict);
          changedCount += 1;
        } else {
          conflicts.push(conflict);
        }
      }
    } else if (kind === 'entries') {
      if (worldbookUpdated) continue;
      const entries = nextCard.embeddedLorebook?.entries;
      if (!entries) {
        throw new Error('角色卡缺少内嵌世界书，无法应用条目补丁');
      }
      const hits = entries.filter((entry) => entry.nativeFields?.id === id || entry.uid === String(id));
      if (before === null) {
        if (hits.length > 0) {
          throw new Error(`新增世界书条目编号冲突: ${String(id)}`);
        }
        const parsedBook = parseLorebookJson(
          { entries: [value] },
          nextCard.embeddedLorebook!.name,
          nextCard.embeddedLorebook!.id,
        );
        if (parsedBook.entries[0]) {
          entries.push(parsedBook.entries[0]);
          addedCount += 1;
        }
        continue;
      }
      if (hits.length !== 1) {
        throw new Error(`世界书条目编号 ${String(id)} 匹配到 ${hits.length} 项，无法安全更新`);
      }
      const row = hits[0] as unknown as Record<string, unknown>;
      const keys = Object.keys(value);
      assertAllowedPatchKeys(keys);
      const picked = pickOwnKeys(row, keys);
      const current = stableJsonStringify(picked);
      if (current === stableJsonStringify(value)) continue;
      const lfPicked = Object.fromEntries(
        Object.entries(picked).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/\r\n/g, '\n') : v]),
      );
      const lfCurrent = stableJsonStringify(lfPicked);
      if (sha256Hex(current) === before || sha256Hex(lfCurrent) === before) {
        Object.assign(row, value);
        changedCount += 1;
      } else {
        const conflict: CardUpdateConflict = {
          kind: 'entries',
          id: String(id),
          name: String(row.comment || id),
        };
        if (opts.forceOverwriteModified) {
          Object.assign(row, value);
          overwrittenItems.push(conflict);
          changedCount += 1;
        } else {
          conflicts.push(conflict);
        }
      }
    }
  }

  if (!opts.forceOverwriteModified && conflicts.length > 0) {
    return {
      ok: false,
      needsForce: true,
      conflicts,
    };
  }

  const updaterScript = nextCard.tavernHelperScripts.find((s) => s.id === opts.descriptor.scriptId);
  if (
    !updaterScript?.content.includes(`const build=${opts.manifest.to}, pub=`) ||
    !updaterScript.content.includes(opts.descriptor.publicKeySpkiBase64)
  ) {
    throw new Error('更新后脚本缺少后续更新入口，已中止安装');
  }

  // Always preserve immutable card identity & portrait fields.
  nextCard.id = card.id;
  nextCard.importedAt = card.importedAt;
  nextCard.avatarDataUrl = card.avatarDataUrl;
  nextCard.avatar = card.avatar;
  nextCard.resourceOrigins = computeCardResourceOrigins(nextCard);

  return {
    ok: true,
    card: nextCard,
    changedCount,
    addedCount,
    overwrittenItems,
    worldbookUpdated,
    embeddedLorebookCount: nextCard.embeddedLorebook?.entries.length ?? 0,
  };
}
