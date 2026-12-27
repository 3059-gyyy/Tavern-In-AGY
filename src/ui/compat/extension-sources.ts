import { scanModuleImportExportStatements } from './extension-parser';

function normalizePosixExtPath(rawPath: string): string {
  const clean = String(rawPath || '')
    .split(/[?#]/, 1)[0]
    .replace(/\\/g, '/');
  const out: string[] = [];
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join('/');
}

type ClassifiedModuleSpec =
  | { kind: 'external' }
  | { kind: 'st-host' }
  | { kind: 'internal'; candidateRelPath: string; resolvedRelPath: string | null };

export function classifyManagedExtSpecifier(
  extId: string,
  fromRelPath: string,
  rawSpec: string,
  moduleMap: Record<string, string>,
): ClassifiedModuleSpec {
  const trimmed = String(rawSpec || '').trim();
  let rawWithoutQuery = trimmed.split(/[?#]/, 1)[0];
  if (!rawWithoutQuery) return { kind: 'external' };

  const extRootPrefix = `/scripts/extensions/third-party/${extId}/`;
  if (/^https?:\/\//i.test(rawWithoutQuery)) {
    try {
      const parsedUrl = new URL(rawWithoutQuery);
      if (
        parsedUrl.pathname.startsWith(extRootPrefix) ||
        parsedUrl.pathname.startsWith(`/scripts/extensions/${extId}/`)
      ) {
        rawWithoutQuery = parsedUrl.pathname.startsWith(extRootPrefix)
          ? parsedUrl.pathname
          : `${extRootPrefix}${parsedUrl.pathname.slice(`/scripts/extensions/${extId}/`.length)}`;
      } else {
        return { kind: 'external' };
      }
    } catch {
      return { kind: 'external' };
    }
  } else if (/^(?:data:|blob:|node:)/i.test(rawWithoutQuery)) {
    return { kind: 'external' };
  }
  const withoutQuery = rawWithoutQuery;

  const extRootParts = ['scripts', 'extensions', 'third-party', extId];
  const extShortRootParts = ['scripts', 'extensions', extId];

  const resolveCandidateInMap = (relCandidate: string): string | null => {
    const candidates = [
      relCandidate,
      `${relCandidate}.js`,
      `${relCandidate}.mjs`,
      `${relCandidate}/index.js`,
      `${relCandidate}/index.mjs`,
    ];
    for (const c of candidates) {
      if (Object.prototype.hasOwnProperty.call(moduleMap, c)) {
        return c;
      }
    }
    return null;
  };

  if (withoutQuery.startsWith('/')) {
    const absParts: string[] = [];
    for (const seg of withoutQuery.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        absParts.pop();
      } else {
        absParts.push(seg);
      }
    }
    const isInsideExt =
      absParts.length > extRootParts.length &&
      extRootParts.every((seg, idx) => absParts[idx] === seg);
    const isInsideShortExt =
      !isInsideExt &&
      absParts.length > extShortRootParts.length &&
      extShortRootParts.every((seg, idx) => absParts[idx] === seg);
    if (isInsideExt || isInsideShortExt) {
      const prefixLen = isInsideExt ? extRootParts.length : extShortRootParts.length;
      const candidateRel = absParts.slice(prefixLen).join('/');
      return {
        kind: 'internal',
        candidateRelPath: candidateRel,
        resolvedRelPath: resolveCandidateInMap(candidateRel),
      };
    }
    if (/^\/(?:script\.js|scripts\/|lib\/)/i.test(withoutQuery)) {
      return { kind: 'st-host' };
    }
    return { kind: 'external' };
  }

  if (!/^\.\.?(?:\/|$)/.test(withoutQuery)) {
    return { kind: 'external' };
  }

  const fromParts = fromRelPath.split('/').filter(Boolean);
  const dirParts = [...extRootParts, ...fromParts.slice(0, -1)];
  for (const seg of withoutQuery.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (dirParts.length > 0) dirParts.pop();
    } else {
      dirParts.push(seg);
    }
  }

  const staysInsideExt =
    dirParts.length > extRootParts.length &&
    extRootParts.every((seg, idx) => dirParts[idx] === seg);

  if (!staysInsideExt) {
    return { kind: 'st-host' };
  }

  const candidateRelPath = dirParts.slice(extRootParts.length).join('/');
  return {
    kind: 'internal',
    candidateRelPath,
    resolvedRelPath: resolveCandidateInMap(candidateRelPath),
  };
}

// 同一扩展的静态依赖和后续动态导入共用一次解析缓存。每张图独立持有，重新加载扩展时自然失效。
export function createExtensionSources(ext: { id: string; jsFile: string }, modules: Record<string, string>) {
  const normalizedModules: Record<string, string> = {};
  for (const [rawKey, code] of Object.entries(modules)) {
    const cleanKey = normalizePosixExtPath(rawKey);
    if (cleanKey) {
      normalizedModules[cleanKey] = String(code ?? '').replace(/^\uFEFF/, '');
    }
  }

  const entryRel = normalizePosixExtPath(ext.jsFile);
  if (!entryRel || !Object.prototype.hasOwnProperty.call(normalizedModules, entryRel)) {
    throw new Error(`托管扩展 ${ext.id} 缺少入口模块: ${entryRel || ext.jsFile}`);
  }

  const parsedCache = new Map<string, ReturnType<typeof scanModuleImportExportStatements>>();
  const getParsed = (relPath: string) => {
    let cached = parsedCache.get(relPath);
    if (!cached) {
      cached = scanModuleImportExportStatements(normalizedModules[relPath]);
      parsedCache.set(relPath, cached);
    }
    return cached;
  };

  const discoverStaticSubgraph = (
    rootRel: string,
    alreadyReady: Set<string>,
    includeLiteralDynamicForBlob: boolean,
    isWaitCycleTarget?: (targetRel: string) => boolean,
  ): {
    postOrder: string[];
    cyclicBackEdges: Set<string>;
    cycleTargetModules: Set<string>;
    prereqReadyDeps: Set<string>;
  } => {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const postOrder: string[] = [];
    const cyclicBackEdges = new Set<string>();
    const cycleTargetModules = new Set<string>();
    const prereqReadyDeps = new Set<string>();
    const literalDynamicCandidates: string[] = [];

    const dfs = (modRel: string) => {
      visiting.add(modRel);
      const { statements } = getParsed(modRel);
      for (const stmt of statements) {
        if (stmt.kind === 'dynamic-import-expr') continue;
        const classified = classifyManagedExtSpecifier(
          ext.id,
          modRel,
          stmt.spec,
          normalizedModules,
        );
        if (classified.kind !== 'internal') continue;
        if (!classified.resolvedRelPath) {
          if (stmt.kind === 'dynamic-import') {
            continue;
          }
          throw new Error(
            `托管扩展 ${ext.id} 模块 ${modRel} 引用的子模块不存在: ${stmt.spec}`,
          );
        }
        const targetRel = classified.resolvedRelPath;
        if (stmt.kind === 'dynamic-import') {
          if (includeLiteralDynamicForBlob) {
            literalDynamicCandidates.push(targetRel);
          }
          continue;
        }
        if (alreadyReady.has(targetRel)) {
          if (isWaitCycleTarget?.(targetRel)) {
            cyclicBackEdges.add(`${modRel}=>${targetRel}`);
            cycleTargetModules.add(targetRel);
          } else {
            prereqReadyDeps.add(targetRel);
          }
          continue;
        }
        if (visiting.has(targetRel)) {
          cyclicBackEdges.add(`${modRel}=>${targetRel}`);
          cycleTargetModules.add(targetRel);
        } else if (!visited.has(targetRel)) {
          dfs(targetRel);
        }
      }
      visiting.delete(modRel);
      visited.add(modRel);
      postOrder.push(modRel);
    };

    dfs(rootRel);

    // Backwards-compatible legacy `blob` mode pre-links valid literal `import('./lazy.js')` targets
    // without executing them (and without failing boot if a lazy target has missing deps).
    if (includeLiteralDynamicForBlob && literalDynamicCandidates.length > 0) {
      for (const dynTarget of literalDynamicCandidates) {
        if (alreadyReady.has(dynTarget) || visited.has(dynTarget)) continue;
        const snapVisited = new Set(visited);
        const snapPostLen = postOrder.length;
        const snapBackEdges = new Set(cyclicBackEdges);
        const snapCycleTargets = new Set(cycleTargetModules);
        try {
          dfs(dynTarget);
        } catch {
          visiting.clear();
          visited.clear();
          for (const v of snapVisited) visited.add(v);
          postOrder.length = snapPostLen;
          cyclicBackEdges.clear();
          for (const e of snapBackEdges) cyclicBackEdges.add(e);
          cycleTargetModules.clear();
          for (const t of snapCycleTargets) cycleTargetModules.add(t);
        }
      }
    }

    return { postOrder, cyclicBackEdges, cycleTargetModules, prereqReadyDeps };
  };

  return { ext, entryRel, normalizedModules, getParsed, discoverStaticSubgraph };
}
