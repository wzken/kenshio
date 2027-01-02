# P18：近期窗口不单独保留失去来源的答复

## 变更与可观察行为

[四段式工作记忆](../subsystems/working-memory.md)的 Segment 2 在计算条数和字符预算时，同时考虑答复和它所依赖的原话。Segment 1、常驻工具、其他段以及平台已送达的聊天记录不变。

| 情况 | 改动前 | 改动后 |
| --- | --- | --- |
| 群聊三轮，`groupReview`，`activeLimit=3` | `A2、Q3、A3` | `Q3、A3`；上限为 4 时仍是 `Q2、A2、Q3、A3` |
| 合并发言或插话的部分来源不可见 | 仅主消息通过聚焦筛选就可能显示综合答复 | 省略答复，不回查缺失来源；其他可见原话、旁听和未获答复的消息仍按各自预算参与 |
| 只剩一组问答，放不下完整一组 | 可能单独显示或截断回答 | 优先保留原话；单条原话仍超上限才按剩余字符截断，标题和换行计入预算 |

## 实现依据、接口与状态

- [回合编排](../../src/engine/turn-runner.ts)收集已入账来源，[投递快照](../../src/engine/effects.ts)写入主 `impulseId` 和可选的 `sourceImpulseIds`。下次[编译上下文](../../src/engine/turn-memory.ts)经[组装器](../../src/ledger/working-memory.ts)调用[近期窗口](../../src/ledger/recent-history.ts)的 `buildWindow`。
- 保留[隐私墙](../subsystems/ledger-privacy-recall.md)、作用域与人格分区、原生线程预筛、本人边界、撤回/编辑/处理状态、遗忘、主题许可和聚焦筛选。`replyCharge` 只在已经通过这些条件、排在回复前的真人入站候选中核对主消息及全部列明的来源，线程与可见性必须相符。平台消息号、邻近行、相同显示名都不能替代来源。不新增查询、不扩展候选上限。
- `budgetWindow` 把答复的字符数和行数计入最早的必要输入。按时间从旧到新淘汰时，任何来源退出都会使对应答复一并退出，不把中间的其他发言绑成一组。只在超限时批量淘汰约 30%，序号下限按会话和人格缓存，聚焦和本人边界不推进共享下限。按原序渲染并统计实际保留的行，相同候选和预算下重复读取结果一致。
- 没有来源列表的旧答复按主消息判断；两种关联字段都缺失的旧行按原规则仅在非聚焦窗口独立处理。有标记却找不到真人父行（包括合成触发）、列表为空或格式错误时，不降级为无关联旧行。无法核实就少显示，不补全、不重试。无新接口、事件、表、迁移、写入或持久缓存；[投递及其幂等](../subsystems/effect-delivery.md)不变。

## 验证证据与审查结论

基线 `a0b545f` 上先用[独立回归](../../tests/ledger/recent-history.test.ts)复现三行窗口多出 `[4] 助手: A2`，修改后同一断言通过。隔离内存账本和临时目录、模拟适配器与模型，6 文件 56 项通过，既有快照未改；定向 ESLint 通过。

```sh
export TMPDIR="$PWD/../kenshio-resources/qa/p17-27/history"
CI=true node_modules/.bin/vitest run tests/ledger/recent-history.test.ts tests/ledger/working-memory.test.ts tests/engine/social-routing.test.ts tests/engine/source-lifetime.test.ts tests/eval/segment1-golden.test.ts tests/eval/final-prompt-golden.test.ts --maxWorkers=1 --no-cache
node_modules/.bin/eslint src/ledger/recent-history.ts tests/ledger/recent-history.test.ts
```

已核对来源写入、筛选、裁剪和最终消息路径，覆盖多人合并、插话撤回、跨线程流量、观察上限、手动排除、私聊遗忘、Unicode 主题许可、字符临界值、重复读取和前缀稳定性。按本次定向验证范围未执行全仓检查、单独类型检查、真实服务或生产数据验证。子系统卡片链接由集成阶段统一维护。
