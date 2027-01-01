# 消息收发与交互产物

普通回复使用 `ReplyContent`，需要在当前回合之外发消息时使用 `ctx.platform.deliver`。OneBot v11、Telegram 和 WebChat 能力不同，附件、语音和引用不一定都能送达。重要信息也应写在 `text` 中。

## 1. 富媒体回复结构（`ReplyContent`）

工具返回值或 `event.reply(...)` 既可以是纯字符串，也可以是富媒体对象。以下示例传入的是**已经核验归属和可访问性**的文件路径或媒体引用，不要把用户或模型给出的任意路径直接用于发送。

```ts
import type { ReplyContent } from '#kenshio/sdk';

export function reportReply(chart: string, voice: string, file: string): ReplyContent {
  return {
    text: '报告已生成，请查收。',
    images: [chart],
    records: [voice],
    files: [{ name: 'report.pdf', file }],
    quote: true,
  };
}
```

需要把多条内容合并为一条可展开的聊天记录时，设置 `forward: true` 并传入 `forwardNodes`：

```ts
import type { ForwardNode, ReplyContent } from '#kenshio/sdk';

const nodes: ForwardNode[] = [
  { uin: '10001', name: 'Alice', text: '第一条原始消息' },
  { name: 'Kenshio', text: '第二条汇总消息' },
];

const reply: ReplyContent = {
  text: '以下是本轮讨论的合并转发记录。',
  forward: true,
  forwardNodes: nodes,
};
```

适配器声明 `capabilities.forward: true` 时可以发送原生合并转发。缺少该能力时，平台枢纽会把各节点的发送者和正文追加到普通文本消息。

## 2. 零副作用交互卡片（`createActionCardBlock`）

想在聊天里给用户提供「一键继续」或「跳转到控制台某页」按钮时，使用 `createActionCardBlock` 生成标准 `action-card` 区块，用户点击前零副作用：

```ts
import { createActionCardBlock } from '#kenshio/sdk';

const card = createActionCardBlock({
  title: '发现 3 条异常日志',
  description: '可直接前往日志页排查，或让我继续总结根因。',
  actions: [
    { label: '查看实时日志', kind: 'navigate', route: 'observability/logs' },
    { label: '总结异常原因', kind: 'prompt', prompt: '请根据最近错误日志总结主要原因' },
  ],
});

export const reply = `排查已完成。\n\n${card}`;
```

## 3. 右侧工作台交稿产物（`createDeliverable`）

生成报告、表格或代码文件后，通过 `createDeliverable` 声明 WebChat 可预览的交稿产物。给 IM 渠道发送本地报告时，同时在 `files` 中声明附件。以下示例假设报告已写入相应工作区：

```ts
import { createDeliverable, type ReplyContent } from '#kenshio/sdk';

export function weeklyReport(verifiedWeeklyFile: string): ReplyContent {
  const deliverable = createDeliverable({
    kind: 'markdown',
    path: 'reports/weekly.md',
    title: '本周运行周报',
  });
  return {
    text: '周报已写好，可在右侧抽屉查看。',
    deliverables: [deliverable],
    files: [{ name: 'weekly.md', file: verifiedWeeklyFile }],
  };
}
```

`createDeliverable` 校验类型与相对路径，不检查磁盘文件归属。工具必须确认 `verifiedWeeklyFile` 就是本会话工作区的 `reports/weekly.md`，并拒绝符号链接、目录越界和超限文件。可以参考[工作区的交付实现](../../plugins/ext-workspace.ts)。WebChat 下载时还会核对消息记录；[交付清单](../changes/workspace-access.md)不是不可变的文件归档。

## 4. 主动推送消息（`ctx.platform`）

定时任务和异步回调可以通过 `ctx.platform.deliver` 主动发送消息。`scopeKey` 使用 `<network>:<chatType>:<targetId>` 格式。回复原会话时从可信入站事件取值，保留适配器和话题，不要把所有 QQ 账号都硬编码到默认 `onebot`。定时任务执行前要重新检查创建者当前是否有权向该目标发送。

```ts
import { scopeKeyOf, type Context, type UnifiedMessageEvent } from '#kenshio/sdk';

export async function sendBriefing(ctx: Context, event: UnifiedMessageEvent, signal: AbortSignal): Promise<void> {
  const platform = ctx.get('platform');
  if (!platform) throw new Error('平台服务未就绪');

  const receipt = await platform.deliver({
    scopeKey: scopeKeyOf(event),
    adapterId: event.platform,
    threadId: event.threadId,
    content: { text: '早安！今日简报已就绪。' },
    signal,
  });
  if (receipt.deliveryUnknown) throw new Error('送达状态未知，请先核对，不要自动重发。');
  if (!receipt.ok) throw new Error('简报投递失败');
}
```
