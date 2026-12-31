# 工作区 · 在控制台选择会话

## 默认启用与网页交付

随仓工作区工具默认启用，不覆盖管理员停用设置。工作区与网页聊天都运行时，登录后进入「网页聊天交付」，从最近 100 个网页会话中选一个，即可查看机器人已经发回的工作区文件。该入口不授权整个会话，也不把网页会话写入 `studioScopes`。QQ、Telegram 和完整目录仍需明确授权。撤销目录授权不会删除原聊天里的交付记录。

- [WebChat](../../plugins/ext-webchat/index.ts) 的 `GET /api/ext/ext-webchat/sessions/:id/deliveries` 按所选已索引会话每次倒读 50 条消息，用 `before` 接续。只投影助手消息中的工作区相对文件路径、交付时间和消息游标；不枚举目录，不返回正文、推理、外链、快照、用户上传或工具溢出文件。
- [交付列表](../../web/src/views/extensions/WebDeliveries.tsx)按路径保留最近一次交付。下载使用原 WebChat 文件接口并传 `delivery`，服务端复查该会话对应消息的交付路径，再校验当前文件；不是历史版本快照。同一路径被覆盖时内容随之变化。会话删除、记录损坏、文件清理或链接异常时拒绝；不回退到完整目录。见[回归测试](../../tests/plugins/ext-webchat.test.ts)。
- 参考 AstrBot 4.30.5（`aed203f`）的[会话、项目和自定义目录](https://github.com/AstrBotDevs/AstrBot/blob/aed203f9b78455a7048807688ce552d7353fd42e/astrbot/core/workspace.py)与[项目文件归属检查](https://github.com/AstrBotDevs/AstrBot/blob/aed203f9b78455a7048807688ce552d7353fd42e/astrbot/dashboard/services/chatui_project_service.py#L198-L211)。Kenshio 没有照搬项目共享、自定义宿主目录或电脑操作。这里沿用自身的单控制台授权模型，并不是每个登录设备都有独立文件所有权。

## 触发与可见行为

以前 `studioScopes` 默认空，工作区只提示去插件配置填完整键。现在打开 `#ext:ext-workspace`，点「选择会话并授权」或「授权新会话」。授权针对所有登录本控制台的管理员，允许预览和下载该会话现有和今后的工作区文件，不授予聊天工具权限，不读取其他会话的文件。

- [完整目录授权选择器](../../web/src/views/extensions/WorkspaceAccess.tsx)打开后合并最近 200 个共享分区和最近 100 个网页聊天条目。不请求聊天正文或扫描工作区目录。以完整键去重，不预选，不将候选当作授权。读取失败或没有候选可手填。默认 QQ 可选择群聊或私聊并输入号码，生成 `qq:group:<群号>` 或 `qq:private:<对方号码>`；附加账号、成员独立会话应选择实际键或手填完整键，不截断后缀。
- 取消不保存。确认后[文件页](../../web/src/views/extensions/WorkspaceView.tsx)重新读生效列表，仅当该键生效才打开文件。手动授权不检查号码是否存在，不创建会话或文件。选中会话可确认撤销；这会关闭当前预览，撤销后续浏览权限，不删除文件，也不能收回已下载的副本。

## 接口与失败处理

- [宿主](../../src/plugins/webui/index.ts)执行主会话、同源及扩展范围检查。新增[管理路由](../../src/plugins/webui/api-routes.ts) `PATCH /api/plugins/:id/workspace-access`，仅限注册了 `workspace` 视图的插件，传 `{action: 'grant' | 'revoke', scope: string}`。不接受通配符、字段名或整份配置。授权时复核工作区开关与该聊天类型的管理员开关。无鉴权模式、未登录及扩展作用域请求均不能写入。
- [插件管理器](../../src/plugins/webui/plugin-manager.ts)读取当前非密钥字段，用 `patchConfigFields` 在写锁内比较原 `studioScopes` 后只合并该字段，保留未显示的授权和其他配置。重复授权、重复撤销或写入冲突拒绝，不自动重试。热重载失败应刷新并检查插件状态与磁盘配置。按[实际安装单位](../subsystems/profiles.md)重载：源码版重载工作区，独立套件重载整个智能体包。无新持久格式或迁移。
- [浏览接口与配额](workspace-maint-v23.md)不变，每次访问都重新验证已生效授权。工作区关闭或管理员类型不允许时，去插件配置核对开关，不自动放开。聊天侧仍按原工具授权检查。

## 验证

[主会话及热重载](../../tests/webui.test.ts)、[无鉴权限制](../../tests/webui-authdisabled-v2110.test.ts)、[会话候选](../../tests/studio/scopes-api.test.ts)、[文件边界](../../tests/plugins/ext-workspace.test.ts)。隔离浏览器分别使用随仓源码和 `suite-agent` 验证取消、选择、预览、下载、空目录、撤销、刷新及保留其他配置；不在真实会话上试授权。
