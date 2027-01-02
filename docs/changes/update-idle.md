# 更新窗口：运行时排空与心跳

## 触发条件与可观察行为

以前运行中的内核没有向宿主证明是否空闲的接口。现在由[内核](../../src/kernel.ts)在 Profile 装配后为具有明确构建提交的受管归档安装[心跳](../../src/runtime/update-idle.ts)。普通源码、构建身份不明或未安装此观察器时，不读排空文件，也不发布心跳。工作句柄可在安装前取得，按应用根作用域及其 Actor 实例隔离；已经开始的工作也会计入。

| 情况 | 运行时行为 |
| --- | --- |
| 没有有效排空请求 | 沿用原有准入、超时和取消规则。`idle: true` 只是此刻空闲，不代表可以切换。 |
| 当前版本有有效排空请求 | 拒绝新入站、Actor 提交与追问、后台任务和新审批；暂停主动调度、定时认领与事件触发，拒绝控制台变更或试跑定时任务。暂停自动备份，新备份及恢复等维护写操作返回 409。 |
| 旧工作仍在执行 | 已接受的入站可交接给 Actor；已有队列、在途回推、审批裁决与备份继续结算。已认领但尚未启动的后续定时分组释放认领，不推进执行时间。不会为赶窗口而取消或缩短超时。 |
| 请求撤销或到期 | 恢复准入。定时任务和自动备份沿用自身下次扫描的补跑规则；排空期间拒绝的入站及未认领的外部事件不排队、不自动重放。 |

## 接口、状态与失败处理

- 唯一输入为宿主只读控制目录中的 `update-control/drain.json`，只接受 `{"revision":"旧版完整提交 SHA","until":毫秒时间戳}` 两个字段。提交须为与当前构建一致的 40 位小写十六进制值；到期时间必须是安全整数，且至多在未来 15 分钟。每 500 ms 检查，准入时同时比较本机时间。没有命令、目标路径或重启指令。拒绝符号链接、非普通文件、多硬链接、超过 512 字节或结构异常的输入；读错不创建或续期租约，原有效租约最多保留至原截止时间，读错期间不证明空闲。
- 输出为 `data/updates/runtime.json`。首次、每 3 秒、已跟踪工作由空闲变忙或结算、排空状态变化时，以同目录独占临时文件（0600）加原子替换发布。仅含 `revision`、`version`、`at`（毫秒）、`idle`、`safeMode`、`plugins`（实际 running 的核心及扩展 ID）、`draining`、`pid`，不记录任务内容、配置或凭据。不改业务表。停机撤销计时和事件订阅，仅清理仍为本实例所发布的心跳。
- 服务或探针缺失、状态不可读、检查异常都不能推断空闲。写入失败时不以半份数据覆盖上次心跳，由宿主按新鲜度拒绝切换。宿主还需独立核对版本、进程、租约、维护窗口和写入者隔离，不能仅凭机器人可写目录中的布尔值停机。超时延期，不杀任务。

## 调用链与审查边界

- [装配与生命周期](../subsystems/profiles.md)：`installUpdateIdle(ctx, rootDir, revision, version)` 返回幂等清理函数。扩展仅经 SDK `updateWork(ctx, isIdle?)` 接入；准入前同步查 `draining()`，`begin()` 返回只结算本次工作的幂等函数，需在实际完成后调用。可选同步探针随插件作用域撤销，只有明确返回 `true` 才算空闲。
- [回合](../subsystems/runtime-turns.md)：[入站](../../src/engine/ingress.ts)从控制检查到交接均计忙；[Actor](../../src/engine/actor.ts)检查防抖、待执行和在途回合，不因等待者提前结算而漏掉非协作执行。[主动调度](../../src/engine/proactive/scheduler.ts)覆盖异步规划、认领到释放。使用实际队列和生命周期，不以日志或 trace 推断。
- [后台协作](../subsystems/subagents.md)：[Jobs](../../src/plugins/jobs/index.ts)跟踪执行和结果投递各自的 Promise；取消后未退出、等待重连、已出终态但回推未完成时仍计忙。[审批](../../src/plugins/approval/index.ts)只读检查阻塞队列及有效提案，另跟踪已认领提案的异步应用。不能调用 `listPending()`，那会刷新人工审批通道的在线时间。
- [定时任务](../subsystems/cron.md)：[定时扩展](../../plugins/ext-cron/index.ts)独立核实 SQLite 或内存认领、在途分组和删除；[维护扩展](../../plugins/ext-maintenance.ts)检查备份、自动备份收尾和恢复锁。运行时不直接查询扩展表。未接入的第三方自建线程或外部进程不在本机制的证明范围内；心跳不能代替宿主停写检查。

## 验证

[专项联测](../../tests/runtime/update-idle.test.ts)使用独立临时数据目录、真实 SQLite、模拟平台和时钟，验证首次与周期发布、替换与清理、异常输入、未知探针、排空交接、准入及过期、后台任务和审批结算、认领及备份互斥。以下定向回归 10 套共 179 项通过，变更的 9 个 TypeScript 文件定向 ESLint 通过。按本次分工不运行全量检查、真实服务停启或生产投递。

```sh
node_modules/.bin/vitest run --maxWorkers=1 tests/runtime/update-idle.test.ts tests/engine/{actor,ingress,ingress-invalidation,proactive,proactive-lifetime}.test.ts tests/{jobs,approval}.test.ts tests/plugins/{ext-cron,ext-maintenance}.test.ts
node_modules/.bin/eslint src/runtime/update-idle.ts src/engine/{ingress,actor,proactive/scheduler}.ts src/plugins/{jobs,approval}/index.ts plugins/ext-{cron/index,maintenance}.ts tests/runtime/update-idle.test.ts
```
