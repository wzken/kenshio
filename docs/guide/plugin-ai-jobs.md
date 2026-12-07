# 调用 AI、认知账本与后台任务

插件可以直接复用内核的 `ctx.llm`、`ctx.cognitive`（只读）与 `ctx.jobs`，无需自己维护 HTTP 客户端、重试队列或模型配置。

## 1. 调用大模型（`ctx.llm`）

```ts
import type { Context } from '#kenshio/sdk';

export async function summarize(ctx: Context, sessionId: string, signal?: AbortSignal) {
  const result = await ctx.llm.chat({
    task: 'chat',
    sessionId,
    systemPrompt: '用三句话总结会议纪要。',
    messages: [{ role: 'user', content: '周四发布 2.1.13。小林负责构建，阿周负责回归测试。周五检查错误率。' }],
    signal,
  });
  return result.text;
}

export async function classifyInvitation(ctx: Context, signal?: AbortSignal) {
  const { isEvent, urgency, category } = await ctx.llm.judge({
    state: { message: '这周末大家有空去爬山吗？' },
    questions: {
      isEvent: { kind: 'boolean', instruction: '这是否在发起线下活动邀约？' },
      urgency: { kind: 'score', instruction: '评价回复的紧急程度。', criteria: ['有空再回', '今天回复', '需要立即回复'] },
      category: { kind: 'choice', instruction: '选择消息的主要用途。', criteria: { invitation: '邀约', other: '其他' } },
    },
    signal,
  });
  return {
    isEvent: isEvent?.kind === 'boolean' ? isEvent.probability >= 0.8 : undefined,
    urgency: urgency?.kind === 'score' ? urgency.score : undefined,
    category: category?.kind === 'choice' ? category.choice : undefined,
  };
}
```

使用这些回调的插件应在 `inject.required` 中声明 `llm`。运行对话回调时可把 `event.sessionId` 和工具调用的 `signal` 传入。布尔题返回 `0` 到 `1` 的概率，示例以 `0.8` 为判定阈值。评分按 `criteria` 由低到高排列，从 `1` 到条目数。选择题返回 `criteria` 的键。判定异常会拒绝 Promise，调用方可捕获后提示用户。

`llm.embed(req)` 调用当前向量引擎生成文本或视觉向量。`llm.transcribe(req)` 调用已绑定的 `asr` 模型转写音频字节。

## 2. 只读访问认知账本（`ctx.cognitive`）

Kenshio 严格执行读写隔离（`ISOL-01`）：业务插件可以经 `ctx.cognitive` 查询记忆概况、核心块或检索，但**绝不允许直接对核心表执行原生 SQL 写入**，且所有读取都受 `PrivacyWall` 保护。

```ts
const cognitive = ctx.get('cognitive');
if (cognitive) {
  const blocks = cognitive.coreBlocks.list('qq:group:123456');
  // 只读使用 blocks
}
```

## 3. 后台异步任务（`ctx.jobs`）

下面的插件注册 `/summarize` 指令，把较长的会议纪要交给后台模型。安装插件后可发送 `/summarize 周四发布 2.1.13。小林负责构建，阿周负责回归测试。周五检查错误率。`。

```ts
import { scopeKeyOf, type Context } from '#kenshio/sdk';

export const name = 'ext-meeting-summary';
export const inject = { required: ['pipeline', 'jobs', 'llm'] };

export function apply(ctx: Context): void {
  ctx.pipeline.registerTool({
    name: 'meeting_summary',
    slashCommand: 'summarize',
    slashOnly: true,
    description: '在后台总结会议纪要',
    parameters: { type: 'object', properties: { notes: { type: 'string' } }, required: ['notes'] },
    async execute(args, { event, signal }) {
      if (!event) return '请从会话中使用此指令。';
      const notes = typeof args.notes === 'string' ? args.notes.trim() : '';
      if (!notes || notes.length > 12_000) return '请提供 1 至 12000 字符的会议纪要。';
      signal.throwIfAborted();
      try {
        const jobId = ctx.jobs.start({
          kind: 'meeting-summary',
          label: '总结会议纪要',
          owner: event.sessionId,
          ownerScopeKey: scopeKeyOf(event),
          ownerAdapterId: event.platform,
          ownerThreadId: event.threadId,
          maxDurationMs: 120_000,
          async run(job) {
            job.progress('正在总结会议纪要');
            const result = await ctx.llm.chat({
              task: 'chat',
              priority: 'background',
              sessionId: event.sessionId,
              systemPrompt: '从会议纪要提取决定、负责人和下一步。',
              messages: [{ role: 'user', content: notes }],
              signal: job.signal,
            });
            return result.text;
          },
          deliver({ status, value, termination }) {
            if (status === 'completed' && typeof value === 'string') return value || '总结结果为空。';
            if (status === 'failed') return '会议纪要总结失败，请稍后重试。';
            if (termination === 'timeout') return '会议纪要总结超时。';
            if (termination === 'cancelled') return '会议纪要总结已取消。';
            return undefined;
          },
        });
        return `已提交后台任务（${jobId}）。结果会尝试发回本会话。`;
      } catch {
        return '暂时无法提交后台任务，请稍后重试。';
      }
    },
  });
}
```

- `jobs.start(spec)` 返回任务 ID。配额耗尽、服务关闭或参数无效时会同步抛错。`run(job)` 会立即开始执行，耗时工作应尽早进入异步等待。提交前检查工具的 `signal`，提交后的后台工作使用 `job.signal`。
- `jobs.get(jobId)?.status` 可以查询任务状态。运行时为 `running`，终态为 `completed`、`failed` 或 `killed`。取消、超时和关机会中止 `job.signal`，并可通过 `termination` 区分 `'cancelled'`、`'timeout'` 和 `'shutdown'`。WebUI 和 `/jobs` 可查看 `job.progress()` 更新的进度。
- 通过 `deliver` 返回文本或 `ReplyContent` 来请求投递。返回 `undefined` 会跳过通知。配置 `ownerScopeKey`、`ownerAdapterId` 和 `ownerThreadId` 可保留原会话的投递目标。任务状态记录 `run` 的结果，投递另行处理，可能失败。
