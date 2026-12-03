# 调用 AI、认知账本与后台任务

插件可以直接复用内核的 `ctx.llm`、`ctx.cognitive`（只读）与 `ctx.jobs`，无需自己维护 HTTP 客户端、重试队列或模型配置。

## 1. 调用大模型（`ctx.llm`）

```ts
const llm = ctx.get('llm');
if (!llm) return '大模型路由器暂未就绪。';

// 1) 标准对话生成（可指定 task 角色或插件配置的 model 槽位）
const res = await llm.chat({
  task: 'chat',
  messages: [
    { role: 'system', content: '你是一名简洁的技术总结助手。' },
    { role: 'user', content: '用三句话总结以下会议纪要……' },
  ],
});

// 2) 结构化判断（低价快速布尔 / 评分 / 多选决策）
const judged = await llm.judge({
  state: { message: '这周末大家有空去爬山吗？' },
  questions: {
    isEvent: { kind: 'boolean', instruction: '这是否在发起线下活动邀约？' },
    urgency: { kind: 'score', instruction: '紧急程度（0-1）' },
  },
});
```

除 `chat` 与 `judge` 外，`ctx.llm` 还提供：
- `llm.embed(req)`：调用当前向量引擎生成文本/视觉向量；
- `llm.transcribe(req)`：调用已绑定的 `asr` 语音识别模型转写音频字节。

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

如果某个工具需要耗时 10 秒以上（例如批量拉取网页、长时间分析），不要阻塞当前回合，交给 `ctx.jobs` 在后台执行并在完成时自动回发结果：

```ts
const jobs = ctx.get('jobs');
if (jobs && event) {
  const handle = jobs.submit({
    name: 'batch-analyze',
    sessionId: event.sessionId,
    run: async ({ signal }) => {
      signal.throwIfAborted();
      return '分析完成：共处理 12 份文档。';
    },
    deliver: (outcome) =>
      outcome.status === 'succeeded' ? String(outcome.value) : `任务失败：${outcome.error ?? '未知错误'}`,
  });
  return `已提交后台任务（${handle.id}），完成后会自动通知你。`;
}
```
