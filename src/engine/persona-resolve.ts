import type { PersonaContext, PersonaRecord, PersonaStore, ScopeKey, UnifiedMessageEvent } from '../contracts.ts';

export function personaContextOf(persona: PersonaRecord): PersonaContext {
  return { personaId: persona.id, memoryMode: persona.memoryMode };
}

/** 运行时选定的人格随本轮事件传递。 */
export const turnPersonaContexts = new WeakMap<UnifiedMessageEvent, PersonaContext>();

export const turnToolCeilings = new WeakMap<UnifiedMessageEvent, readonly string[]>();

/** Carry the original turn's persona and policy across a detached tool invocation. */
export function snapshotToolEvent(event: UnifiedMessageEvent): {
  event: UnifiedMessageEvent;
  personaContext?: Readonly<PersonaContext>;
  allowedTools?: readonly string[];
} {
  const snapshot = { ...event, onProgress: undefined };
  const persona = turnPersonaContexts.get(event);
  const personaContext = persona ? Object.freeze({ ...persona }) : undefined;
  if (personaContext) turnPersonaContexts.set(snapshot, personaContext);
  return { event: snapshot, personaContext, allowedTools: turnToolCeilings.get(event) };
}

/**
 * 人格解析（turn-runner 与主动回复共用）。
 *
 * 优先级：decider 显式指定 → 会话绑定 → 内置默认人格 → 库内第一个人格 → 空表时幂等创建默认人格。
 * 任何分支都必须返回一个真实存在的 persona id：`WorkingMemoryAssembler` 的段 1 不接受缺失人格。
 */

export const DEFAULT_PERSONA_ID = 'kenshio';
export const DEFAULT_PERSONA_NAME = '栞汐';
export const DEFAULT_PERSONA_BODY = [
  '你是栞汐（Kenshio），一个轻量、温和、记得住事的群聊伙伴。',
  '说话口语化、简短自然，不要暴露"我在执行规则"。',
  '不确定的事先说不确定；群聊里不要复述别人的隐私。',
].join('\n');

export interface PersonaResolverOptions {
  personas: PersonaStore;
  defaultPersonaId?: string;
  defaultPersonaName?: string;
  defaultPersonaBody?: string;
  log?: { info(message: string): void };
}

export interface PersonaResolveInput {
  scopeKey: ScopeKey;
  /** 兼容仍以 sessionId 绑定的历史数据（`group:<gid>`）。 */
  sessionId?: string;
  /** decider（如 ext-session-rules）给出的显式人格。 */
  preferredId?: string;
}

export interface PersonaResolver {
  resolve(input: PersonaResolveInput): string;
}

export function createPersonaResolver(options: PersonaResolverOptions): PersonaResolver {
  const { personas } = options;
  const defaultId = options.defaultPersonaId ?? DEFAULT_PERSONA_ID;

  function ensureDefault(): string | undefined {
    const existing = personas.get(defaultId);
    if (existing) return existing.id;
    if (personas.list().length > 0) return undefined;
    const created = personas.create({
      id: defaultId,
      name: options.defaultPersonaName ?? DEFAULT_PERSONA_NAME,
      body: options.defaultPersonaBody ?? DEFAULT_PERSONA_BODY,
    });
    options.log?.info(`已写入默认人格 ${created.id}`);
    return created.id;
  }

  return {
    resolve({ scopeKey, sessionId, preferredId }): string {
      if (preferredId) {
        const preferred = personas.get(preferredId);
        if (preferred) return preferred.id;
      }
      const bound = personas.personaForSession(String(scopeKey))
        ?? (sessionId ? personas.personaForSession(sessionId) : undefined);
      if (bound) return bound.id;
      const created = ensureDefault();
      if (created) return created;
      const first = personas.list()[0];
      if (first) return first.id;
      // 理论上不可达：ensureDefault 在空表时一定创建成功；保底仍返回默认 id。
      return defaultId;
    },
  };
}
