# OneBot v11 动作覆盖表（对照 NapCat）

以 **NapCatQQ 源码快照 `2026-11-10`（`packages/napcat-onebot/action/router.ts`，共 208 个动作）** 为基准，记录 Kenshio 一侧的支持状态。用途：判断"某个 OneBot 动作能不能直接调"、"缺的那些为什么不补"。

> 说明：Kenshio 的适配器（`src/plugins/adapter-onebot/`）只做**收发消息与事件规范化**并注册 `network='qq'` 到 `PlatformManager`；其余动作由业务插件（如 `ext-qq-actions`）优先按上下文 `scopeKey` 动态经 `PlatformManager.callRawAction`（兼容层 `ctx.pipeline.callAdapterAction` / `callRawAction`）按当前在线适配器（`onebot` 或未来 `milky`）路由调用，无 `scopeKey` 时才回退 `'onebot'`。对模型暴露的动作集合定义在 `plugins/ext-qq-actions/defs.ts` 的能力包里。**插件也可以自己调用未收录的 NapCat 动作**——本表只描述"开箱即用"的范围，不构成协议上限。

## 0. 覆盖概况

| 项 | 数量 |
| :--- | :--- |
| NapCat 动作总数（含扩展/测试/流式） | **208** |
| `adapter-onebot` 动作白名单 | **71** |
| 其余 | 137（按类别在 §2 说明，均为**有意不收**或需要额外产品决策） |

`src/plugins/adapter-onebot/index.ts` 的 `capabilities.actions` 已覆盖 `ext-qq-actions` 当前全部合法动作，并额外纳入 `fetch_ptt_text` 与群文件目录动作；`PlatformManager.callRawAction` 只放行这份白名单。标准 OneBot 11 + go-cqhttp 兼容层里与"聊天/群管/好友/消息/文件目录"相关的动作已覆盖；未覆盖的集中在凭据、进程控制、QQ 空间、闪传/在线文件、群相册、频道（guild）、流式上传下载与测试用动作。

`ext-qq-actions` 的默认能力包是 `status`、`interact`、`message`、`group`、`request`、`send`、`friend`；`file`、`account`、`media` 需在插件配置中显式启用。适配器白名单只表示"协议动作可被路由"，不等于默认向模型暴露。

## 1. Kenshio 已支持的动作（按能力包）

### `status`（`qq_status`，只读，无需审批）

```text
get_login_info  get_version_info  get_status  get_group_list  get_group_member_list
get_group_member_info  get_stranger_info  get_friend_list  can_send_image  can_send_record
get_group_at_all_remain  get_group_honor_info  get_essence_msg_list  get_group_shut_list
get_recent_contact  get_group_info_ex
```

其中 `get_friend_list`、`get_group_list`、`get_recent_contact` 与查询他人的 `get_stranger_info` 仅 Bot 管理员可用。

### `interact`（`qq_interact`）

```text
send_poke  group_poke  friend_poke  set_msg_emoji_like
```

### `message`（`qq_message`）

```text
get_msg  get_forward_msg  get_group_msg_history  get_friend_msg_history  delete_msg
send_group_forward_msg  send_private_forward_msg  mark_msg_as_read
_get_group_notice  get_group_system_msg
```

### `group`（`qq_group`；标 🔒 的需 `ctx.approval` `allowed-once` 审批）

```text
get_group_info  set_essence_msg  delete_essence_msg  _send_group_notice  _del_group_notice  set_group_card
🔒 set_group_kick  🔒 set_group_ban  🔒 set_group_whole_ban  🔒 set_group_name  🔒 set_group_leave
🔒 set_group_admin  🔒 set_group_special_title  🔒 set_group_portrait  🔒 set_group_sign
```

`set_group_admin` / `set_group_special_title` 需要群主身份；`set_group_leave` 仅 Bot 管理员。非 Bot 管理员操作踢人/禁言/名片/头衔时会校验目标成员层级。

### `request`（`qq_request`，全部 🔒）

```text
🔒 delete_friend  🔒 set_friend_add_request  🔒 set_group_add_request
```

### `friend`（`qq_friend`）

```text
send_like   🔒 set_friend_remark
```

### `file`（`qq_files`；默认关闭，显式启用后可用）

```text
get_group_file_system_info  get_group_root_files  get_group_files_by_folder  get_group_file_url
get_private_file_url  🔒 upload_group_file  🔒 delete_group_file  🔒 upload_private_file
create_group_file_folder  🔒 delete_group_folder  🔒 move_group_file  🔒 rename_group_file
```

### `account` / `media`（默认关闭，显式启用后可用）

```text
🔒 set_qq_profile  🔒 set_qq_avatar  🔒 set_online_status
get_image  get_record  fetch_ptt_text
```

### `send`（`qq_send`）

```text
send_group_msg  send_private_msg
```

当前会话内普通成员可发 `dice`/`rps`/`face`/`share`/`music` 安全结构化段；文本、图片与跨会话发送仅 Bot 管理员。`dice`/`rps` 发送后自动 `get_msg` 回读真实结果。

> 适配器内部另外固定使用：`get_version_info`（方言探测）、`get_msg`（引用回溯）。

## 2. 未收录的动作与原因

| 类别 | 代表动作 | 为什么不收 |
| :--- | :--- | :--- |
| 群文件流式 / 在线文件 | `download_file` `upload_file_stream` `download_file_stream` `send_online_file` `receive_online_file` … | 需要额外的流式传输、存储配额与分享链接管理；普通群文件目录与上传动作已进入白名单，由 `ext-qq-actions` 的权限/审批与受控路径校验兜底 |
| 账号资料扩展 | `set_diy_online_status` `set_self_longnick` `set_input_status` | 基础资料/头像/在线状态已进入白名单并受权限与审批保护；更细的自定义状态属于运维能力，默认不暴露 |
| 进程控制 | `set_restart` `bot_exit` `clean_cache` | Kenshio 有自己的重启协议（`ctx.lifecycle.restartBot()` → 退出码 42），外部 API 重启会绕过 A/B 与安全模式状态机 |
| 凭据读取 | `get_cookies` `get_csrf_token` `get_credentials` `get_clientkey` `nc_get_rkey` `get_rkey` `get_rkey_server` | 属于高危凭据，暴露给模型等于把账号交给 LLM；必要时由运维脚本在进程内取 |
| 图片 / 语音私有解析 | `ocr_image` `.ocr_image` `translate_en2zh` `fetch_custom_face*` | 协议端私有解析，Kenshio 已由 `MediaVault` 统一承接多模态富化（Vision OCR/描述 + ASR 转写）；`get_image`、`get_record` 与 `fetch_ptt_text` 已进入适配器白名单 |
| QQ 空间 | `get_qzone_*` `set_qzone_*` `like_qzone` `send_qzone_msg` `comment_qzone_*` … | 与聊天机器人定位无关，且写操作风险高 |
| 闪传 / 在线文件 | `create_flash_task` `send_flash_msg` `get_flash_file_url` `send_online_file` `receive_online_file` … | 需要文件系统与分享链接管理，产品上未规划 |
| 群相册 | `get_qun_album_list` `upload_image_to_qun_album` `del_group_album_media` … | 同上（媒体写入类） |
| 频道（Guild） | `get_guild_list` `get_guild_service_profile` | Kenshio 只做群/私聊两种会话形态 |
| 流式传输 | `upload_file_stream` `download_file_stream` `clean_stream_temp_file` `test_download_stream` | NapCat 私有流式协议，跨实现不可移植 |
| 测试 / 桩 | `test_auto_register_01/02` | 无实际语义 |
| 其它扩展 | `send_packet` `get_mini_app_ark` `send_ark_share` `create_collection` `get_collection_list` `get_group_signed_list` `get_group_share_link` `get_group_album_*` `set_group_todo` `complete_group_todo` `click_inline_keyboard_button` `set_group_search` `set_group_add_option` 等 | 单一实现的私有能力，生态兼容性差；确有需要时经 `PlatformManager.callRawAction` 直接调 |

## 3. 方言差异与归一化

- **NapCat**：群公告使用 `_get_group_notice` / `_send_group_notice` / `_del_group_notice`；语音可直接调 `fetch_ptt_text`（Kenshio 在 ASR 未配置或编码不受支持时，对 QQ 语音以 3s 预算尝试该回退，失败只降级为空转写）；`notify` 事件子类型丰富，适配器保留 `group_name`、`title`、`profile_like`、`input_status`、`gray_tip` 等细分 `kind`。
- **SnowLuma / LLOneBot**：私聊戳一戳可能只给 `sender_id` 而不给 `user_id`，归一化会兜底 `sender_id`；主动私聊戳一戳只允许当前会话对端（Bot 管理员例外）；`profile_like` 优先取 `operator_id`，避免会话被错误归到 `private:system`。
- **合并转发来源**：调用 `get_forward_msg` 时，`id` / `res_id` / `message_id` 必须命中本轮入站事件 `forwardIds`；Bot 管理员仅在 `allowCrossGroup=true` 时豁免。来源未证明时即使返回节点缺少 `group_id` 也 fail-closed。
- **通用**：`@全体成员` 同时写入可读文本并置位 `mentionsAll`，由 WakeGate 执行忽略策略；普通 `@` 保留为 `@昵称(qq)` 可读文本；QQ JSON 分享卡片从 `meta.detail_1` / `meta.news` 提取标题、摘要与链接。
- **分段发泡**：`decorate_effects` 保留句末标点且不切围栏代码块；`OutboundMessage.segmentDelaysMs` 透传到适配器。无图片/视频/转发时逐泡发送，仅首泡携带引用与 `@`，泡间等待裁剪到 `0–5000ms` 且可随断连取消；投递回执使用首泡 `message_id`。

## 4. 与 AstrBot `qq_enhance` 的关系

`qq_enhance` 的 29 工具/78 操作更偏"全量暴露"，本项目的取舍是：**聊天闭环内的动作全部给（含审批），运维/凭据/文件/第三方生态类默认不给**，但保留 `callRawAction` / `callAdapterAction` 逃生口。

## 5. 如何新增一个动作

1. 在 `plugins/ext-qq-actions/defs.ts` 的对应 `PACK_DEFS` 里加动作名与参数 schema，并同步 `src/plugins/adapter-onebot/index.ts` 的 `ONEBOT_ACTIONS` 白名单；
2. 在 `params.ts` 的 `builders` 里加参数构造（需要二次加工时在这里做，比如消息段拼装）；
3. 判定风险：不可逆/影响身份 → 加入 `HIGH_RISK`（走 `ctx.approval` `allowed-once`）；仅 Bot 管理员能做 → 在 `permissions.ts` 的 `ACTION_ROLE` 显式登记 `bot_admin`（避免用 `group_admin` 兜底）；
4. 补测试：`tests/plugins/ext-qq-enhance.test.ts` 里断言参数构造、动态 `scopeKey` 路由与权限路径；
5. 更新本表的对应分组。
