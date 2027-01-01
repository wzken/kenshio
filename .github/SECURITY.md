# 安全问题与部署边界

## 如何报告

请先查看 [GitHub Security](https://github.com/wzken/kenshio/security)。若页面提供 **Report a vulnerability**，使用私密报告。若没有该入口且未找到维护者公开的私密联系方式，请在 [Issues](https://github.com/wzken/kenshio/issues) **只请求建立私密联系渠道**，不要公开细节、敏感链接或附件。

在双方确认的私密渠道中，提供受影响版本或提交、部署方式、异常行为、影响范围和已采取的缓解措施。使用虚构样例，移除模型密钥、机器人令牌、Cookie、会话标识、聊天记录、工作区文件及 2FA 信息。不要发送数据库、备份、原始配置或整包日志。

若凭据已经外泄，请立即在签发方撤销或轮换，检查登录与调用记录，并更新服务启动环境。删除公开内容不能使泄露的凭据失效。

**English:** Check [GitHub Security](https://github.com/wzken/kenshio/security) for private reporting. If unavailable, request a private contact channel in an issue without disclosing details. Do not post credentials, private conversations, backups or raw logs. Revoke exposed credentials at their source.

## 部署前核对

- **管理端**：仅向可信管理员开放。控制台自身使用 HTTP，远程访问优先采用 SSH 隧道或 HTTPS 反向代理。限制直连来源，配置允许的主机名，仅在可信代理会重写转发头时信任这些头。参阅[远程访问](../docs/container.md#端口与远程访问)。
- **登录和权限**：使用独立的强密码，启用两步验证并离线保管恢复码。网页管理员、机器人管理员和群管理员是不同身份。按机器人实例最小化授权。参阅[登录指南](../docs/guide/webui.md#首次登录)。
- **插件和工具**：插件与内核同进程，可接触宿主能访问的文件和网络。安装预审、声明权限、Node.js 权限参数和工具沙箱不能把第三方插件变成隔离进程。检查代码、来源和固定提交，再决定是否启用。连接 MCP 或开放工作区前先核实服务方和数据范围。
- **数据与外部请求**：模型、向量、搜索、语音和工具提供方可能收到相应输入。会话可见范围不等于磁盘加密；修正记忆不物理擦除原始记录。限制主机、数据卷、插件和备份的访问权限。
- **恢复**：保留原部署和一致性备份，在隔离副本验证。维护恢复要求完整版本号一致；不要为通过校验而手改版本、删除坏库或清空配置。参阅[恢复规则](../docs/changes/strict-ops.md)。
