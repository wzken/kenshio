# 指令、工具与多轮等待器

`ctx.pipeline.registerTool` 可以把一个函数同时提供给人和模型：用户用斜杠指令直接调用，模型通过工具定义调用。使用「插件 → 能力中心」核对实际生效的启停、别名、范围和触发词。

## 1. 注册工具与 0-Token 斜杠指令

下面的示例只做字符串统计，不依赖模型和外部服务。保存为 `plugins/ext-count.ts`，加载后输入 `/count 栞汐`，预期返回 `共 2 个 Unicode 码点。`。

```ts
import type { Context } from '#kenshio/sdk';

export const name = 'ext-count';
export const inject = { required: ['pipeline'] };

export function apply(ctx: Context): void {
  ctx.pipeline.registerTool({
    name: 'count_code_points',
    slashCommand: 'count',
    triggers: ['统计字符', '码点'],
    resident: false,
    scope: 'all',                 // 'all' | 'group' | 'private'
    adminOnly: false,
    timeoutMs: 15_000,
    description: '统计所给字符串中的 Unicode 码点数',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '待统计的字符串' },
      },
      required: ['text'],
    },
    async execute(args) {
      if (typeof args.text !== 'string' || !args.text) return '请提供要统计的文本。';
      return `共 ${Array.from(args.text).length} 个 Unicode 码点。`;
    },
  });
}
```

- 指令把命令后的文本传给 `parameters.properties` 的第一个字段，同时放入 `_raw`。没有字段时使用 `input`。多参数指令需要自行解析和校验。
- `slashCommand` 本身不会禁止模型调用。只允许真人使用的指令应再声明 `slashOnly: true`。指令直达工具，不经过主对话模型；工具自己调用模型仍会产生用量。
- `resident: true` 适合需要稳定提供的高频工具；其他工具使用 `triggers` 按需入选。会话和权限限制仍然有效，模型能看到定义不等于有执行权限。
- 工具默认超时 15 秒，上限 120 秒。将 `execute` 第二个参数中的 `signal` 传给实际 I/O。长任务建议[交给后台执行](./plugin-ai-jobs.md)。

## 2. 回合守卫（`registerGuard`）与回合规则（`registerTurnRule`）

- **`registerGuard`**：在 `SafetyGate` 之后按注册顺序执行，返回 `false` 即可拦截本轮（绝不可绕过 `SafetyGate`）。
- **`registerTurnRule`**：模型、人格等字段由首个写入者确定；多条规则提供的工具白名单取交集。
- 管理操作声明 `adminOnly: true`，需要再次核验时使用 `ctx.auth.isAdmin(event)`。群主、群管理员和模型给出的角色名称都不能代替 Bot 管理员身份。工具调用的额外限制用同步 `tools/guard` 拒绝；人工审批使用 `tools/pre-execute` 的 `ask` 决策。

```ts
ctx.pipeline.registerGuard('my-rate-guard', (event) => {
  if (event.text.length > 5000) return false;
});
```

## 3. 多轮交互等待器（`waitNextReply`）

分步问答可以通过 `ctx.pipeline.waitNextReply` 等待指定会话、指定用户的下一条消息。下面的函数只接收选项 1、2 或 3，适合从独立的异步流程调用。不要在占用当前会话执行队列的工具里长时间等待下一回合。

```ts
import { scopeKeyOf, type Context, type UnifiedMessageEvent } from '#kenshio/sdk';

export async function waitForChoice(ctx: Context, event: UnifiedMessageEvent, signal: AbortSignal) {
  const scopeKey = scopeKeyOf(event);
  const reply = await ctx.pipeline.waitNextReply({
    sessionId: event.sessionId,
    senderId: event.senderId,
    timeoutMs: 60_000,
    signal,
    filter: next => scopeKeyOf(next) === scopeKey && next.threadId === event.threadId
      && /^[123]$/.test(next.text.trim()),
  });
  return reply ? Number(reply.text.trim()) : null;
}
```

### 安全与清理保障
- 等待器只在 `SafetyGate` 检查通过后拦截匹配用户的下一条消息，命中后不会触发主 LLM 回复。
- 同一 `(sessionId, senderId)` 重复等待时，旧等待器以 `null` 结束。超时、取消、会话重置或中止信号也会结束等待。停用自己的插件时应主动中止传入的信号。
- 默认取消词是「取消」「/cancel」「算了」。普通选项回复不等于授权，不要用它代替高风险动作的审批。见[等待器测试](../../tests/engine/wait-next-reply.test.ts)。
