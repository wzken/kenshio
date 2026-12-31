# 按会话和人格选声、Telegram 语音投递

适用于启用 `ext-tts` 并已配置服务地址的按需工具和概率自动回复。关联：[回合编排](../subsystems/runtime-turns.md)、[回复投递与 outbox](../subsystems/effect-delivery.md)。

## 可观察行为

| 情况 | 之前 | 现在 |
| --- | --- | --- |
| 未明确要求某个音色 | 使用全局设置 | 工具参数 `voice` 优先，其次是平台会话、当轮实际人格、全局音色；未配置的新层级跳过。 |
| Telegram 接收语音或图片 | 平台可能把语音变成 `[语音]`，将图片路径当文字发送 | Ogg/Opus 发 `sendVoice`，MP3 发 `sendAudio`，WAV 仅以语音附件发 `sendDocument`；授权图片走 `sendPhoto`。话题保留，首条引用，双输出先发文本。 |
| 已选音色被删除、协议不匹配或合成失败 | 自动模式保留原文，工具报错 | 不换用其他克隆音色；自动模式保留回复，工具返回朗读文本供本轮继续回复。 |
| Telegram 语音无法读取、格式不符或明确返回 400 | 不支持原生语音 | 单语音模式在发送失败后改发已审核文本，双输出不重发文字。请求发出后超时、断网、取消或结果不确定不补发，交由 outbox 处理。 |

## 接口、权限与状态

- [语音设置](../../web/src/views/extensions/TtsView.tsx)的[会话默认音色](../../web/src/views/extensions/TtsSessionVoices.tsx)写入插件配置 `sessionVoices`，例如 `{"telegram:private:123":"11111111-1111-4111-8111-111111111111"}`。值是音色库 UUID，不是本地路径。按完整平台会话键匹配，附加账号独立，同一群的话题共享。人格取 `preferences.voiceProfileId`。删除映射后恢复继承。缺省模式为按需，必须明确选 `auto` 才会自动合成。
- [合成插件](../../plugins/ext-tts.ts)从 `turn/started`、`PipelineRequest.platformScopeKey` 取得平台会话，从 `snapshotToolEvent` 取得当轮人格与工具上限。拒绝合成事件及不允许 `tts_speak` 的回合。回合取消和插件卸载中止请求，迟到结果不写缓存。
- [平台管理器](../../src/runtime/platform-manager.ts)在 `richSegments: false` 下只豁免明确声明的 `nativeImages` 和 `nativeRecords`，其他富消息继续降级，本地视频与文件不显示路径。`textAsVoiceFallback` 让 Telegram 仅在语音确定未送达时使用同一条回复中的文本，不创建第二个 effect。
- [Telegram 适配器](../../src/plugins/adapter-telegram/index.ts)与[发送器](../../src/plugins/adapter-telegram/send.ts)只读取 `data/cache/ext-tts` 下带匹配会话哈希前缀、UUID 和格式后缀的合成文件，校验真实路径、普通文件、链接数、打开前后身份、5 MiB 上限和格式标识。旧缓存、工作区音频、远端 URL、音色库样本均不能作为 Telegram 语音发送。未开放通用附件发送。图片仍需当前工作区或授权媒体库。缓存清理只处理过期合成文件；WebChat 与 QQ 文件名不变。

## 验证与审查

`node_modules/.bin/vitest run tests/plugins/ext-tts.test.ts tests/adapter-telegram{,-scope,-transport,-voice}.test.ts tests/runtime/platform-manager.test.ts --silent` 覆盖真实回合、模拟服务及 Bot API、回退与不确定结果、越权文件拒绝、图片、音色优先级、取消和旧插件兼容。对应修改文件使用定向 ESLint。未请求真实服务，未在此子任务运行全量构建、类型检查或浏览器检查；真实客户端的播放效果待部署验证。
