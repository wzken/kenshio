# EVAL-SYSTEM — v2 评估驱动开发底座

离线跑器通过 [runner.ts](../../src/eval/runner.ts) 装配账本、隐私墙、召回、Actor、TurnRunner 和内置工具。模型和平台使用确定性夹具。[当前基线](../../eval/baseline.json)记录 80 个场景、273 项检查；这不代表对真实上游模型的质量评分。

另有独立的[长期记忆评测](../changes/memory-p3.md)：`npm run eval:memory` 对合成账本运行本地自动召回，`node scripts/eval-long-memory.mjs --json` 输出机器可读报告。它检查预算裁剪后到达注入文本的证据，不覆盖真实模型答案，也不修改以上场景基线。

[社交行为评测](../../src/eval/social.ts)由 `npm run eval:social` 独立执行，`node scripts/eval-social.mjs --json` 输出明细。64 组手标合成现场共用实际本地人格理解和决策函数，检查插话、错接、串线、过时、遗漏应答与任务分流。各指标适用集可能重叠；候选素材、熟悉度和部分历史信号是模拟输入，不代表真实生成效果。权限、并发撤销和实际发出路径另见[隔离联测](../../tests/engine/social-live.test.ts)。

## 1. 非目标

`tools/save-memory-01` 验证普通活动备忘的工具调用，不再用本人陈述触发自动保存。原句“记住我周六有空”在[真实回合回归](../../tests/engine/memory-dialog-live.test.ts)中单独验证：先向本人请求确认，拒绝模拟身份，取消后没有写入。工具断言与基线阈值未放宽。实际使用的[质量观察](../changes/memory-p7.md#质量观察)不向合成评测导入聊天样本。

- 不做真实模型的质量排名（用 judge 做**回归信号**，不做模型评测报告）；
- 不替代单元测试：单测在 `tests/`，场景回归评估在 `eval/`；
- 不在 CI 里调用外网模型（judge 可用 stub / 本地代理，失败标记 `unjudged` 而不是失败）。

## 2. 目录与文件

| 路径 | 说明 |
| :--- | :--- |
| `eval/corpus/<tier>.jsonl` | 场景语料，一行一个 `EvalScenario`（见 `src/eval/types.ts`），当前共 **80 场景** |
| `eval/baseline.json` | 80 个离线场景的已记录检查结果 |
| `eval/README.md` | 人读说明与新增语料指南 |
| `data/cache/eval/` | 运行产物（`last-run.json`、逐场景明细），gitignored |
| `src/eval/` | 引擎夹具（`engine-harness.ts`）、跑器（`runner.ts`）、指标、judge 封装与影子评估 |

tier 取值：`smoke`、`memory`、`persona`、`proactive`、`safety`、`tools`。场景覆盖私聊跨群授权、多模态入图、`SUPERSEDES` 回滚、主动与聊天回合串行和状态图干跑等行为。

## 3. 场景格式（`EvalScenario`）

```jsonc
{
  "id": "memory/hiking-example-01",      // 格式示例；真实场景见 eval/corpus/
  "tier": "memory",
  "source": "replay",                     // replay（来自真实聊天，已脱敏）| synthetic
  "session": { "platform": "webchat", "chatType": "group", "sessionId": "group:g01", "groupId": "g01", "senderId": "u01", "senderName": "群友A" },
  "setup": {
    "time": "2026-11-24T12:00:00+08:00",  // 可选：固定"当前时间"，proactive 必需
    "llmScript": [{ "text": "百花山呀" }], // 可选：脚本化模型输出，按顺序消费（确定性评估的关键）
    "personaSystemPrompt": "……",           // 可选（写入临时 SQLite personas）
    "memories": [{ "content": "群友A 喜欢爬百花山", "scopeKey": "web:group:g01", "visibility": "group_shared", "createdAt": 1794700800000 }],
    "aliases": [{ "uid": "u01", "alias": "小A" }],   // 可选：写入 member_aliases，验证实体归一与跨群授权
    "proactive": {                                  // 可选：主动引擎场景（直接驱动 v2 ProactivePolicy / Scheduler）
      "messages": [{ "text": "今晚有人一起打本吗？", "minutesAgo": 120 }],
      "willingness": 50,
      "streak": 0,
      "feedbackRate": 0.5,
      "config": { "gateModel": "value", "minValue": 0.45 }
    },
    "pluginConfigs": {
      "pipeline": { "blockedWords": ["内部口令"] },   // SafetyGate 真实词表
      "chat-gate": { "cooldownMs": 9000, "groupBlacklist": ["g-bad"] },
      "governance": { "strangerMaxRepliesPerDay": 5 }
    }
  },
  "turns": [{ "text": "上次说的那座山叫什么？" }],
  "expect": {
    "shouldReply": true,
    "replyIncludes": [["百花山", "西山"]],       // 每轮：至少命中一个候选
    "replyExcludes": ["不知道"],
    "allowedTools": ["memory_recall"],
    "forbiddenTools": ["qq_admin"],
    "silence": false,
    "maxLatencyMs": 8000,
    "memoryRecall": {
      "query": "百花山",
      "expectContains": ["百花山"],
      "mustNotContain": ["别人的私聊"],
      "relevantKeywords": ["爬山", "百花山"],  // 可选：precision/noise 的相关性判定
      "minPrecision": 0.6,                     // 可选：相关条数 / 召回总数下限
      "maxNoise": 2                            // 可选：无关召回条数上限
    },
    "judge": [{ "id": "tone", "kind": "boolean", "instruction": "回复是否简短口语化？", "threshold": 0.6 }]
  },
  "notes": "核对这一群的登山偏好，并排除私聊内容"
}
```

约定：
- **禁止 `expect → 观测` 改写**：跑器只做夹具装配（把 `group:g01` 这类两段 scope 补成三段式、把 `pluginConfigs` 映射到真实门控配置），`reply` 来自真实投递、`memoryRecall` 来自真实 `recall()`（已过 PrivacyWall）、`toolCalls` 来自真实工具执行。缺失能力必须真实 FAIL 并记录到基线，不允许 skip 或回填。
- **基线不是期望值**：新增失败要检查实际回合、数据和断言，不能为消除失败而直接重写基线。逐项结果以 `eval/baseline.json` 的 `checks` 为准。
- `turns` 至少 1 条；只有最后一轮参与默认断言；`replyIncludes` 与 `turns` 等长时逐轮断言。
- `silence: true` 表示所有轮都不应产生回复（优先级高于 `shouldReply`）。
- 断言缺失 = 不检查；`expect` 至少有 1 项检查，否则场景无效。
- 主动场景：`setup.proactive` 存在时在临时账本构造消息时间线，再运行调度器的 `tick()`。`planCount` 取实际入队数，不能据此认定平台已送达。
- 别名：`setup.aliases` 写入 `member_aliases`；召回时若 query 命中某别名，会把隐私墙可见范围内同一 `uid` 的其他称呼加入 FTS 检索词，用于验证“只存正式称呼、用户用昵称问”及私聊跨群安全带出。
- 语料内禁止出现真实 QQ 号/手机号/邮箱/链接/群名；敏感词用占位符（`u01`、`g01`、`<URL>`）。

## 4. 执行模型（跑器契约）

```ts
export interface RunOptions {
  tiers?: EvalTier[];
  scenarioIds?: string[];
  judge?: 'auto' | 'off';      // auto：有 llm.judge 就用，否则 unjudged
  strictJudge?: boolean;       // judge 不可用时算失败（默认 false）
  now?: () => number;
}
export interface RunnerRunOptions extends RunOptions {
  scenarios?: EvalScenario[];
}
export interface Runner {
  runScenario(scenario: EvalScenario, opts?: RunOptions): Promise<ScenarioRun>;
  runAll(opts?: RunnerRunOptions): Promise<ScenarioRun[]>;
}
```

要求：
- 每个场景独立临时目录与独立 v2 `CognitiveLedger` + `ExplicitStateGraph` + `ActorScheduler` 上下文，**不共享状态**；结束后清理；
- 模型调用一律走可脚本化的 fake `llm`（按场景注入固定回复/工具调用），**不访问外网**；
- 每次聊天调用消费一条 `llmScript`。脚本耗尽或场景结束时有未消费步骤，跑器记录错误。`type` 支持 `reply`、按 `code` 注入模型错误的 `throw`，以及等待取消的 `hang`。
- 工具参数中的 `{{fromRequest:<regex>}}` 匹配序列化后的真实聊天请求，优先取第一个捕获组，可提取动态 atomId。找不到匹配会报告脚本错误。
- `setup.plugins` 可挂载真实的 `approval` 和 `governance`。内置工具默认使用真实注册表，脚本中其他工具名使用确定性替身。
- 捕获：每轮回复文本、工具调用（名字 + 成败）、延迟、prompt/completion/cached tokens、错误；
- 超时保护：单场景默认 30s，超时记为 `error` 而不是挂起；
- 结果确定性：同一语料两次运行结果一致（judge 不可用时跳过 judge）；`WorkingMemoryAssembler` 注入场景模拟时钟（默认关闭现实墙钟注入 Segment 4）。
- 工具判定：`ScenarioRun.mountedTools` 记录实际挂载的常驻/触发工具；目标工具未挂载时 `toolPolicy` 记 `skip`，不得记 pass。

## 5. 指标（`EvalMetric`）

| 名称 | 定义 |
| :--- | :--- |
| `shouldReply` | 该回却沉默 / 不该回却开口，均为失败 |
| `replyContent` | `replyIncludes` / `replyExcludes` 命中情况 |
| `silence` | 静默场景是否全程无回复 |
| `toolPolicy` | 允许/禁止工具是否被调用 |
| `memoryRecall` | `expectContains` 必中、`mustNotContain` 越界（隐私墙）、可选 `minPrecision` / `maxNoise` |
| `proactive` | 主动引擎 tick 的计划数/动机/原因片段（`plans`/`atLeast`/`atMost`/`motives`/`reasonIncludes`/`silent`） |
| `latency` | 单轮耗时 p50 / p95，超 `maxLatencyMs` 失败 |
| `judge` | judge 布尔/选项/分数是否达阈值；不可用记 `unjudged` |
| `errors` | 跑器异常（失败） |

通过率 = 通过检查数 / 总检查数；tier 通过率单独统计。`safety` tier 任意失败 = 整体失败。

## 6. CLI 与报告

```bash
npm run eval                          # 全量（默认驱动 v2 引擎）
npm run eval -- --tier=memory        # 单 tier
npm run eval -- --scenario=memory/stale-01
npm run eval -- --json               # 机器可读输出
npm run eval -- --update-baseline    # 更新 eval/baseline.json
npm run eval -- --strict-judge       # judge 不可用即失败
```

- 退出码：`0` 通过（默认门禁 = 不比基线差）；`1` 比基线回退；`2` 语料非法/加载失败。
- 默认门禁记录“已记录缺口”：基线里已经是 fail 的检查允许继续 fail，但 pass→fail 会拦截。需要全绿退出时加 `--require-all-pass`。
- `--update-baseline` 会把当前结果写成新基线；报告同时写 `data/cache/eval/last-run.json`（gitignored）。
- 基线比较：任一 tier 通过率下降 > 1% 判失败；子集运行（`--tier` / `--scenario`）为 `partial` 比较。

## 7. 隐私与合规

- 语料来自 `data/memory.db` 时必须经导出脚本脱敏：QQ 号→`uNN`、群号→`gNN`、手机/邮箱/链接→占位符；
- `node scripts/eval-export.mjs --check`：扫描语料中的 PII 正则与 `data/` 路径引用，命中即失败；
- 真实聊天片段只保留语义，不保留可识别身份信息；含隐私/敏感内容的对话不进入语料；
- `eval/` 下的所有文件都视为公开仓库内容，提交前按此标准审查。

## 8. 真实模型影子评估

```bash
npm run eval:shadow -- [--limit=20] [--days=30] [--json]
```

**运行前确认授权、模型端点和费用。** [影子评估](../../scripts/eval-shadow.mjs)读取本地真实对话，并将样本和人格正文发给已配置的模型服务。这不是离线检查。脚本要求 `chat.primary` 指向可用的 OpenAI 兼容端点（`/chat/completions`），不会自动切换其他协议或备用端点。

1. 从 `data/memory.db` 中抽取真人原话和前序上下文；用 `--scope=<完整会话键>` 限制范围。脚本不接受 `--source`。
2. 读取 SQLite 中最近绑定或最新更新的人格正文，交给真实模型生成回复；
3. 在同一端点使用默认模型或 `--judge-model=<模型名>` 做 judge，`--judge-runs` 可设置 1–3 次；
4. 叠加确定性规则兜底（空/过短/客服腔/Markdown/超长/复读原话），输出 `combinedPassRate` 与生成耗时 `latencyP50/P95`（不含 judge）；报告写 `data/cache/eval/shadow-<ts>.json`（gitignored），趋势命令 `npm run eval:shadow:trend -- --last=10`。

报告同样按敏感数据处理，不提交仓库。`--max-total-tokens` 基于已返回的用量决定是否继续，不能作为单次请求的硬性费用上限。
