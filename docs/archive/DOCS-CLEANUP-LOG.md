# Kenshio 文档清理与归档执行清单

本清单用于将仓库内 18 份 Markdown 文档（约 4,600 行）和过时门禁从“v2 重构期脚手架”收口为“轻量可维护的现行文档体系”，预计可直接归档或合并掉 **55%+** 的冗余篇幅。

---

## 1. 一键归档命令（在仓库根目录执行）

将已冻结或属于阶段性调研的文档移入 `docs/archive/`，不再冒充现行规范干扰开发者和编程 Agent：

```bash
mkdir -p docs/archive

# 1. 归档自演进两份超长规范（合计 1,499 行，内含多处未实现规划）
git mv docs/SELF-EVOLUTION-ARCHITECTURE-V2.md docs/archive/
git mv docs/SELF-EVOLUTION-IMPLEMENTATION.md docs/archive/

# 2. 归档阶段性竞品调研方案（899 行）
git mv docs/ASTRBOT-PROVIDER-PARITY.md docs/archive/
```

---

## 2. 文档合并与去重（消除 4 遍重复抄写）

目前“五层内核 + 24 步装配 + 4 段工作记忆 + 8 节点状态图”在 `README.md`、`AGENTS.md`、`ARCHITECTURE.md`、`docs/KENSHIO-V2-ARCHITECTURE.md` 里重复写了 4 遍。按下面分工收口：

| 文档 | 新定位（单一数据源） | 具体清理动作 |
| :--- | :--- | :--- |
| `AGENTS.md` | 编程 Agent 与开发者硬红线（~65 行） | 直接用本次生成的新版 `AGENTS.md` 替换；删掉 `_legacy_v1/`、M1–M6 三回合 TDD、v1 废弃黑名单、“严禁删除 manifest” |
| `README.md` | 快速上手、部署与安全边界 | 保留快速开始、环境变量、Docker 部署、**安全边界（非常优秀，务必保留）**；精简顶部过长的内核模块清单，指向 `ARCHITECTURE.md` |
| `ARCHITECTURE.md` | 唯一现行架构总览 | 将 `docs/KENSHIO-V2-ARCHITECTURE.md`（127 行）中有价值的内容合并进来，随后删除 `docs/KENSHIO-V2-ARCHITECTURE.md` |
| `docs/architecture/*.md` | 各层深度参考手册 | 保留 `foundation.md` / `runtime.md` / `memory-ops.md` / `webui.md` / `EVAL-SYSTEM.md` / `TENANT-SEAMS.md`，但删掉其中关于 v1 历史迁移的过时段落 |
| `docs/ONEBOT_COVERAGE.md` | 协议动作覆盖表 | 保留；若后续接入工作区发文件，更新 §2 中的 `upload_group_file` / `upload_private_file` 状态 |
| `docs/README.md` | 文档总索引 | 新增 `归档文档（docs/archive/）` 小节并更新链接 |

---

## 3. 同步松绑两个“防删代码”门禁

重构期结束以后，下面两处检查会阻碍你做减法，建议同步调整：

1. **`package.json` 中的 `npm run check`**：
   - 将 `node scripts/check-feature-manifest.mjs --all --vitest-report=...` 从默认必跑门禁中降级为独立命令（如 `npm run check:manifest`），并移除 `specs/v2-manifest.json` 的“只许增不许删”限制。
   - 保留真正高价值的 6 道门禁：`tsc`（前后端）+ `vitest run` + `eval-run` + `check-lint-budget` + `gen-plugin-contract --check` + `check-api-wiring` + `build:ui`。
2. **`KENSHIO_SMOKE_EXIT` 冒烟检查**：
   - 从硬编码校验 `running 18/18` 改为校验“**已启用插件全部 `running` 且 `failed === 0`**”，这样你随时删除或停用任意外部插件都不会触发假报错。
