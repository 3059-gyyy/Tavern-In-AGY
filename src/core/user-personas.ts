import { createHash, randomUUID } from 'node:crypto';
import type { SessionRuntime, TavernConfig, UserPersonaLibrary, UserPersonaChange } from './types.js';

function personaLibrary(
  activeId: string, profiles: UserPersonaLibrary['profiles'], bindings?: UserPersonaLibrary['cardBindings'],
): UserPersonaLibrary {
  if (!bindings) return { activeId, profiles };
  const ids = new Set(profiles.map(p => p.id));
  const kept = Object.entries(bindings).filter(([cardId, id]) => cardId && ids.has(id));
  return kept.length ? { activeId, profiles, cardBindings: Object.fromEntries(kept) } : { activeId, profiles };
}

// The old scalar fields remain the public projection, including for older plugin builds.
// Legacy libraries are materialized only on a write, never by opening the panel.
export function readUserPersonas(config: TavernConfig): UserPersonaLibrary {
  const active = {
    id: config.userPersonas?.activeId ?? 'original',
    name: config.userName || 'User',
    description: config.userPersona ?? '',
  };
  const saved = config.userPersonas;
  if (!saved) return { activeId: active.id, profiles: [active] };
  const profiles = saved.profiles.map(profile => profile.id === active.id ? active : profile);
  return personaLibrary(active.id, profiles, saved.cardBindings);
}

export function personaRevision(value: UserPersonaLibrary): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function activePersonaSignature(config: TavernConfig): string | undefined {
  // Ignore edits to *other* personas: they must not trigger re-injection.
  if (!config.userPersonas) return undefined;
  return createHash('sha256').update(JSON.stringify([config.userName, config.userPersona])).digest('hex');
}

function personaPatch(config: TavernConfig, library: UserPersonaLibrary) {
  const active = library.profiles.find(p => p.id === library.activeId);
  if (!active) throw new Error('当前玩家不存在，请刷新后再试');
  return {
    userPersonas: library,
    userName: active.name,
    userPersona: active.description,
    // Do not rewrite old story files just because the player switched personas.
    legacyUserName: config.legacyUserName || config.userName || 'User',
  };
}

// 同一卡内临时使用其他人设时，换档、重载和再次选择本卡都应保留手动选择。
export function resolvePersonaForCard(config: TavernConfig, cardId: string | null | undefined) {
  if (!cardId || cardId === config.activeCardId || !config.userPersonas?.cardBindings?.[cardId]) return;
  const library = readUserPersonas(config);
  const activeId = library.cardBindings?.[cardId];
  if (activeId) return personaPatch(config, { ...library, activeId });
}

export function withoutCardBinding(library: UserPersonaLibrary, cardId: string): UserPersonaLibrary {
  const bindings = { ...library.cardBindings };
  delete bindings[cardId];
  return personaLibrary(library.activeId, library.profiles, bindings);
}

export function changeUserPersona(config: TavernConfig, change: UserPersonaChange, revision?: string) {
  const library = readUserPersonas(config);
  if (revision !== personaRevision(library)) throw new Error('玩家列表已更新，请刷新后再试');
  if (change.type === 'unbind') return personaPatch(config, withoutCardBinding(library, change.cardId));
  let { profiles, activeId } = library;
  let nextBindings = library.cardBindings;
  if (change.type !== 'create' && !profiles.some(p => p.id === change.id)) {
    throw new Error('此人设已不存在');
  }
  if (change.type === 'create' || change.type === 'edit') {
    const name = change.name.trim();
    if (!name) throw new Error('玩家称呼不能为空');
    const profile = { name, description: change.description };
    if (change.type === 'create') {
      activeId = randomUUID();
      profiles = [...profiles, { id: activeId, ...profile }];
    } else {
      profiles = profiles.map(p => p.id === change.id ? { ...p, ...profile } : p);
    }
  } else if (change.type === 'activate' || change.type === 'bind') {
    if (change.type === 'bind') nextBindings = { ...nextBindings, [change.cardId]: change.id };
    activeId = change.id;
  } else {
    if (change.id === activeId) throw new Error('请先切换到其他人设，再删除当前玩家');
    profiles = profiles.filter(p => p.id !== change.id);
  }
  return personaPatch(config, personaLibrary(activeId, profiles, nextBindings));
}

// Only the existing one-turn shared handoff carries an outstanding persona.
export function captureTurnPersona(config: TavernConfig, storyKey: string): NonNullable<SessionRuntime['lastTurnPersona']> {
  return { storyKey, userName: config.userName || 'User', userPersona: config.userPersona ?? '', startedAt: Date.now() };
}

export function readTurnPersona(session: SessionRuntime, storyKey: string) {
  const persona = session.lastTurnPersona;
  // Bound abandoned turns without expiring an ordinary long generation or disk-write retry.
  return session.lastUserInputForCommit && persona?.storyKey === storyKey && Date.now() - persona.startedAt <= 30 * 60_000
    ? persona : undefined;
}
