import type { PersonaContext, PersonaRecord, PersonaStore, ScopeKey, UnifiedMessageEvent } from '../contracts.ts';

export function personaContextOf(persona: PersonaRecord): PersonaContext {
  return { personaId: persona.id, memoryMode: persona.memoryMode };
}

/** 运行时选定的人格随本轮事件传递。 */
export const turnPersonaContexts = new WeakMap<UnifiedMessageEvent, PersonaContext>();
/** Only the in-flight request may read its pending attachment. Never copy to background jobs. */
export const turnInputIds = new WeakMap<UnifiedMessageEvent, readonly string[]>();

export const turnToolCeilings = new WeakMap<UnifiedMessageEvent, readonly string[]>();

/** Carry the original turn's persona and policy across a detached tool invocation. */
export function snapshotToolEvent(event: UnifiedMessageEvent): {
  event: UnifiedMessageEvent;
  personaContext?: Readonly<PersonaContext>;
  allowedTools?: readonly string[];
} {
  const snapshot = { ...event, onProgress: undefined, onToolSettled: undefined };
  const persona = turnPersonaContexts.get(event);
  const personaContext = persona ? Object.freeze({ ...persona }) : undefined;
  if (personaContext) turnPersonaContexts.set(snapshot, personaContext);
  return { event: snapshot, personaContext, allowedTools: turnToolCeilings.get(event) };
}

/**
 * 人格解析（turn-runner 与主动回复共用）。
 *
 * 优先级：decider 显式指定 → 会话绑定 → 机器人默认 → 全局默认 → 栞汐 → 库内第一个人格。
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
  onSource?: (source: 'rule' | 'session' | 'bot' | 'default') => void;
  /** decider（如 ext-session-rules）给出的显式人格。 */
  preferredId?: string;
}

export interface PersonaResolver {
  resolve(input: PersonaResolveInput): string;
}

/** Same binding order for the read-only wake check and the actual turn. */
export function boundOrDefaultPersona(personas: PersonaStore, scopeKey: ScopeKey, onSource?: PersonaResolveInput['onSource']): PersonaRecord | undefined {
  const session = personas.personaForSession(scopeKey);
  if (session) { onSource?.('session'); return session; }
  const bot = personas.personaForSession(`bot:${scopeKey.split(':')[0]}`);
  if (bot) { onSource?.('bot'); return bot; }
  onSource?.('default');
  return personas.getDefault() ?? personas.get(DEFAULT_PERSONA_ID) ?? personas.list()[0];
}

export function createPersonaResolver(options: PersonaResolverOptions): PersonaResolver {
  const { personas } = options;

  return {
    resolve({ scopeKey, preferredId, onSource }): string {
      if (preferredId) {
        const preferred = personas.get(preferredId);
        if (preferred) { onSource?.('rule'); return preferred.id; }
      }
      const fallback = boundOrDefaultPersona(personas, scopeKey, onSource);
      if (fallback) return fallback.id;
      const created = personas.create({
        id: options.defaultPersonaId ?? DEFAULT_PERSONA_ID,
        name: options.defaultPersonaName ?? DEFAULT_PERSONA_NAME,
        body: options.defaultPersonaBody ?? DEFAULT_PERSONA_BODY,
      });
      options.log?.info(`已写入默认人格 ${created.id}`);
      return created.id;
    },
  };
}
