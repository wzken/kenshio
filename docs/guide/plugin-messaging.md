# 消息收发与交互产物

Kenshio 用统一的 `ReplyContent` 描述多模态消息，适配器（OneBot v11 / WebChat）会自动按平台能力渲染或优雅降级。

## 1. 富媒体回复结构（`ReplyContent`）

工具返回值或 `event.reply(...)` 既可以是纯字符串，也可以是富媒体对象：

```ts
import type { ReplyContent } from '#kenshio/sdk';

const reply: ReplyContent = {
  text: '报告已生成，请查收。',
  images: ['/path/to/chart.png'],           // 图片（OneBot 发图片段，WebChat 气泡展示）
  records: ['/path/to/voice.mp3'],          // 语音（OneBot 发 record 段，WebChat 渲染音频播放器）
  files: [{ name: 'report.pdf', file: '/path/to/report.pdf' }],
  quote: true,                              // 引用原消息
};
```

需要把多条内容合并为一条可展开的聊天记录时，设置 `forward: true` 并传入 `forwardNodes`：

```ts
import type { ForwardNode, ReplyContent } from '#kenshio/sdk';

const nodes: ForwardNode[] = [
  { uin: '10001', name: 'Alice', text: '第一条原始消息' },
  { name: 'Kenshio', text: '第二条汇总消息', images: ['/path/to/chart.png'] },
];

const reply: ReplyContent = {
  text: '以下是本轮讨论的合并转发记录。',
  forward: true,
  forwardNodes: nodes,
};
```

适配器声明 `capabilities.forward: true` 时会发送原生合并转发；不支持该能力的平台会自动把各节点的发送者与正文展开为普通消息。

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

return `排查已完成。\n\n${card}`;
```

## 3. 右侧工作台交稿产物（`createDeliverable`）

生成报告、表格或代码文件时，通过 `createDeliverable` 声明交稿产物；WebChat 会在右侧单栏产物抽屉直接预览，IM 渠道自动降级为文件附件：

```ts
import { createDeliverable, type ReplyContent } from '#kenshio/sdk';

const deliverable = createDeliverable({
  kind: 'markdown',
  path: 'reports/weekly.md',
  title: '本周运行周报',
});

const result: ReplyContent = {
  text: '周报已写好，可在右侧抽屉查看。',
  deliverables: [deliverable],
};
```

> `createDeliverable` 会自动校验 `kind` 并拒绝绝对路径、协议路径及包含 `..` 的危险路径。

## 4. 主动推送消息（`ctx.platform`）

在定时任务或异步回调中需要主动向指定会话发消息时，通过 `ctx.platform` 投递，无需耦合具体平台 SDK：

```ts
const platform = ctx.get('platform');
if (platform) {
  await platform.deliver({
    endpoint: 'onebot:group:123456789',
    content: { text: '早安！今日简报已就绪。' },
  });
}
```
