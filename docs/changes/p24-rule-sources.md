# P24 · 解释会话规则的来源

## 变更摘要与可观察行为

[会话规则面板](../../web/src/views/SessionRulesPanel.tsx)解释当前已保存配置，不把它当成[历史回合](../subsystems/runtime-turns.md)的实际决定。

| 情况 | 改动前 | 改动后 |
| --- | --- | --- |
| 查看活跃会话 | 命中任何规则都显示专属 | 区分会话专属、`group:*`、`private:*`、`*` 和无命中的治理默认；专属规则继承治理策略时另行标明 |
| 试算局部继承 | 只显示合并值 | 逐项显示模式、唤醒、限流、禁用插件、模型覆盖、人格覆盖和会话变量的来源。按禁用插件筛出的工具单列；变量只显示数量 |
| 没有指定模型或人格 | “跟随路由”或“默认”容易被当作实际结果 | 明示未指定覆盖，不推测真实回合命中的模型、人格或回退路径 |

## 接口与状态

- [扩展路由](../../plugins/ext-session-rules.ts) `GET /active` 保留 `matchedRule`，补充 `inheritPolicy`。`POST /simulate` 保留原 `rule`、`matchedRule`、`effective` 字段，追加 `sources` 和 `effective.variableCount`。来源值是提供该字段的规则键或 `null`（没有规则赋值）；旧响应缺少来源时显示未知。新增字段不复制变量内容或模型参数。
- 不修改治理服务、规则写入、配置格式、账本或权限。重新加载时清空上次试算并忽略过期响应；目标会话或类型与结果不符时不显示。试算失败不使用上次成功结果替代。

## 实现与审查

[治理服务](../../src/plugins/governance/index.ts) `getRule` → [resolveRule](../../src/plugins/governance/policy.ts) 是唯一生效值来源。只有命中 `inheritPolicy` 专属规则时，`ruleSources` 才再通过 `getRule` 查询该类型的通配来源、通过 `listRules` 核对原专属规则的元数据字段是否已设置。即使值相同，也不把专属覆盖误判为继承。

同类通配优先于全局通配，二者不逐字段叠加。没有启用继承的专属规则同样不从通配补字段。限流 `0` 表示不限流；没有限流字段才使用当前治理默认值。试算不执行守卫、模型、人格选择或实际工具调用。

## 验证证据

- `vitest run --maxWorkers=1 --no-cache tests/plugins/ext-session-rule-sources.test.ts`：3 项通过。[独立夹具](../../tests/plugins/ext-session-rule-sources.test.ts)使用临时治理目录、实际治理服务、插件注册的路由和 React 静态渲染，覆盖同值覆盖、通配优先级、禁用规则、无通配的继承、零限流、默认限流、工具筛选、变量内容不展示及活跃会话标签。
- `eslint plugins/ext-session-rules.ts web/src/views/SessionRulesPanel.tsx tests/plugins/ext-session-rule-sources.test.ts` 通过。未启动 HTTP 服务或浏览器，未访问真实数据；全量构建、类型及仓库检查由集成阶段统一执行。
