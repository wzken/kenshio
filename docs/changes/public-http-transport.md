# 公网 HTTP 出站语义变更

## 变更摘要

公网 HTTP 请求向 Undici 连接器提供本次请求验证过的地址。影响远程媒体与表情、Rerank、知识库网页导入、搜图下载、Telegram HTTPS 和公网模式下的 MCP、TTS。

## 可观察行为

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 合法公网域名 | 请求前的 DNS 校验和建连各自解析 | 解析一次并固定公网地址，保留 URL 主机名、端口、路径以及 TLS 身份校验 |
| DNS 无结果、格式异常或混合公网和私网地址 | 部分校验路径接受非法结果，部分 DNS 等待无上限 | 公网 HTTP 请求拒绝整组结果，DNS 等待最多 3 秒并受调用者 deadline 约束 |
| 引用表情的下载 URL 含凭据 | 本地检查允许通过 | 解析阶段拒绝 |
| 知识库或 MCP 重定向 | 调用方逐跳校验 | 调用方逐跳校验并为每跳固定已验证地址 |

## 接口与状态

SDK 提供 `fetchPublicHttp` 给拥有出站连接的调用方。原 `assertPublicUrl` 由连接校验取代。该 helper 使用独立的直连 dispatcher，知识库和 MCP 在手动处理重定向时每跳都重新调用。Telegram 的本机 HTTP、MCP 的私网主机白名单、TTS 的管理员私网选项保留。数据与配置格式无迁移。

## 实现依据

- `src/runtime/net-guard.ts` 在默认拒绝非法地址的基础上解析主机，按实际地址确定地址族，并为 Undici `connect.lookup` 提供已校验结果。请求失败或响应结束后释放 dispatcher。
- `src/runtime/platform-manager.ts` 的媒体入站检查共用 URL 和有界 DNS 校验。实际下载由媒体富化和表情指令固定地址。
- QQ 操作参数和 WebChat 对外部链接的检查仍发生在链接交给平台或客户端之前。后续 DNS 与连接由平台或客户端管理。
- 子系统说明见 [回合编排与状态图](../subsystems/runtime-turns.md) 和 [Telegram 接入指南](../guide/platform-telegram.md)。

## 验证证据

- 定向测试涵盖 DNS 格式异常、混合结果、超时、连接器地址、原始 HTTPS 主机名、重定向、响应上限、媒体富化及本机例外。涉及 `tests/runtime/net-guard.test.ts`、`tests/runtime/platform-manager.test.ts`、`tests/runtime/media-ingest.test.ts`、`tests/engine/meme-command.test.ts`、Telegram 适配器和相关插件测试。
- 使用注入解析器、连接器替身和测试适配器。QQ 与 Telegram 的真实平台网络联调留待后续验证。
