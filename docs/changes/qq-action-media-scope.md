# QQ 动作媒体文件的会话归属

QQ 动作原先从整个工作区、缓存和 MediaVault 目录接受本地媒体路径。现在参数构造器使用工作区插件提供的会话目录计算方式，确认文件的真实路径仍在发起会话的工作区内。无法确认会话、目录或文件归属时，动作会在提交给 OneBot 前失败。

缓存由各插件或媒体生产流程管理。MediaVault 通过资产元数据授权访问，底层文件按内容哈希去重。两类目录的原始路径均无法证明会话归属，因此 QQ 动作会拒绝这些路径。公网 URL 和内联 base64 可继续用于发送类动作。

合并转发中的自定义内容采用结构化消息段数组，使参数构造器可以校验媒体并传递其解析后的路径。图片和语音查询仅接受 OneBot 文件 ID。现有会话文件和配置无需迁移。参见 [QQ 平台配置](../guide/platform-qq.md)。

使用 `npx vitest run tests/plugins/ext-qq-actions-p32.test.ts tests/plugins/ext-workspace.test.ts` 验证当前会话归属、受控文件、图片转发、OneBot 文件 ID 与模拟公网地址。
