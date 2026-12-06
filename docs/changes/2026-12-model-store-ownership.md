# 模型存储归属调整

## 变更摘要

模型存储移至 `llm-router`。控制台读写 `/api/configs/endpoints.json` 时，通过模型存储读取脱敏视图和保存整表配置。模型控制接口使用同一模块。参见[模型路由子系统](../subsystems/llm-router.md)。

## 可观察行为

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 整表读取 | 控制台读取磁盘 JSON，对 API Key 和敏感请求头返回保留标记 | 模型存储生成同样的脱敏视图，缺文件时继续返回空端点和角色配置 |
| 整表保存 | 控制台验证形状、恢复标记对应的凭据，保留省略的 `overrides` 和 `ignoredUids`，原子写入并触发路由重载 | 模型存储继续执行相同校验、合并和写入，控制台在保存成功后触发路由重载并返回脱敏结果 |
| 无效载荷或端点文件损坏 | 无效载荷返回 400。损坏文件的读写返回 500，并保留原文件 | 同样的错误状态和响应结构。模型存储使用同一次读取判断损坏并取得旧端点配置 |

## 接口与状态

- WebUI 继续负责 HTTP 请求处理、会话鉴权和同源检查。
- 保存沿用 `endpoints.json` 和 `model-catalog.json` 的现有格式及 schema 版本。整表端点保存加入模型存储的写队列。
- 源码调用方直接使用 `llm-router` 下的模型存储门面。

## 实现依据

配置中心经 [console-routes.ts](../../src/plugins/webui/console-routes.ts) 调用模型存储门面的 `readEndpointsConfigForView` / `writeEndpointsConfig`。模型控制接口从同一门面调用模型存储。参见 [models-store.ts](../../src/plugins/llm-router/models-store.ts) 和 [webui-routes.ts](../../src/plugins/llm-router/webui-routes.ts)。

## 验证证据

- `npm run check` 覆盖完整测试集、类型检查、契约、静态检查和 UI 构建。
- 配置中心 HTTP 测试覆盖 GET 和 PUT 脱敏、保存时恢复凭据、保留省略字段以及拒绝读写损坏文件。模型存储和路由测试覆盖模型控制接口及路由读取。

## 审查结论

配置中心及模型控制接口通过原有 WebUI 分发路径访问模型存储。配置中心在写入成功后触发路由重载。
