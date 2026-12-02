/**
 * 示例 1：最小工具插件（斜杠指令 + 模型工具 + 参数校验）。
 *
 * 直接复制到 `plugins/example-hello.ts` 就能被加载；放在 `examples/` 下不会被自动加载。
 */
import { Context, type PluginConfigSchema, type ReplyContent } from '../src/contracts.ts';

export const name = 'example-hello';
export const inject: string[] = ['pipeline'];

export const schema: PluginConfigSchema = {
  title: '示例：打招呼',
  fields: {
    greeting: { type: 'string', label: '默认问候语', default: '你好' },
    maxChars: { type: 'number', label: '名字最大长度', default: 16, slider: { min: 2, max: 64, step: 2 } },
  },
};

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  const greeting = typeof config.greeting === 'string' ? config.greeting : '你好';
  const maxChars = Math.max(2, Number(config.maxChars) || 16);

  ctx.pipeline.registerTool({
    name: 'example_hello',
    slashCommand: 'hello',        // 用户发 /hello 直接命中，0 token
    triggers: ['打个招呼'],        // 命中关键词时才把 schema 注入模型
    scope: 'all',                 // 'all' | 'group' | 'private'
    timeoutMs: 5_000,
    description: '按名字打招呼（示例插件）',
    parameters: {
      type: 'object',
      properties: { who: { type: 'string', description: '对方称呼' } },
    },
    async execute({ who }: { who?: string }): Promise<string | ReplyContent> {
      const target = String(who ?? '').trim().slice(0, maxChars);
      // 校验写在这里而不是靠参数校验：模型可能不传，也可能传超长
      if (target.length > maxChars) return `名字太长（上限 ${maxChars} 字）。`;
      return target ? `${greeting}，${target}！` : `${greeting}！`;
    },
  });
}
