# 参与 Kenshio

欢迎提交文档纠错、最小复现、测试和代码改进。问题含有密钥、私人消息或安全风险时，请先看[安全报告说明](SECURITY.md)，不要直接粘贴到公开 Issue。

## 先确定改动范围

- **问题反馈**：在 [Issues](https://github.com/wzken/kenshio/issues) 中写明版本或提交、系统和部署方式、最短复现步骤、预期与实际结果。只附脱敏后的必要日志。QQ 相关问题请注明连接方向和协议端版本。
- **文档**：用户操作写在[使用指南](../docs/README.md)，内部实现放在[子系统卡片](../docs/subsystems/README.md)。沿用仓库相对路径，避免带本机地址、绝对文件路径和私人数据的截图。
- **插件**：先读[插件开发指南](../docs/guide/plugin-dev.md)和[示例](../examples/tool-example.ts)。业务插件通过 `#kenshio/sdk` 获取能力，不直接导入内核私有模块。产品版本与 SDK 契约号分开管理。
- **内核**：先读[工程约束](../AGENTS.md)、[架构图](../docs/ARCHITECTURE.md)和对应子系统卡片。较大接口变更请先在 Issue 里讨论使用场景和替代方案。

## 本地验证

从自己的分支和干净的开发目录开始。使用 Node.js ≥ 22.18.0；不要把开发环境指向正式实例的数据卷、机器人账号或密钥。

```bash
npm ci --legacy-peer-deps
npm run check:fast
npm run check
```

完整检查包含后端、控制台和文档站类型检查、测试、工程约束及控制台构建，会重新写入 `public/`。快速检查只用于迭代。针对改动另行验证：

| 改动 | 补充检查 |
| --- | --- |
| 文档站和指南 | `npm run docs:dev` 预览，`npm run docs:build` 构建。检查手机宽度、站内搜索、相对链接和标题锚点。 |
| SDK 契约 | `npm run docs:contract` 后审阅生成差异，再运行 `npm run docs:contract:check`。不要手改生成的速查表。 |
| 发行插件 | `npm run check:plugins` 检查独立启停与冷启动；`npm run release:plugins` 构建发行包。 |
| 记忆、模型配置或 WebChat | 在支持 Docker Compose v2 的环境执行 `node scripts/smoke/webchat-memory.mjs`，使用隔离卷和模拟模型。 |

## 提交前

1. 让改动对应一个明确问题，修复缺陷时补充能复现原问题的测试。涉及权限时同时覆盖拒绝路径。
2. 如果改变对外行为、持久化格式或失败方式，按[语义变更模板](../docs/templates/semantic-change-review.md)记录，并更新相关卡片。不要自动转换或清空旧状态。
3. 执行 `git diff --cached --check` 并审阅文件清单。排除运行数据、凭据、日志、依赖、构建产物和本地模型权重。
4. 向 `main` 提交 Pull Request，写明影响范围、验证命令和未验证项。界面变更附脱敏截图；部署变更说明备份与回退步骤。
