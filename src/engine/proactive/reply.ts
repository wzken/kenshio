import type {
  LlmService,
  OutboundMessage,
  PersonaStore,
  PrivacyViewer,
  ProactiveMotive,
  RecallService,
  ScopeKey,
  ToolSpec,
  WorkingMemoryAssembler,
} from '../../contracts.ts';
import { createPersonaResolver, personaContextOf } from '../persona-resolve.ts';
import { restrictPersonaTools } from '../persona-tool-policy.ts';
import type { ProactiveReplyInput } from './scheduler.ts';

export interface ProactiveReplyOptions {
  personas: PersonaStore;
  getWorkingMemory: () => WorkingMemoryAssembler | undefined;
  getRecall?: () => RecallService | undefined;
  llm: LlmService;
  now?: () => number;
  defaultPersonaBody?: string;
  residentTools?: () => readonly ToolSpec[];
}

const MOTIVE_PROMPT: Readonly<Record<ProactiveMotive, string>> = {
  follow_up: '顺着之前没说完的事自然跟进，不要像任务汇报。',
  unanswered_question: '群里有人问过但一直没人接，补一句有用的回应。',
  memory_surprise: '可以自然提起你记得的一件相关小事，但不要说“根据记忆”或暴露检索过程。',
  interest: '对方聊到了你在意的兴趣点，像群友一样自然接一句。',
  icebreak: '群里安静了一阵，轻轻开个话头，不要强行热场。',
};

function viewerOf(scopeKey: ScopeKey, now: number): PrivacyViewer {
  const [network = 'unknown', chatType, ...target] = scopeKey.split(':');
  const isPrivate = chatType === 'private';
  return {
    scopeKey,
    network,
    chatType: isPrivate ? 'private' : 'group',
    ...(isPrivate ? { uid: target.join(':') } : {}),
    now,
  };
}

function clip(value: string, maxChars: number): string {
  const chars = [...value];
  if (chars.length <= maxChars) return value;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function createProactiveReplyGenerator(
  options: ProactiveReplyOptions,
): (input: ProactiveReplyInput) => Promise<OutboundMessage> {
  const now = options.now ?? (() => Date.now());
  const resolver = createPersonaResolver({
    personas: options.personas,
    ...(options.defaultPersonaBody ? { defaultPersonaBody: options.defaultPersonaBody } : {}),
  });

  return async (input) => {
    if (input.signal?.aborted) return { text: '' };
    const at = now();
    const scopeKey = input.scopeKey;
    const viewer = viewerOf(scopeKey, at);
    const maxChars = Math.max(20, Math.min(600, Math.floor(input.maxChars)));
    let personaId: string;
    let model: { uid: string; fallbackUid?: string } | undefined;
    let frame;
    try {
      personaId = input.personaContext?.personaId ?? resolver.resolve({ scopeKey });
      const persona = options.personas.get(personaId);
      if (!persona || (input.personaContext && persona.memoryMode !== input.personaContext.memoryMode)) return { text: '' };
      const personaContext = personaContextOf(persona);
      if (persona.preferences?.proactive === 'off') return { text: '' };
      if (persona.preferences?.modelUid) model = { uid: persona.preferences.modelUid, fallbackUid: persona.preferences.fallbackUid };
      const directives = input.directives.filter((directive) => directive.scopeKey === scopeKey && directive.personaId === (persona.memoryMode === 'persona' ? persona.id : undefined));
      const safeDirectivePlan = directives.map((directive) => `- ${directive.reason}`).join('\n');
      const allowedTools = restrictPersonaTools(persona);
      const allowedSet = allowedTools === undefined ? undefined : new Set(allowedTools);
      const recall = options.getRecall?.();
      const recalled = recall?.recall({
        scopeKey,
        viewer,
        personaContext,
        text: input.signalHint || safeDirectivePlan || '最近聊过的话题',
        limit: 6,
      });
      let nativeTools = true;
      try {
        nativeTools = options.llm.resolveModelInfo('chat').capabilities.tools;
      } catch {
        // 模型未配置时仍可编译稳定前缀，最终生成会按失败处理。
      }
      const workingMemory = options.getWorkingMemory();
      if (!workingMemory) return { text: '' };
      frame = workingMemory.assemble({
        personaId,
        personaContext,
        tools: (options.residentTools?.() ?? []).filter(
          (tool) => allowedSet === undefined || allowedSet.has(tool.name),
        ),
        scopeKey,
        viewer,
        current: { text: '（主动接话）', receivedAt: at },
        nativeTools,
        autoMemory: [
          recalled?.text ?? '',
          safeDirectivePlan ? `### 跟进事项\n${safeDirectivePlan}` : '',
        ].filter((part) => part.trim()).join('\n\n'),
      });
    } catch {
      return { text: '' };
    }

    const tierPrompt = input.actionTier === 'short_text'
      ? `只回 1~2 句自然口语，最多 ${maxChars} 字，不发分点列表。`
      : `自然说完，最多 ${maxChars} 字，不要写成客服总结。`;
    const prompt = [
      '现在由你主动开口，不是回复某一条指令。',
      MOTIVE_PROMPT[input.motive],
      input.signalHint ? `可参考的信号：${input.signalHint}` : '',
      tierPrompt,
      input.antiAssistantTone !== false
        ? '不要提“主动回复”“信号”“记忆检索”等系统词，不要分点，不要“作为AI”口吻。'
        : '',
      '只输出要发送的正文，不要引号、解释或计划。',
    ].filter(Boolean).join('\n');

    try {
      const result = await options.llm.chat({
        ...(model ? { model } : {}),
        task: 'chat',
        priority: 'background',
        sessionId: scopeKey,
        callerId: 'proactive',
        ...(input.signal ? { signal: input.signal } : {}),
        systemPrompt: frame.segment1.text,
        systemBlocks: [{ text: frame.segment1.text, cache: true }],
        messages: [
          { role: 'user', content: frame.segments[1]?.text ?? '' },
          {
            role: 'user',
            content: [frame.segments[2]?.text ?? '', frame.segments[3]?.text ?? '', prompt]
              .filter((part) => part.trim())
              .join('\n\n'),
          },
        ],
      });
      const text = String(result.text ?? '').trim();
      if (!text) return { text: '' };
      return { text: clip(text, maxChars) };
    } catch {
      return { text: '' };
    }
  };
}
