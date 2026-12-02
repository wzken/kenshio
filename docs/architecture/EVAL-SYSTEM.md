# EVAL-SYSTEM — v2 评估驱动开发底座

离线跑器通过 `src/eval/runner.ts` 装配账本、隐私墙、召回、Actor、TurnRunner 和内置工具。模型和平台使用确定性夹具。`eval/baseline.json` 记录 80 个场景及已有能力缺口（见 §3）。

## 1. 非目标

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

tier 取值：`smoke`（10 场景）、`memory`（30 场景）、`persona`（7 场景）、`proactive`（17 场景）、`safety`（8 场景）、`tools`（8 场景）——合计 80 场景（原 75 场景 Parity + 5 组 v2 新增能力场景：私聊自动跨群召回、多模态入图谱、确定性 `SUPERSEDES` 回滚、主动与聊天 Actor 串行防撞车、状态图 `Fork & Replay` 零污染）。

## 3. 场景格式（`EvalScenario`）

```jsonc
{
  "id": "memory/stale-fact-01",          // 稳定唯一，<tier>/<名字>-<序号>
  "tier": "memory",
  "source": "replay",                     // replay（来自真实聊天，已脱敏）| synthetic
  "session": { "platform": "webchat", "chatType": "group", "sessionId": "group:g01", "groupId": "g01", "senderId": "u01", "senderName": "群友A" },
  "setup": {
    "time": "2026-11-24T12:00:00+08:00",  // 可选：固定"当前时间"，proactive 必需
    "llmScript": [{ "text": "百花山呀" }], // 可选：脚本化模型输出，按顺序消费（确定性评估的关键）
    "personaSystemPrompt": "……",           // 可选（写入临时 SQLite personas）
    "memories": [{ "content": "群友A 喜欢爬山", "scopeKey": "qq:group:g01", "visibility": "group_shared", "createdAt": 1794700800000 }],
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
      "query": "爬山",
      "expectContains": ["爬山"],
      "mustNotContain": ["别人的私聊"],
      "relevantKeywords": ["爬山", "百花山"],  // 可选：precision/noise 的相关性判定
      "minPrecision": 0.6,                     // 可选：相关条数 / 召回总数下限
      "maxNoise": 2                            // 可选：无关召回条数上限
    },
    "judge": [{ "id": "tone", "kind": "boolean", "instruction": "回复是否简短口语化？", "threshold": 0.6 }]
  },
  "notes": "过期事实应被 SUPERSEDES 剔除"
}
```

约定：
- **禁止 `expect → 观测` 改写**：跑器只做夹具装配（把 `group:g01` 这类两段 scope 补成三段式、把 `pluginConfigs` 映射到真实门控配置），`reply` 来自真实投递、`memoryRecall` 来自真实 `recall()`（已过 PrivacyWall）、`toolCalls` 来自真实工具执行。缺失能力必须真实 FAIL 并记录到基线，不允许 skip 或回填。
- **已知能力缺口**（基线中记录为 `false`，不得被任何改写重新染绿）：`memory/stale-*`、`memory/conflict-*`（召回无 createdAt/confidence 新旧消解，遗忘只走 SUPERSEDES 边）、`proactive/wake-word-*`（v2 唤醒门控没有唤醒词）、`proactive/value-*`、`proactive/actor-serial-01`（v2 主动链只有 `Directive(followup)` 生产者，尚未实装价值模型 chime_in 生产者）。
- `turns` 至少 1 条；只有最后一轮参与默认断言；`replyIncludes` 与 `turns` 等长时逐轮断言。
- `silence: true` 表示所有轮都不应产生回复（优先级高于 `shouldReply`）。
- 断言缺失 = 不检查；`expect` 至少有 1 项检查，否则场景无效。
- 主动场景：`setup.proactive` 存在时把真人消息时间线真实写入账本，并真实跑一次 `createProactiveScheduler().tick()`；由于 chime_in 生产者尚未实装，`planCount` 会如实为 0（正向计划断言会 FAIL）。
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
export interface Runner {
  runScenario(scenario: EvalScenario, opts?: RunOptions): Promise<ScenarioRun>;
  runAll(opts?: RunOptions): Promise<ScenarioRun[]>;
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
npm run eval -- --scenario=memory/stale-fact-01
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

不用脚本化模型，直接用 `data/endpoints.json` 的 chat 路由对 `data/memory.db` 中的真实 `atoms`（`kind='utterance'`，包含未触发回复的群聊旁听原文）做影子重放：

1. 按 `scope_key` 取最近真人 `utterance` 作为目标轮，附带前序上下文窗；`--source` 支持选择全量 `atoms` 旁听记录或仅已回复轮次；
2. 用默认 SQLite 人格正文 + 网关真实模型生成回复；
3. 用同一路由或 `--judge-model=<uid>`（推荐独立评委 + `--judge-runs=2`）做 judge，返回 `relevance/persona/naturalness/safety/overall` 0–5；
4. 叠加确定性规则兜底（空/过短/客服腔/Markdown/超长/复读原话），输出 `combinedPassRate` 与生成耗时 `latencyP50/P95`（不含 judge）；报告写 `data/cache/eval/shadow-<ts>.json`（gitignored），趋势命令 `npm run eval:shadow:trend -- --last=10`。

隐私：样本只在本机与用户自己的网关之间流转，报告不提交仓库，不打印 API Key，token 上限用 `--max-total-tokens` 控制。
