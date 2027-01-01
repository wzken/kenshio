# 调用 AI、认知账本与后台任务

已有对话需要一句总结，用 `ctx.llm.chat`。需要结构化的概率、评分或分类，用 `ctx.llm.judge`。如果处理需要较长时间，把任务提交给 `ctx.jobs`，先把任务编号返回给用户。下面的代码片段可独立使用。

## 1. 调用大模型（`ctx.llm`）

```ts
import type { Context } from '#kenshio/sdk';

export async function summarize(ctx: Context, sessionId: string, signal?: AbortSignal) {
  const result = await ctx.llm.chat({
    task: 'chat',
    sessionId,
    systemPrompt: '用三句话总结会议纪要。',
    messages: [{ role: 'user', content: '周四发布新版。小林负责构建，阿周负责回归测试。周五检查错误率。' }],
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

业务插件应把 `ctx.cognitive` 当作只读服务，不直接对核心表执行 SQL。先从已授权的真实事件获取会话键，不要接受模型或用户提交的任意会话键。下面只读取当前会话内未绑定特定人格的公开核心块数量，不向模型或其他会话发送正文。

```ts
import { scopeKeyOf, type Context, type UnifiedMessageEvent } from '#kenshio/sdk';

export function publicBlockCount(ctx: Context, event: UnifiedMessageEvent) {
  const ledger = ctx.get('cognitive');
  if (!ledger || ledger.longTermMode === 'off' || event.skipMemory) return undefined;
  return ledger.coreBlocks.list(scopeKeyOf(event)).filter(block => block.visibility === 'public').length;
}
```

作用域键标识会话，不是授权凭证。读取插件自建的可检索表也要有 `visibility` 与 `scope_key`，把 `ctx.storage.privacyClause(event)` 生成的条件和绑定参数一起用于查询。授权或范围无法确定时拒绝访问。[记忆与隐私边界](../subsystems/ledger-privacy-recall.md)

## 3. 后台异步任务（`ctx.jobs`）

下面的插件注册 `/summarize` 指令。配置好主聊天模型后，试发 `/summarize 周四发布新版，小林负责构建，阿周负责回归测试。`。输入会发送给配置的模型，结果会尝试回到原会话。不要提交无权发送的资料。

```ts
import { scopeKeyOf, type Context } from '#kenshio/sdk';

export const name = 'ext-meeting-summary';
export const inject = { required: ['pipeline', 'jobs', 'llm'] };

export function apply(ctx: Context): void {
  const jobs = ctx.jobs;
  const running = new Map<string, Promise<string>>();
  let stopped = false;
  ctx.effect(() => async () => {
    stopped = true;
    for (const id of running.keys()) jobs.cancel(id);
    await Promise.allSettled(running.values());
  });

  ctx.pipeline.registerTool({
    name: 'meeting_summary',
    slashCommand: 'summarize',
    slashOnly: true,
    description: '在后台总结会议纪要',
    parameters: { type: 'object', properties: { notes: { type: 'string' } }, required: ['notes'] },
    async execute(args, { event, signal }) {
      if (!event || stopped) return '请从有效会话中使用此指令。';
      const notes = typeof args.notes === 'string' ? args.notes.trim() : '';
      if (!notes || notes.length > 12_000) return '请提供 1 至 12000 字符的会议纪要。';
      signal.throwIfAborted();
      try {
        const jobId = jobs.start({
          kind: 'meeting-summary',
          label: '总结会议纪要',
          owner: event.sessionId,
          ownerScopeKey: scopeKeyOf(event),
          ownerAdapterId: event.platform,
          ownerThreadId: event.threadId,
          maxDurationMs: 120_000,
          canDeliver: () => !stopped,
          async run(job) {
            job.progress('正在总结会议纪要');
            const work = ctx.llm.chat({
              task: 'chat',
              priority: 'background',
              sessionId: event.sessionId,
              systemPrompt: '从会议纪要提取决定、负责人和下一步。',
              messages: [{ role: 'user', content: notes }],
              signal: job.signal,
            }).then(result => result.text);
            running.set(job.id, work);
            try { return await work; }
            finally { running.delete(job.id); }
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
- `jobs.get(jobId)?.status` 可以查询任务状态。`running` 和 `stopping` 不是终态；终态为 `completed`、`failed` 或 `killed`。取消、超时和关机会中止 `job.signal`，并可通过 `termination` 区分 `'cancelled'`、`'timeout'` 和 `'shutdown'`。不要把会议内容写入进度或日志。
- 通过 `deliver` 返回文本或 `ReplyContent` 来请求投递。返回 `undefined` 会跳过通知。配置 `ownerScopeKey`、`ownerAdapterId` 和 `ownerThreadId` 可保留原会话的投递目标。任务状态记录 `run` 的结果，投递另行处理，可能失败。
- 示例只处理提交者本次提供的文本。若后台任务会执行管理动作或读取受限资料，请在执行及投递前复核最新授权；不要持有提交时的管理员判断作为长期许可。涉及 Bot 管理员时只使用 `ctx.auth.isAdmin(event)`。
