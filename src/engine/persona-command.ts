import type { Context, PersonaStore } from '../contracts.ts';
import { scopeKeyOf } from './scope.ts';

/**
 * 内核 `/人格` 斜杠指令（由 ext-persona 迁移）：
 * - `/人格` 列出人格；
 * - `/人格 <id|name>` 将当前会话绑定到该人格（直连 PersonaStore）。
 */
export function registerPersonaSlash(ctx: Context, personas: PersonaStore): void {
  if (typeof ctx.pipeline?.registerTool !== 'function') return;
  ctx.pipeline.registerTool({
    name: 'kernel_persona',
    slashCommand: '人格',
    scope: 'all',
    description: '列出人格或绑定当前会话人格',
    parameters: { type: 'object', properties: { target: { type: 'string' } } },
    async execute(input, call) {
      const raw = typeof input._raw === 'string' ? input._raw.trim() : typeof input.target === 'string' ? input.target.trim() : '';
      const items = personas.list();
      // 人格绑定键是 scopeKey（迁移后的 persona_sessions.session_id 也是 scopeKey）。
      const scopeKey = call.event ? scopeKeyOf(call.event) : undefined;
      if (!raw) {
        const current = (scopeKey ? personas.personaForSession(scopeKey) : undefined)
          ?? (call.event?.sessionId ? personas.personaForSession(call.event.sessionId) : undefined)
          ?? items.find((persona) => persona.isDefault);
        return items.length === 0
          ? '还没有人格配置。'
          : items.map((persona) => `${persona.id === current?.id ? '● ' : '· '}${persona.name} (${persona.id})`).join('\n');
      }
      const target = items.find((persona) => persona.id === raw || persona.name === raw || persona.name.startsWith(raw) || persona.name.includes(raw));
      if (!target) return `未找到人格：${raw}`;
      if (!scopeKey) return '当前会话不可绑定人格。';
      personas.bindSession(scopeKey, target.id);
      return `已绑定人格 ${target.name}（${target.id}）。`;
    },
  });
}
