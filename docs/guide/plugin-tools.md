# 指令、工具与多轮等待器

在 Kenshio 中，斜杠指令与 LLM 函数工具统一由 `ctx.pipeline.registerTool` 管理，并自动接入控制台「插件与能力 → 指令与工具」治理台。

## 1. 注册工具与 0-Token 斜杠指令

```ts
import { Context } from '#kenshio/sdk';

export const name = 'ext-weather';
export const inject = { required: ['pipeline'] };

export function apply(ctx: Context): void {
  ctx.pipeline.registerTool({
    name: 'query_weather',
    slashCommand: 'weather',      // 用户发 /weather 北京 时 0-Token 直通
    triggers: ['天气', '气温'],    // 命中唤醒词才把 Schema 注入给模型，省 KV-Cache
    resident: false,              // 除非极高频，否则保持 false
    scope: 'all',                 // 'all' | 'group' | 'private'
    adminOnly: false,
    timeoutMs: 15_000,
    description: '查询指定城市的实时天气',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string', description: '城市名称' },
      },
      required: ['city'],
    },
    async execute(args) {
      const city = String(args.city ?? '').trim();
      if (!city) return '请告诉我你想查询哪座城市。';
      return `${city}当前晴，22°C。`;
    },
  });
}
```

> **缓存建议**：常驻工具（`resident: true`）会固定写入系统稳态前缀；非核心工具务必保持 `resident: false` 并配置 `triggers` 唤醒词，或直接用 `slashCommand` 0-Token 执行。

## 2. 回合守卫（`registerGuard`）与回合规则（`registerTurnRule`）

- **`registerGuard`**：在 `SafetyGate` 之后按注册顺序执行，返回 `false` 即可拦截本轮（绝不可绕过 `SafetyGate`）。
- **`registerTurnRule`**：显式覆盖本轮使用的模型、人格或工具白名单，首个写入字段锁定，无优先级竞争。

```ts
ctx.pipeline.registerGuard('my-rate-guard', (event) => {
  if (event.text.length > 5000) return false;
});
```

## 3. 多轮交互等待器（`waitNextReply`）

做选序号、二次确认或分步问答时，不需要自己维护 `Map` 和超时清理，直接使用 `ctx.pipeline.waitNextReply`：

```ts
ctx.pipeline.registerTool({
  name: 'pick_song',
  slashCommand: '点歌',
  scope: 'all',
  description: '搜索歌曲并等待用户回复序号确认',
  parameters: {
    type: 'object',
    properties: { keyword: { type: 'string', description: '歌名关键词' } },
    required: ['keyword'],
  },
  async execute(args, { event, signal }) {
    if (!event) return '缺少会话上下文。';
    await event.reply('找到 3 首歌，请在 60 秒内直接回复 1 / 2 / 3（发「取消」退出）：\n1. 夜曲\n2. 晴天\n3. 稻香');

    const reply = await ctx.pipeline.waitNextReply({
      sessionId: event.sessionId,
      senderId: event.senderId,
      timeoutMs: 60_000,
      signal,
      cancelWords: ['取消', '/cancel', '算了'],
    });

    if (!reply) return '已取消或等待超时。';
    return `已为你选择第 ${reply.text.trim()} 首！`;
  },
});
```

### 安全与清理保障
- 等待器只在 `SafetyGate` 检查通过后拦截匹配用户的下一条消息，命中后不会触发主 LLM 回复。
- 同一 `(sessionId, senderId)` 重复等待时，旧等待器自动以 `null` 结束；超时、命中取消词、会话重置（`/new`）或插件卸载时都会自动清理定时器。
