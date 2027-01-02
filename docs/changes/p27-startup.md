# P27：按需打开命令面板，按可用并发运行测试

## 可观察行为

登录页和默认总览不再预先加载[命令面板](../../web/src/components/CommandPalette.tsx)的命令数据和组件。原先面板即使关闭也要挂载，才能监听快捷键。现在[控制台外壳](../../web/src/App.tsx)只在认证完成后监听 Ctrl/Cmd + K，搜索按钮或快捷键首次打开时才加载面板。等待期间显示局部提示；Esc 和再次按快捷键都可取消显示。关闭后卸载并清空搜索内容，退出会话也会关闭。加载或渲染失败由局部错误边界关闭面板并提示刷新；旧资源失效仍沿用[入口](../../web/src/main.tsx)原有的限频重载逻辑。

未改变[宿主与控制台鉴权](../subsystems/profiles.md)、路由可用性判断、命令动作、模型前缀或任何持久状态。图谱和流程页原本已延迟加载；不修改 [Vite 单 vendor 策略](../../web/vite.config.ts)，React、Base UI 和 `cmdk` 库仍在同一个 vendor 内，原有大块警告仍会出现。

## 生产构建对照

本机 Node 24.22.3、Vite 7.3.8，同一工作树在修改前后分别执行 `node_modules/.bin/vite build --config web/vite.config.ts --outDir "$TMPDIR/before"` 和相同命令的 `after` 目录版本。`TMPDIR` 指向仓库外专用目录 `../kenshio-resources/qa/p17-27/startup`，使用绝对路径，不覆盖运行中的资源。下表为**字节数 / 逐文件 gzip 字节数**，非构建日志中四舍五入的 kB。

| 冷启动范围 | 改动前 | 改动后 |
| --- | ---: | ---: |
| 入口 JS | 125,999 / 43,599 | 115,821 / 40,261 |
| 单 vendor JS | 745,990 / 243,766 | 745,990 / 243,767 |
| 登录外壳（5 个文件） | 1,124,987 / 325,402 | 1,114,832 / 322,077 |
| 已登录总览 JS（5 个文件） | 901,652 / 298,889 | 891,474 / 295,549 |
| 已登录总览全部静态资源（8 个文件） | 1,154,650 / 336,926 | 1,144,495 / 333,598 |
| 总览再首次打开搜索（8 → 9 个文件） | 1,154,650 / 336,926 | 1,155,283 / 338,027 |

口径：从产物 HTML 取入口、预加载和样式表（含 `theme.css`），再加上已登录默认路由 `OverviewView`，用 Rollup `parseAst` 递归收集静态导入、按文件去重，含 `api` 与 `format`，逐文件用 Node `gzipSync` 计算。首屏减少 10,155 字节，gzip 少 3,328 字节（约 1%）；首次打开面板增加一个 10,788 / 4,429 字节的请求，此时累计 gzip 比原来多 1,101 字节。收益仅限尚未使用搜索的首屏。测量期间其他路由也在开发，数字为两次产物的首屏依赖差值，不代表全站包体、接口数据、实际压缩协商、首屏耗时或交互速度。

## Vitest 与 CI

[测试配置](../../vitest.config.ts)原来固定 `maxWorkers: 4`。现在按 `os.availableParallelism()` 计算默认上限，3 个以上可用执行单元时尽量给协调进程留一个槽位。单核本地为 1；CI 默认上限至少为 2，以免[限时 25 分钟的检查任务](../../.github/workflows/ci.yml)因自动改为全串行而拖长。`minWorkers` 仍为 1，不强制启动两个进程。

| 可用并发 | 1 | 2 | 3 | 4 | ≥5 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 本机默认上限 | 1 | 2 | 2 | 3 | 4 |
| CI 默认上限 | 2 | 2 | 2 | 3 | 4 |

- `KENSHIO_TEST_WORKERS=2` 可覆盖项目默认值；CLI `--maxWorkers` 仍可指定上限。Vitest 3.2.7 默认 forks 池原生读取 `VITEST_MAX_FORKS`，优先级高于 `maxWorkers`（包括 CLI）。两种环境变量同时指定时以原生值为准。显式设置 1 可用于串行诊断。
- 生效的环境覆盖只接受十进制整数 1–16；空串视为未设置，其他值报错并指出变量名。未增大用例或钩子超时（各 15 秒），未改变失败处理、重试、测试筛选或快照。

## 验证证据与审查结论

[并发回归](../../tests/vitest-workers.test.ts)覆盖本地与 CI、原生优先级、错误值、配置接线和原超时。[首屏回归](../../tests/studio/startup.test.ts)以 React 服务端渲染登录页和已认证总览，监测命令面板模块未执行，再显式导入并渲染面板核实监测有效。两项连同原前端回归共 3 文件 12 项通过；加原单 vendor 守卫、同时设置两种环境覆盖时，4 文件选中 13 项通过。定向 ESLint 通过。

```sh
CI=true KENSHIO_TEST_WORKERS=3 VITEST_MAX_FORKS=1 node_modules/.bin/vitest run tests/vitest-workers.test.ts tests/studio/startup.test.ts tests/studio/frontend-slimming.test.ts tests/agent-guardrails.test.ts --maxWorkers=1 --no-cache -t 'Vitest worker budget|renders login|P4.5 frontend slimming|GUARD-06'
node_modules/.bin/eslint vitest.config.ts web/src/App.tsx web/src/components/CommandPalette.tsx tests/vitest-workers.test.ts tests/studio/startup.test.ts
```

本次定向验证未启动网络服务、未访问真实数据，未跑完整 CI、类型检查或浏览器交互；服务端渲染不验证浏览器按键和焦点。未复现历史 RPC 超时，不据此声称已解决该超时或保证整个任务在 25 分钟内完成。
