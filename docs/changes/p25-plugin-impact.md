# P25 · 更新和卸载前核对插件影响

## 行为与边界

| 场景 | 之前 | 现在 |
| --- | --- | --- |
| 同 ID 目录包更新、重装或换源 | 展示候选清单，旧版号依赖打开弹窗时的卡片 | 预审重新读取已安装清单，展示旧版 → 候选版、全部候选权限及新增、移除的声明。运行实例与磁盘清单不符时先拒绝。 |
| 卸载或重置 | 展示清理范围和启停状态 | 同时显示已知的服务依赖和可能中断的模块；卸载另列当前版号和随包移除的权限声明。源码重置仍保留代码。 |
| 预审后新消费者启动或同名实例替换 | 确认没有核对服务消费方 | 在原文件队列内、快照和停止旧实例之前重新读取影响；变化则拒绝，凭据已消费，需重新预审。 |

权限是作者声明，**不是**运行时授权或沙箱。预审不导入候选代码，不能判断新版会提供哪些服务，不能保证消费者重新启动成功。未发现消费者只表示当前没有已登记的必需依赖；不包含临时读取、任选服务或外部调用。服务影响按确认时的宿主状态核对，不锁定之后的整个运行时。首次安装仍默认停用，复用保留配置仍需单独确认。

## 实现、兼容与失败

- [插件管理器](../../src/plugins/webui/plugin-manager.ts)读取当前目录包的已校验清单。沿用[预审](../../src/plugins/webui/plugin-install.ts)的制品摘要、权限原顺序复核、进程信任和五分钟单次凭据。[移除](../../src/plugins/webui/plugin-removal.ts)仍校验稳定 ID、原开关、配置、文件和路径身份、受保护数据、停止结果及停用后的第二次文件核验。消费者仅在停用**之前**复查，正常停用造成的依赖消失不误报为状态漂移。
- [服务影响](../../src/plugins/webui/plugin-impact.ts)依据[原生宿主](../../src/host/context.ts)的 `provisions`、`runtime.required` 和子作用域。只遍历活动或加载中的实例，排除包内自用依赖，沿消费方及其子模块继续检查级联影响。消费者记录列出作用域名、相关服务名和加载状态；匿名子模块可能沿用父名称，不把它解释成整包必定停用。私有复核保存作用域编号，响应不含编号、服务对象、配置值或可调用句柄。
- 在原[安装预审与移除预览](../plugin-packages.md#管理接口)响应中，更新与移除新增 `impact`：`currentVersion`（目录包）、`addedPermissions`、`removedPermissions`、`provides`、`requires`、`consumers: {name, services, loading}[]`。首次安装不带 `impact`。确认请求不变，不由客户端回传或指定消费者。未增加存储、迁移、权限项、宿主 API 或插件清单字段。
- [更新](../../web/src/views/plugin-packages/InstallPluginDialog.tsx)和[移除](../../web/src/views/plugin-packages/RemovalDialog.tsx)沿用原弹窗，共用[影响摘要](../../web/src/views/plugin-packages/ImpactSummary.tsx)。新界面遇旧服务端缺失影响或字段损坏，拒绝进入这些操作的确认步骤。已进入实际替换或停止后的故障仍按[装配与恢复](../subsystems/profiles.md)、[卸载保护](plugin-removal.md)处理，不自动重试或追回外部操作。

## 验证证据

[独立集成测试](../../tests/plugin-impact.test.ts)使用临时根目录和自制 ZIP：直接、子模块和级联服务；等待、可选和加载中消费者；权限变更与顺序；新实例和同名替换使旧凭据失效；确认失败不创建快照、不打断原服务；成功更新重新激活、卸载等待服务；无配置或服务值输出；React 静态渲染和畸形预审拒绝。

```sh
node_modules/.bin/vitest run tests/plugin-impact.test.ts tests/studio/plugin-packages.test.ts --maxWorkers=1 --no-cache
node_modules/.bin/vitest run tests/plugin-install.test.ts tests/plugin-uninstall.test.ts --maxWorkers=1 --no-cache -t 'hot-updates an active package|snapshots disabled package|requires an exact, one-time approval|stops and unregisters a running package|never treats native code|invalidates a changed, expired'
```

5 项新测试、17 项 Studio 测试和 8 项指定的已有本地安装/卸载用例通过，改动文件定向 ESLint 通过。此项未做真实部署或全仓门禁，不代表第三方模块兼容性。

补充联测：Chromium 141 在隔离内核中启用提供方 `fixture-foo` 和消费方 `fixture-bar`，上传本地 ZIP。更新弹窗与 API 一致：1.0 → 2.0、新增 `new:write`、移除 `old:read`，依赖 `storage`、提供 `qaFoo`，列出消费者且不泄露服务内容。未勾信任时更新按钮禁用。删除预览仍为 1.0，列出将移除的 `same` 与 `old:read`，附加清理选项默认全关。两处均取消，未发送更新或卸载请求；两种弹窗在 1440、390、320 像素宽度下均未横向溢出。
