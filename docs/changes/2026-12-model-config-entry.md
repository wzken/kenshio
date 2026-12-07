# Studio 模型配置入口

「模型与路由」承接模型配置。高级用户可以在「模型提供商」打开「模型配置 JSON」读写整表。配置中心提供跳转，旧的 `/api/configs/endpoints.json` 返回 404。

`llm-router` 通过 `/api/models/config` 提供脱敏视图。保存进入模型存储的写队列，校验通过后原子写入，再重载路由。脱敏字段保留磁盘上的凭据。损坏的文件和校验失败的请求会返回错误。现有部署继续使用 `data/endpoints.json` 与 `data/model-catalog.json`。

模型路由由所选插件声明。Profile 保留路径、方法及插件 `apply` 回调的授权校验，并拒绝重复声明。插件卸载后其路由返回 404。

Docker 冒烟测试覆盖脱敏、无效配置拒绝、修改后下一轮 WebChat 的模型选择，以及容器重建后恢复配置和凭据。
