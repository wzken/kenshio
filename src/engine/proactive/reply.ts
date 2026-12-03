import type {
  LlmService,
  OutboundMessage,
  PersonaStore,
  PrivacyViewer,
  RecallService,
  ScopeKey,
  ToolSpec,
  WorkingMemoryAssembler,
} from '../../contracts.ts';
import { createPersonaResolver } from '../persona-resolve.ts';
import { restrictPersonaTools } from '../persona-tool-policy.ts';
import { sessionIdOfScope } from '../scope.ts';
import type { FollowupDirectiveRecord } from './scheduler.ts';

/**
 * 主动回复的真实生成器（替换内核里的 `() => ({ text: '' })` 空壳）。
 *
 * - 复用与真人对话完全相同的稳态前缀（人格 + 核心块 + 常驻工具）+ 尾部召回；
 * - 模型不可用 / 返回空文本时返回空串，由调度器翻成一次失败重试，绝不投递空消息；
 * - 输出做长度裁剪，避免一条主动消息刷屏。
 */

export interface ProactiveReplyOptions {
  personas: PersonaStore;
  workingMemory: WorkingMemoryAssembler;
  recall: RecallService;
  llm: LlmService;
  maxChars?: number;
  now?: () => number;
  defaultPersonaBody?: string;
  residentTools?: () => readonly ToolSpec[];
}

const PROMPT_HEAD = [
  '现在轮到你主动开口（不是回复某个人）。',
  '可以自然地接上之前的话题，或者关心一下对方最近提到的事。',
  '只输出要发送的消息正文：不要引号、不要解释、不要暴露你在执行计划。',
].join('\n');

function viewerOf(scopeKey: ScopeKey, now: number): PrivacyViewer {
  const [network, chatType] = scopeKey.split(':');
  const isPrivate = chatType === 'private';
  return {
    scopeKey,
    network: network ?? 'qq',
    chatType: isPrivate ? 'private' : 'group',
    ...(isPrivate ? { uid: String(scopeKey).split(':').slice(2).join(':') } : {}),
    now,
  };
}

export function createProactiveReplyGenerator(
  options: ProactiveReplyOptions,
): (input: {
  scopeKey: ScopeKey;
  directives: readonly FollowupDirectiveRecord[];
}) => Promise<OutboundMessage> {
  const now = options.now ?? (() => Date.now());
  const maxChars = Math.max(40, Math.floor(options.maxChars ?? 300));
  const resolver = createPersonaResolver({
    personas: options.personas,
    ...(options.defaultPersonaBody ? { defaultPersonaBody: options.defaultPersonaBody } : {}),
  });

  return async ({ scopeKey, directives }) => {
    const at = now();
    const viewer = viewerOf(scopeKey, at);
    const plan = directives.map((directive) => `- ${directive.reason}`).join('\n');
    let personaId: string;
    let frame;
    try {
      personaId = resolver.resolve({ scopeKey });
      const allowedTools = restrictPersonaTools(options.personas.get(personaId));
      const allowedSet = allowedTools === undefined ? undefined : new Set(allowedTools);
      const recalled = options.recall.recall({
        scopeKey,
        viewer,
        text: directives.map((directive) => directive.reason).join(' '),
        limit: 6,
      });
      let nativeTools = true;
      try {
        nativeTools = options.llm.resolveModelInfo('chat').capabilities.tools;
      } catch {
        // 模型未配置时保持默认：工作记忆仍按原生 tools 情况构建。
      }
      frame = options.workingMemory.assemble({
        personaId,
        tools: (options.residentTools?.() ?? []).filter((tool) => allowedSet === undefined || allowedSet.has(tool.name)),
        scopeKey,
        viewer,
        current: { text: '（主动跟进）', receivedAt: at },
        nativeTools,
        autoMemory: [recalled.text, plan ? `### 跟进计划\n${plan}` : ''].filter((part) => part.trim()).join('\n\n'),
      });
    } catch (err) {
      console.warn('[proactive] 组装主动上下文失败（本轮跳过）:', err);
      return { text: '' };
    }

    try {
      const contextText = [
        frame.segments[2]?.text ?? '',
        frame.segments[3]?.text ?? '',
        PROMPT_HEAD,
      ].filter((part) => part.trim()).join('\n\n');
      const result = await options.llm.chat({
        task: 'chat',
        sessionId: sessionIdOfScope(scopeKey),
        systemPrompt: frame.segment1.text,
        systemBlocks: [{ text: frame.segment1.text, cache: true }],
        messages: [
          { role: 'user', content: frame.segments[1]?.text ?? '' },
          { role: 'user', content: contextText },
        ],
      });
      const text = String(result.text ?? '').trim();
      if (!text) return { text: '' };
      return { text: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text };
    } catch (err) {
      // 模型不可用/超时：返回空文本 → 调度器按失败重试，绝不发空消息。
      console.warn('[proactive] 生成主动消息失败（本轮跳过）:', err);
      return { text: '' };
    }
  };
}
