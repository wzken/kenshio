# AstrBot 模型提供商 / 任务路由 → Kenshio 对齐方案

> 状态：**方案（只读研究产出，未改任何源码）** · 批次 2C · 对应共享任务 `task-59`
> 参考：`/root/code/refs/AstrBot`（git `68acac9`，2026-11-10；`pyproject.toml:3` 声明 **4.29.4**，与任务书写的 4.28.2 略有出入，见 §1.1）
> 目标仓：`/root/code/kenshio/kenshio-dev`
> 目的：把 AstrBot「模型提供商（provider sources + models）」与「任务路由（各任务选哪个模型）」的界面与实现语义对齐到 Kenshio，同时**保留 Kenshio 现有的自动探测**（端点 `/models` 拉取 + 名称推断能力 + 运行时 400 自愈）。
> 唯一改动文件：本文件 + `docs/README.md` 索引行。

---

## 0. 一页结论（TL;DR）

1. **AstrBot 的关键贡献是「两层数据模型」**：`provider_sources[]`（连接层：id / type / api_base / key / headers…）与 `provider[]`（模型层：`id = <sourceId>/<modelId>`、`provider_source_id`、`model`、`modalities`、`max_context_tokens`、`enable`）。UI 左栏选 source、右栏编辑 source 配置 + 管理该 source 下的模型；模型 id 形如 `openai/gpt-4o`。
2. **Kenshio 现有存储与它同构**：`EndpointsConfig`（连接层，`endpoints.json`）+ `ModelCatalogEntry`（模型层，`model-catalog.json`，`uid = <endpointId>/<modelId>`）+ `model-overrides.json`（覆盖层）。**不需要换存储文件**，缺的是「AstrBot 形状的操作 API + 前端工作台」。
3. **AstrBot 没有独立的「任务路由」页面**：「哪个任务用哪个模型」分散在设置页的 `_special: select_provider*` 字段（对话模型 / 回退模型 / 图片转述 / STT / TTS / 压缩模型 / 群聊图片转述）、知识库的 embedding/rerank 选择，以及会话级 `/provider` 切换。Kenshio 的对应物就是 `endpoints.json.roles` 的 7 个 `ModelTaskRole` + `embedProfiles`。→ 方案新增**独立「任务路由」Tab**（AstrBot 语义 + Kenshio 7 角色），不复刻 AstrBot 的配置碎片。
4. **自动探测必须三层全保**：①`refreshEndpointCatalog()` 拉 `/models` 并 `inferModelCatalogEntry()` 推断能力；②运行期 `ensureCatalogEntry()` 懒推断；③`detectQuirkFrom400()` 的 L3 自愈。新 API 只做**增量写**，禁止整表覆盖 catalog / endpoints.roles（现状 `PUT /api/models/endpoints` 是整文件覆盖，是最大风险点）。
5. **实施 7 个阶段（P0–P6）**：先补后端 store + 细粒度 API（旧接口全部保留），再做前端 AstrBot 观感工作台，最后迁移演练与门禁。

**需用户/lead 拍板的 3 个取舍**（详见 §8.3）：
- **A. Tab 集合**：按 Kenshio 实际能力裁成 4 个（对话 / 嵌入 / 任务路由 / 模型库，推荐）还是照抄 AstrBot 6 个（含 STT/TTS/Rerank 占位空态）？
- **B. 删除 provider source 的语义**：AstrBot 是级联删除其下模型；Kenshio 是否同时清空引用该模型的 7 角色路由（推荐级联+警告）？
- **C. API Key 脱敏**：是否把 `GET /api/models` 的 `apiKey` 改为哨兵脱敏（AstrBot dashboard 的 provider key 走 secret 通道；Kenshio 现在明文回传，见 §4.6）。

---

## 1. 参考与现状证据

### 1.1 AstrBot 版本证据

| 证据 | 内容 |
| :--- | :--- |
| `refs/AstrBot/pyproject.toml:3` | `version = "4.29.4"` |
| `refs/AstrBot` git HEAD | `68acac91b1ab92c2ac4cfd811c0898913a1391c8`，2026-11-10，`fix(aiocqhttp): segment streaming replies incrementally (#10989)` |
| 任务书写的是 4.28.2 | 与本地 checkout 不一致；本文所有行号以**本地 checkout 4.29.4** 为准。如果实现时以 4.28.2 为目标，需要重新核对 `dashboard/src/views/ProviderPage.vue` 的 legacy 分支行号（该分支在 4.29 仍保留） |

### 1.2 AstrBot 阅读清单（本次精读）

| 文件 | 行数 | 作用 |
| :--- | ---: | :--- |
| `dashboard/src/views/ProviderPage.vue` | 1017 | 提供商页主体：类型 tabs + 三栏工作台 + 两个弹窗 + legacy 平铺分支 |
| `dashboard/src/components/provider/ProviderSourcesPanel.vue` | 462 | 左栏 source 列表（移动端下拉 + 删除） |
| `dashboard/src/components/provider/ProviderSourceDialog.vue` | 501 | 「新增提供商源」模板选择对话框（分组/搜索） |
| `dashboard/src/components/provider/ProviderModelsPanel.vue` | 674 | 右栏模型面板（工具栏 + 已配置/可用两段） |
| `dashboard/src/components/provider/ProviderChatCompletionPanel.vue` | 652 | 同一工作台的嵌入式版本（供 `ProviderSelectMenu` 抽屉复用） |
| `dashboard/src/components/provider/ProviderSourceSubtitle.vue` | 54 | source 副标题（api_base + 官网/接入帮助链接） |
| `dashboard/src/composables/useProviderSources.ts` | 867 | 页面状态机与全部 CRUD/探测/测试逻辑（本方案主要蓝本） |
| `dashboard/src/composables/useProviderModelConfigDialog.ts` | 166 | 模型（provider 条目）添加/编辑弹窗逻辑 |
| `dashboard/src/composables/useProviderModelSelection.ts` | 46 | 会话级选择（localStorage `selectedProvider`/`selectedProviderModel`） |
| `dashboard/src/utils/providerMetadata.ts` | 101 | 模型能力徽章/上下文长度格式化 |
| `dashboard/src/utils/providerUtils.js` | 120 | provider 图标表 / 单色图标 / 描述 |
| `dashboard/src/components/shared/ProviderSelectMenu.vue` | 1320 | **所有 select_provider 字段与 WebChat 头部的统一模型选择菜单** |
| `astrbot/dashboard/api/providers.py` | 592 | `/api/v1/provider-sources*`、`/api/v1/providers*` 与 `/api/config/provider/*` legacy 别名 |
| `astrbot/dashboard/services/config_service.py`（`ProviderConfigService`） | 1552–2048 | 后端实现：合并读、source 重命名迁移、source 删除级联、模型发现、可用性测试 |
| `astrbot/core/config/default.py` | 5073 | `provider` 元数据（模板 1310–2187、字段 schema 2188–3099）、`select_provider*` 任务路由字段、provider 默认配置 |
| `astrbot/core/utils/llm_metadata.py` | 84 | models.dev 元数据拉取（能力/上下文自动补全） |
| `astrbot/core/utils/migra_helper.py` | — | AstrBot 自己的配置版本迁移（`default_provider_id` → `agent.config.model.provider_id`），可作 Kenshio 迁移写法参考 |

### 1.3 Kenshio 现状清单（对齐基线）

| 文件 | 行数 | 现状要点 |
| :--- | ---: | :--- |
| `web/src/views/ModelsView.tsx` | 2629 | 4 个 Tab：`endpoints` / `roles` / `embedding` / `catalog`（`ModelsView.tsx:401–440` 状态；`:1147–1174` tabs）。端点整表编辑 + 探测 + 7 角色 primary/fallback/params + 向量引擎 + 模型库/overrides |
| `src/plugins/llm-router/index.ts` | 401 | `LlmRouterService`：配置装载/热重载（`:172–209`）、`refreshEndpointCatalog`（`:211–237`）、`persistCatalog`（`:239–246`）、`runChatWithFallback`（`:280–330`）、`judge`（`:336`）、`embed`（`:379`） |
| `src/plugins/llm-router/catalog.ts` | 355 | 数据结构（`EndpointConfig:7`、`ModelCatalogEntry:45`、`ModelOverrideEntry:56`）、`splitModelUid:68`、`inferModelCatalogEntry:77`、`detectQuirkFrom400:146`、`discoverOpenAiModels:258`、`writeJsonAtomic:349` |
| `src/plugins/llm-router/routing.ts` | 273 | `resolveRoleCandidates:80–124`（角色→候选模型链）、`executeCandidateWithHealing:176–273`（含 L3 400 自愈） |
| `src/plugins/webui/api-routes.ts` | 735 | `GET /api/models:459`、`PUT /api/models/catalog:474`、`PUT /api/models/endpoints:579`、`POST /api/models/discover/:id:605`；`handleApiRequest:246` |
| `src/plugins/webui/console-routes.ts` | 599 | `PUT /api/models/overrides`（`:467–482`）；`model-overrides.json` 通用文件编辑器（`:24`） |
| `data/endpoints.json` | — | 1 个端点 `openai`，`roles.chat`、`roles.embed_vision`，`embedProfiles.text/vision`；**apiKey 明文** |
| `data/model-catalog.json` | — | 111 条自动探测条目，无 `manual` 标记 |
| `data/model-overrides.json` | — | **当前不存在**（按需创建） |
| `web/src/types.ts` | — | `ModelTaskRole:1–8`、`EndpointConfig:126–133`、`RoleRouteConfig:135–139`、`ModelCatalogEntry:181–190`、`ModelOverrideEntry:192–197`、`ModelsPayload:199–203` |
| `src/contracts.ts` | — | `ModelTaskRole:141–149`（chat/vision/distill/judge/coding/embed_text/embed_vision）、`GovernanceRule.modelOverride:363–378`（会话级模型覆盖） |
| `web/src/components/ui/coss.tsx` | — | 现有 UI 原语：`Button/Badge/Card/Input/Select/Switch/Slider/Modal/Tabs/DropdownMenu/EmptyState/TooltipHint/ModelPicker/SchemaForm` |
| 测试 | — | `tests/models-catalog.test.ts`（PUT catalog 全链路）、`tests/webui.test.ts:1142`（PUT endpoints + reload）、`:1683`（overrides）、`tests/llm-router.test.ts`、`tests/llm-protocols.test.ts` |

---

## 2. AstrBot 界面与交互逐块拆解

### 2.1 页面骨架

`ProviderPage.vue:1–327`：

```
provider-page
├─ provider-tabs-scroll / provider-tabs          :4–24     6 个类型 tab（icon + label），点击切换 selectedProviderType
└─ provider-content
   └─ provider-workbench                          :27
      ├─ __sidebar → ProviderSourcesPanel          :29–59  左栏 source 列表（传入的列表随 tab 变：chat_completion→displayedProviderSources，其余→displayedLegacyProviders）
      ├─ __divider                                 :62
      └─ __main
         ├─ [chat_completion] selectedProviderSource ?
         │     provider-config-shell                :66
         │     ├─ header: sourceId 大字 + 副标题(api_base/赞助商链接) + [保存]  :67–93
         │     ├─ provider-section 设置 → <AstrBotConfig metadataKey="provider">  :96–107
         │     ├─ <details> 高级配置… → <AstrBotConfig>（折叠）  :111–128
         │     └─ provider-section--models → ProviderModelsPanel  :132–154
         └─ [其他 5 类] legacy：一个平铺 provider 的表单 + 顶部 [测试] [保存]  :164–245
```

- 三栏布局宽度：`.provider-workbench { grid-template-columns: minmax(280px,320px) 1px minmax(0,1fr) }`（`:818–845`）；容器查询 `@container provider-workbench (max-width: 960px)` 时塌成上下两段（`:962–995`）。
- 空态：未选中 source 时显示「请选择一个提供商源」（`:158–161` / `:247–250`）。
- 两个弹窗：自定义模型（`:257–286`）、模型配置编辑（`:288–321`）；右上 snackbar（`:323–325`）。
- **类型 tabs 定义**在 composable：`useProviderSources.ts:90–97` — `chat_completion / speech_to_text / text_to_speech / decision / embedding / rerank`；`defaultTab` 由 `resolveDefaultTab()` 归一化（`:29–53`），因此可从路由/设置页 deep-link 到指定 tab（`ProviderSelectMenu.vue:414–419` 抽屉正是这样复用 `ProviderPage`）。
- 关键行为：**只有 chat_completion tab 用「source + model」两层**；其余 5 类仍是 legacy 平铺 provider（`ProviderConfigService.get_provider_schema` 同时返回 `providers` 与 `provider_sources`，`:1581–1618`）。

### 2.2 左栏：ProviderSourcesPanel（`ProviderSourcesPanel.vue`）

| 区块 | 行号 | 行为 |
| :--- | :--- | :--- |
| 头部标题 + 计数 | `:3–7` | 标题可被父级覆盖（chat 页传空 → 用默认） |
| 移动端下拉（`<v-select>`） | `:9–58` | 窄屏替代列表；选项含图标 + 标题 + 副标题（api_base） |
| 移动端删除按钮 | `:60–70` | 仅选中项可删 |
| 「新增」按钮 → `ProviderSourceDialog` | `:72–76` | 对话框由子组件自带 activator |
| 加载条 | `:79–86` | `v-progress-linear` |
| source 列表 | `:88–133` | 每项：图标 + id + 副标题（优先 api_base，其次 provider，再次 templateKey）+ 删除按钮；选中态高亮（`:210–213`） |
| 空态 | `:135–140` | 「暂无提供商源」 |
| 事件 | `:199–203` | `add/select/delete-provider-source` 三事件回父级 |

要点：**左栏不显示启用开关**（启用开关在右栏模型行上）；删除是立即回调，确认弹窗在 composable（`useProviderSources.ts:539–543`，文案见 i18n `provider.json:131`「确定要删除提供商源 {id} 吗？这将同时删除关联的所有模型配置。」）。

### 2.3 新增提供商源：ProviderSourceDialog（`ProviderSourceDialog.vue`）

| 区块 | 行号 | 行为 |
| :--- | :--- | :--- |
| 触发器按钮 `+ 新增` | `:9–21` | 无模板时 disabled |
| 对话框头（标题 + 搜索框 + 关闭） | `:23–56` | 搜索框清空后 `after-leave` 重置（`:7`） |
| 分组渲染 | `:58–135` | 每组：标题 + 计数 + 卡片网格；sponsor 组带说明 tooltip |
| 卡片 | `:96–133` | 图标 + 名称（sponsor 可外链官网）+ 副标题；整卡点击选中 |
| 分组/排序/过滤逻辑 | `:161–201` | 固定 sponsor 组（MiraRouter / SSYCloud）→ `preferredKeys` 优先（OpenAI Compatible、Google Gemini、Anthropic、DeepSeek、Moonshot、Kimi、MiniMax、Zhipu、Xiaomi、xAI、LongCat…）→ 其余按模板顺序；按 `value+label+subtitle` 模糊搜索 |
| 选中回调 | `:203–206` | 关闭对话框并 `emit('select', value)` |

**对应的数据来源**：模板来自后端 schema `provider.config_template`（`default.py:1310–2187`，每项含 `id/provider/type/provider_type/enable/key/api_base/timeout/proxy/custom_headers` 及厂商专属字段），前端在 `useProviderSources.ts:773–791` 拉取并展开为 `availableSourceTypes`（`:100–137`）。新增时：

1. `addProviderSource(templateKey)`（`useProviderSources.ts:506–537`）——从模板 `extractSourceFieldsFromTemplate()`（`:458–469`，剔除 `id/enable/model/provider_source_id/modalities/custom_extra_body`）拷贝字段；
2. `generateUniqueSourceId()`（`:471–483`）冲突时追加 `_1/_2`；
3. 本地打 `unsavedProviderSourceMarker`（Symbol，`:88`）标记为未保存草稿；
4. 保存走 `providerApi.upsertSource()`（`useProviderSources.ts:563–608`）。

### 2.4 右栏：source 配置表单（schema 驱动）

- `basicSourceConfig` 只暴露三个字段：`id / key / api_base`（`useProviderSources.ts:258–277`）；其余字段进「高级配置…」折叠（`:279–298`），排除 `id,key,api_base,enable,type,provider_type,provider`。字段提示由 `providerSourceSchema` 注入（`:308–329`）。
- 表单渲染器 `AstrBotConfig.vue`（`dashboard/src/components/shared/AstrBotConfig.vue`，709 行）按后端 `CONFIG_METADATA_2.provider_group.metadata.provider` 渲染：`type: list` + `config_template`（`default.py:1307–1310`、`:2188–3099` 是字段 schema），支持 `type/template_list/condition/invisible/hint/secret/options/render_type/collapsed` 等元数据。
- 保存按钮 disabled 条件 = `!isSourceModified`；改动由 `watch(editableProviderSource, deep)` 置脏（`useProviderSources.ts:332–336`）。
- 保存语义：`upsertProviderSource(originalId, config)` → 后端 `ProviderConfigService.upsert_provider_source`（`config_service.py:1631–1660`）：若 `id` 改了，**同步把该 source 下所有 provider 的 `provider_source_id` 迁到新 id**（`_move_providers_to_source:2031–2041`），然后 `save_config` + 热重载（`:2043–2048`）。

### 2.5 右栏：模型面板（`ProviderModelsPanel.vue`）

| 区块 | 行号 | 行为 |
| :--- | :--- | :--- |
| 标题「模型」+「可用模型 N」 | `:3–8` | `availableCount` |
| 工具栏 | `:9–43` | ①搜索框（`v-model:model-search`，`:10–20`）②「获取模型列表」/「保存并获取模型」（源脏时文案切换，`:22–31`）③「自定义模型」（`:33–41`） |
| 「已配置的模型」段 | `:45–169` | 每行：`provider.id` 主标题 + `provider.model` 副标题 + 能力徽章（图像/音频/工具/推理 + 上下文长度）+ 右侧开关/测试/齿轮/删除；空态「暂无已配置的模型…」 |
| 「可用模型」段 | `:171–261` | 来自探测结果的候选（未配置），点行或 `+` 直接添加；空态「未找到可用模型」 |
| 能力徽章逻辑 | `:349–407` | `supported`（来自 models.dev 元数据）与 `enabled`（来自模型 `modalities`）分开：已配置但未启用的能力显示为灰 + tooltip「模型 metadata 支持 X，但当前提供商的模型能力未启用」 |
| 行内交互 | `:114–123` / `:125–138` / `:139–150` | `v-switch` 即时 PATCH 启用；`mdi-connection` 测试（禁用中不可点）；齿轮打开编辑；删除带确认 |

行为要点：

- **「获取模型列表」会先保存 source**（`fetchAvailableModels`，`useProviderSources.ts:610–642`）：若 `isSourceModified` 先 `saveProviderSource()`，成功后才 `providerApi.sourceModels(sourceId)`；后端 `list_provider_source_models`（`config_service.py:1708–1748`）**临时实例化该 type 的 provider 适配器**并调 `get_models()`，再附 `model_metadata`（models.dev 元数据）。前端把结果存 `availableModels/modelMetadata`（`useProviderSources.ts:625–630`），不落盘；点「+」才生成 provider 条目。
- **添加模型**：`openModelAddDialog(modelId)`（`useProviderModelConfigDialog.ts:99–117`）→ `buildModelProviderConfig`（`useProviderSources.ts:644–682`）生成

  ```json
  { "id": "<sourceId>/<modelName>", "enable": true,
    "provider_source_id": "<sourceId>", "model": "<modelName>",
    "modalities": ["text", ...], "custom_extra_body": {}, "max_context_tokens": 0 }
  ```

  其中 `modalities` 由元数据推导：无元数据时默认全开 `["text","image","audio","tool_use"]`；有元数据时按 `image/audio/tool_use` 追加。弹窗只显示 schema 中 `id/model` 之外的字段（`useProviderModelConfigDialog.ts:60–78` 把 `id/model` 设为 `invisible`），保存调 `createInSource`（`:119–154`）。
- **自定义模型**：弹窗输入 Model ID，预览「显示 ID：源ID/模型ID」（`ProviderPage.vue:257–286`、`manualProviderId` 在 `useProviderSources.ts:251–256`），确认后同样进编辑弹窗，只是 `model` 由用户填写。
- **启用开关**：`toggleProviderEnable`（`useProviderSources.ts:726–749`）→ `PATCH /providers/enabled`。
- **测试**：`testProvider`（`:751–767`）→ `POST /providers/test`；前端用 `performance.now()` 测延迟，成功提示「模型 {id} 测试通过，延迟 X ms」。
- **删除模型**：`deleteProvider`（`:709–724`）→ `DELETE /providers`，删配置条目（不删 source）。

### 2.6 模型编辑弹窗

- 编辑已有模型：`openProviderEdit(provider)`（`useProviderModelConfigDialog.ts:88–97`）深拷贝配置，删掉误存的 `reasoning` 字段（`ConfigService._strip_legacy_reasoning_metadata` 后端也会兜底，`:1567–1579`），弹同一 schema 表单，隐藏 `id/model`。
- 保存：`saveEditedProvider`（`:119–154`）——新增走 `POST /provider-sources/{sourceId}/providers`，编辑走 `PUT /providers`。
- 打开编辑前，`editProvider` 会重新拉 schema 并从 **stored provider**（非 merged）编辑，避免把继承字段写回（`ProviderSelectMenu.vue:812–846`，注释「The selector list may include inherited fields; edit the stored model config.」）。

### 2.7 其余 5 类 tab：legacy 平铺 provider

- `ProviderPage.vue:164–251`：直接对一个 legacy provider 配置对象渲染 `<AstrBotConfig>`（basic + advanced 两段），顶部按钮为 `[测试] [保存]`。
- 列表：`displayedLegacyProviders = filteredProviders + legacyProviderDrafts`（`:477–482`）；`filteredProviders` 由 `getProviderType()`（`useProviderSources.ts:396–425`，把老 `type` 映射到 6 类：`openai_chat_completion→chat_completion`、`edge_tts→text_to_speech`、`system_one_decision→decision` 等）过滤。
- 新增：`addLegacyProvider(name)`（`ProviderPage.vue:567–590`）从 `config_template[name]` 拷一份草稿、生成唯一 id、打草稿 Symbol。保存 `create/update`（`:658–697`），删除（`:699–722`）。
- decision 类型有专属 schema 修补：`decisionHintKeys`（`:409–412`）、去掉 `probability_tolerance`（`:647–649`）、`total_timeout/max_concurrency` 去条件（`:424–429`）。
- **结论**：这不是「新 provider 体系」，是 AstrBot 的历史包袱。Kenshio 没有对应历史，**不建议照抄双轨**（见 §8.2）。

### 2.8 可用性测试

| 维度 | 行为 | 证据 |
| :--- | :--- | :--- |
| 入口 | 每行模型的 `mdi-connection` 按钮（已禁用模型不可测）；legacy tab 顶部「测试」 | `ProviderModelsPanel.vue:125–138`、`ProviderPage.vue:182–194` |
| 前端 | `performance.now()` 计时，读 `response.data.data.error` 判定；成功/失败 toast | `useProviderSources.ts:751–767` |
| 后端 | `ProviderConfigService.test_provider`：从运行中的实例表 `inst_map` 取 provider，`await target.test()`，返回 `{id, model, type, name, status, error}` | `config_service.py:1983–2002` |
| API | `POST /api/v1/providers/test`（body `provider_id`）与 `POST /api/v1/providers/{id}/test` | `providers.py:323–331`、`:359–366`；SDK `sdk.gen.ts:634/694` |
| 能力型测试 | embedding 维度探测：临时实例化 EmbeddingProvider 调 `get_embedding("echo")` 取维度 | `config_service.py:1795–1845` |

> Kenshio 目前**完全没有模型可用性测试 API/UI**（§3.7 G8），需要在 P2 补 `POST /api/models/providers/:uid/test`。

### 2.9 「任务路由」在 AstrBot 的真实载体

AstrBot 没有「任务路由」页；等价语义分散在 4 个地方：

| 载体 | 位置 | 语义 |
| :--- | :--- | :--- |
| Provider 类型 tabs | `useProviderSources.ts:90–97` | 一个 provider 条目属于哪种能力（chat/stt/tts/decision/embedding/rerank） |
| 设置页 `_special: select_provider*` 字段 | `ConfigItemRenderer.vue:19–39` 渲染成统一 `ProviderSelectMenu` | **任务→模型的显式绑定**：`agent.config.model.provider_id`（对话模型，`default.py:3595–3602`；空=第一个模型）、`agent.config.model.fallback_provider_ids`（多选回退，`:3604–3612`）、`provider_settings.default_image_caption_provider_id`（图片转述，`:3622–3627`）、`provider_stt_settings.provider_id`（`:3633–3645`）、`provider_tts_settings.provider_id`（`:3646–3658`）、`agent.config.compression.provider_id`（压缩模型，`:4240–4247`）、`provider_ltm_settings.image_caption_provider_id`（群聊图片转述，`:4811–4819`） |
| 知识库 | `views/knowledge-base/KBList.vue:168/185/295–296/418–419` | 每个 KB 的 `embedding_provider_id` / `rerank_provider_id` |
| 会话级 | `/provider` 指令、WebChat 头部菜单 | 单会话切换 chat/stt/tts provider（§2.10） |

- `provider_settings.provider_pool`（`default.py:143`，默认 `["*"]`=全部可用）在 `default.py` 里**没有** `_special` 元数据，`ConfigItemRenderer.vue:36–39` 的 `provider_pool` 分支是残留；实际运行期未消费（grep `provider_pool` 仅默认值+前端分支）。→ **不照抄 provider_pool**。
- AstrBot 需要这些字段，是因为它的「对话模型」是全局默认而不是 7 角色；Kenshio 已有显式 `roles`，语义更清晰。

### 2.10 会话隔离（provider 会话语义）

| 层 | 行为 | 证据 |
| :--- | :--- | :--- |
| 后端 | `ProviderManager.set_provider(provider_id, provider_type, umo)`：带 `umo` 时写入 shared preferences `provider_perf_<type>`，实现**提供商会话隔离**（注释「Version 4.0.0: 这个版本下已经默认隔离提供商」） | `astrbot/core/provider/manager.py:160–187` |
| 指令 | `/provider`、`/provider tts n`、`/provider stt n` 列出并切换，可带可达性测试 | `builtin_commands/commands/provider.py`（`provider()` 方法） |
| WebChat | 头部/输入框共享 `selectedProvider / selectedProviderModel`，存 localStorage；每次消息带 `selected_provider / selected_model` | `useProviderModelSelection.ts:3–44`、`ProviderModelMenu.vue`、`schemas.py:170–176`（`ChatThreadMessageRequest`） |
| 设置 UI | i18n 有「启用提供商会话隔离」文案（`provider.json:77–83`、`:91`），但**代码中无实现**（grep `sessionSeparation` 无命中）→ 仅是文案残留 | — |

> Kenshio 对应物：`GovernanceRule.modelOverride`（`contracts.ts:363–378`）+ `ext-session-rules` 插件（`plugins/ext-session-rules.ts:41` 在 decide 阶段写 `req.decision.model`）。**已有会话级模型覆盖，但只覆盖 chat，且没有 WebChat 头部菜单/指令**（§3.7 G11）。

### 2.11 前端状态机（照抄重点）

`useProviderSources.ts` 的状态可归纳为：

| 状态 | 何时置脏/清理 | 证据 |
| :--- | :--- | :--- |
| `selectedProviderType` | tab 切换；`updateDefaultTab` 归一化 `defaultTab` | `:70`、`:793–795` |
| `selectedProviderSource`（已保存对象） | 列表点击 | `:427–444` |
| `editableProviderSource`（深拷贝草稿） | 选择时深拷贝 + 补默认（ollama）；`watch deep` 置 `isSourceModified` | `:446–456`、`:332–336` |
| `unsavedProviderSourceMarker`（Symbol） | 新 source 草稿；保存成功后 `delete` 标记 | `:88`、`:529`、`:597` |
| `availableModels/modelMetadata` | 选中 source 时清空；拉取后填充 | `:442`、`:625–630` |
| `isSourceModified` | 任意字段改动 → true；保存/切换 source → false | `:335`、`:443`、`:598` |
| 保存后 | 用返回值替换列表项、重置草稿指向、**重新 `loadConfig()` 拉全量 schema** | `:576–607` |
| 切换 tab | 清 legacy 选择、清草稿、reload 依赖 | `ProviderPage.vue:534–544` |

**关键顺序规则**（照抄）：①探测前若脏必先保存；②保存成功后必须重拉全量配置（source 合并字段可能变化）；③本地列表与后端返回合并（不整页刷新）；④删除 source 后同时从 `providers` 列表移除其模型（`removeProviderSourceFromLocalState:485–504`）。

### 2.12 后端数据形状与合并规则

```jsonc
// config（默认值见 default.py:137–138；实际写入 astrbot 配置）
{
  "provider_sources": [
    { "id": "openai", "provider": "openai", "type": "openai_chat_completion",
      "provider_type": "chat_completion", "enable": true,
      "key": ["sk-..."], "api_base": "https://api.openai.com/v1",
      "timeout": 120, "proxy": "", "custom_headers": {} }
  ],
  "provider": [
    { "id": "openai/gpt-4o", "provider_source_id": "openai", "model": "gpt-4o",
      "enable": true, "modalities": ["text","image","tool_use"],
      "max_context_tokens": 128000, "custom_extra_body": {} }
  ]
}
```

- **合并读**：`ProviderManager.get_merged_provider_config`（`manager.py:641–662`）= `{**source, **provider}`，`id` 保持 provider 的 id；provider 字段优先。
- **API 返回**：`GET /providers?capability=chat` 返回合并后条目 + `model_metadata`（`config_service.py:1853–1894`）；`GET /providers/schema` 返回 `{config_schema, providers, provider_sources, model_metadata}`（`:1581–1618`）。
- **类型→能力**：`CAPABILITY_TO_PROVIDER_TYPE`（`:1553–1560`）：`chat→chat_completion`、`stt→speech_to_text`、`tts→text_to_speech`、`embedding/rerank/decision` 同名。
- **模型自动补全**：`max_context_tokens` 为 0 时用 models.dev 元数据（`default.py:2994–2998` hint；`llm_metadata.py:38–82`；启动时 `core_lifecycle.py:295` 异步刷新）；前端 `providerMetadata.ts:21–43` 格式化。
- **配置版本迁移**：AstrBot 自己从 `provider_settings.default_provider_id` 迁到 `agent.config.model.provider_id`，并在迁移后校验 provider id 是否仍存在（`migra_helper.py:170–300`）——Kenshio 迁移可借鉴此「迁移后校验引用 + 丢弃失效引用」模式。

---

## 3. 字段与行为映射

### 3.1 实体映射（AstrBot → Kenshio）

| AstrBot 概念 | AstrBot 存储/位置 | Kenshio 对应物 | 差距 |
| :--- | :--- | :--- | :--- |
| `provider_sources[]`（连接层） | config `provider_sources`（`default.py:137`） | `endpoints.json.endpoints[]` → `EndpointConfig`（`catalog.ts:7–14`） | 语义一致；Kenshio 缺 CRUD API/UI，缺 `provider/type/provider_type` 概念、`timeout/proxy/key[]` |
| `provider[]`（模型层） | config `provider`（`default.py:138`） | `model-catalog.json[uid]` → `ModelCatalogEntry`（`catalog.ts:45–54`） | 语义一致（uid 格式也同为 `<source>/<model>`）；Kenshio 缺逐模型 enable（有 override.enabled 但无 UI/API 入口）、缺「模型配置」表单 |
| `model` 字段 | provider.model | `ModelCatalogEntry.modelId`（uid 后缀） | 一致 |
| `max_context_tokens` | provider.max_context_tokens | `contextWindow` | 一致（单位 token） |
| `modalities: [text,image,audio,tool_use]` | provider.modalities | `capabilities.{vision,tools,jsonMode,reasoning,embedding}` | 需转换器（§3.3） |
| `custom_extra_body` | provider.custom_extra_body | `defaultParams`（temperature/maxTokens/topP/reasoningEffort） | 仅交集映射；AstrBot 是任意 key，Kenshio 是白名单参数 |
| `key: string[]` | source.key（可多 key） | `EndpointConfig.apiKey: string` | 单 key；多 key 轮询=不照抄 |
| `api_base` | source.api_base | `EndpointConfig.baseUrl` | 一致 |
| `provider`/`type`/`provider_type` | source 三字段 | `EndpointConfig.protocol`（openai/gemini/anthropic/ollama/builtin） | Kenshio 用协议驱动而非「适配器 type」；`provider_type` 可由 protocol+用途推导 |
| `enable`（模型级） | provider.enable | `ModelOverrideEntry.enabled`（overrides） | 语义一致但落点不同：AstrBot 在模型条目上，Kenshio 在覆盖层 |
| `custom_headers`/`timeout`/`proxy` | source | `EndpointConfig.headers` | 只有 headers；timeout/proxy 未实现 |
| 模型能力元数据（models.dev） | `LLM_METADATAS`（`llm_metadata.py`） | `inferModelCatalogEntry` 名称推断 + 探测响应字段 | Kenshio 不联网拉元数据（可作为后续增强，非本期必做） |

### 3.2 Provider 类型 / 任务族映射

| AstrBot tab（`useProviderSources.ts:90–97`） | AstrBot 用途 | Kenshio 对应 | 决策 |
| :--- | :--- | :--- | :--- |
| `chat_completion`（对话） | 主对话 + 所有 select_provider 任务的候选池 | `roles.chat/vision/distill/judge/coding` 的候选模型（协议 openai/gemini/anthropic/ollama） | **照抄**为主 Tab |
| `decision`（判断） | System One / OpenAI Decisions 专用适配器 | `roles.judge`（普通 chat 模型 + `responseFormatJson`，见 `llm-router/index.ts:336–350`） | **不建独立 provider 类型**；judge 归对话候选池 + 任务路由里选 |
| `embedding`（嵌入） | KB/记忆向量 | `roles.embed_text/embed_vision` + `embedProfiles` | 保留现有「向量引擎」为嵌入 Tab，右侧复用 source 列表（仅显示 embedding 能力模型） |
| `rerank`（重排序） | KB 重排 | **无** | 不实现（列不照抄） |
| `speech_to_text` / `text_to_speech` | 语音收发 | **无** | 不实现或只读占位（待用户定，§8.3 A） |

### 3.3 字段级转换规则

**modalities ↔ capabilities**（`useProviderSources.ts:644–682` / `providerMetadata.ts:45–95` 的 AstrBot 逻辑 → Kenshio `ModelCapabilities`）：

| AstrBot | Kenshio | 规则 |
| :--- | :--- | :--- |
| `modalities` 含 `image` | `capabilities.vision` | 双向映射 |
| `modalities` 含 `tool_use` | `capabilities.tools` | 双向映射 |
| `modalities` 含 `audio` | 无字段 | 忽略（Kenshio 无音频输入链路） |
| `metadata.modalities.input` 含 image | `vision`（推断） | 探测元数据只用于**建议值**；override 优先 |
| `metadata.tool_call` | `tools` | 同上 |
| `metadata.reasoning` | `capabilities.reasoning` | 同上 |
| `metadata.limit.context` | `contextWindow` | 直接映射；AstrBot 前端 `contextLimit()`（`providerMetadata.ts:21–43`）优先 `max_context_tokens` 再 metadata |
| embedding 模型 | `capabilities.embedding=true` | `inferModelCatalogEntry:83` 已按名称推断 |

**task 路由字段映射**（AstrBot 设置 → Kenshio `endpoints.json.roles`）：

| AstrBot 字段 | AstrBot 语义 | Kenshio | 备注 |
| :--- | :--- | :--- | :--- |
| `agent.config.model.provider_id` | 对话模型（空=第一个） | `roles.chat.primary` | Kenshio 空=未配置（`NoModelConfiguredError`，`llm-router/index.ts:78–93`）→ **保留 Kenshio 语义**，不照抄「第一个」隐式默认 |
| `agent.config.model.fallback_provider_ids` | 多级回退列表 | `roles.chat.fallback`（单值）+ `resolveRoleCandidates` 借用链 | AstrBot 是多值；Kenshio 单 fallback + 任务链（`routing.ts:80–124`）→ 保持单值（升级成数组属破坏性契约改动，暂不做） |
| `provider_settings.default_image_caption_provider_id` | 图片转述（视觉模型） | `roles.vision.primary` | Kenshio vision 角色职责=图片消息升级；语义近似 |
| `provider_stt_settings.provider_id` / `provider_tts_settings.provider_id` | 语音 | 无 | 不实现 |
| `agent.config.compression.provider_id` | 上下文压缩模型 | `roles.distill.primary`（记忆蒸馏/慢速改写；压缩在 Kenshio 是字符预算 `pipeline.contextMaxChars`） | 语义**不完全等价**：Kenshio distill 是记忆蒸馏不是压缩；写进文档注明 |
| `provider_ltm_settings.image_caption_provider_id` | 群聊记录图片转述 | 无独立角色（可复用 vision） | 不新增第 8 角色 |
| KB `embedding_provider_id` / `rerank_provider_id` | 每 KB 向量/重排 | `roles.embed_text/embed_vision` + `embedProfiles` | 全局而非每 KB；保持现状 |
| `provider_settings.provider_pool` | 可选 provider 白名单 | 无 | 不照抄（无消费方，且 Kenshio 是显式角色路由） |

### 3.4 操作映射

| AstrBot 操作 | AstrBot 实现 | Kenshio 现状 | 本方案 |
| :--- | :--- | :--- | :--- |
| 新增 provider source | `ProviderSourceDialog` → `POST /provider-sources` | 端点预设/自定义 → 前端 draft，整表 `PUT /api/models/endpoints` | 新增 `POST /api/models/sources`；前端改为细粒度 |
| 编辑 source | 右栏表单 → `PUT /provider-sources/by-id` | 同上整表保存 | `PUT /api/models/sources/:id`（upsert，支持改名迁移） |
| 删除 source | 左栏删除 → `DELETE`（级联删模型，`config_service.py:1662–1670`） | 删除端点后模型变孤儿（catalog 残留） | `DELETE /api/models/sources/:id?cascade=true`（默认检查引用） |
| 获取模型列表 | 保存 source 后 `GET /provider-sources/models`（不落盘） | `POST /api/models/discover/:id`（**落盘** catalog） | 保留 discover 落盘 + 新增 `GET /api/models/sources/:id/models` 预览（不落盘） |
| 添加模型 | 从候选点 + → 编辑弹窗 → `POST /provider-sources/{id}/providers` | 手动添加 `PUT /api/models/catalog`（单条） | 复用 catalog API：候选添加=写 manual 条目（或新增 `promote` 语义） |
| 自定义模型 | 弹窗输入 modelId | 已有「手动添加模型」 | 保留并调整文案/位置对齐 AstrBot |
| 编辑模型能力 | 编辑弹窗（modalities/context） | 模型库 Tab 的 overrides 编辑 | 保留 overrides 编辑，模型行齿轮直达 |
| 启用/禁用模型 | `v-switch` → `PATCH /providers/enabled` | 无入口（overrides.enabled 存在于类型，无 UI） | 新增 `PATCH /api/models/providers/:uid/enabled` → 写 overrides |
| 测试模型 | `POST /providers/test` | 无 | 新增 `POST /api/models/providers/:uid/test` |
| 删除模型 | `DELETE /providers` | 仅能删 manual 条目（`PUT catalog {uid,delete:true}`） | 保留保护：自动探测条目只能禁用，不能删 |
| 任务路由 | 设置页 select_provider 字段 | 角色 Tab 的 ModelPicker | 新增 `GET/PUT /api/models/roles`；页面独立 Tab |
| 会话切换模型 | `/provider` + WebChat 菜单 + localStorage | 治理规则 `modelOverride`（会话级 chat） | 不新增 API；可选 P3 增强 |

### 3.5 缺口清单（实现时要补的）

| # | 缺口 | 影响 | 归属阶段 |
| :--- | :--- | :--- | :--- |
| G1 | 无 source 级 CRUD API（只有整表 PUT） | 并发/覆盖风险，无法做 AstrBot 式交互 | P1 |
| G2 | 无「模型 → source」独立写接口（catalog 只有 manual 表） | 添加候选模型要整表/单条写 catalog，无法设置 modalities 映射 | P2 |
| G3 | 无逐模型启用/禁用 API/UI | AstrBot 的开关无法对齐 | P2 |
| G4 | 无模型可用性测试 API/UI | 核心观感缺块 | P2 |
| G5 | 无 roles 独立读写 API（roles 混在 endpoints 整表） | 任务路由保存会连带覆盖端点，风险高 | P3 |
| G6 | 删除 source 不做级联清理（catalog/overrides/roles 引用残留） | 孤儿模型/坏引用 | P2 |
| G7 | 无 provider 模板目录/图标（仅 6 个端点预设，无图标） | 新增 source 体验与 AstrBot 差距大 | P4 |
| G8 | 无探测结果「预览」接口（discover 直接落盘） | 无法先看再选（AstrBot 是预览→点+添加） | P2 |
| G9 | 无 models.dev 元数据补全 | 能力/上下文推断靠名称正则（`inferModelCatalogEntry:77–135`） | 可选（P6） |
| G10 | API Key 明文返回 | 安全/审计问题 | P1 决策（§4.6） |
| G11 | 会话级模型切换只覆盖 chat 且无 WebChat 菜单/指令 | 会话隔离不完整 | P3（可选） |
| G12 | 前端 ModelsView 单文件 2629 行 | 难维护、改动冲突大 | P4 拆分 |
| G13 | 数据无版本号/无迁移函数 | 后续字段演进易踩坑 | P1 |

---

## 4. 后端 API 设计

### 4.1 设计原则

1. **存储不换文件**：`endpoints.json`（sources + roles + embedProfiles）、`model-catalog.json`（models + manual 标记）、`model-overrides.json`（覆盖）。新增字段一律可选，旧读者忽略即可（`normalizeEndpointsFileConfig` 已容忍额外字段，`catalog.ts:296–325`）。
2. **细粒度写 + 原子写**：新增路由只写自己负责的字段，复用 `writeJsonAtomic`（`catalog.ts:349–355`）与 in-process 串行队列（新 store 内 `Promise` 链），避免并发 read-modify-write 丢更新。
3. **旧接口零破坏**：`GET /api/models`、`PUT /api/models/endpoints`、`PUT /api/models/catalog`、`PUT /api/models/overrides`、`POST /api/models/discover/:id` **全部保留**（旧前端/脚本/测试继续可用），新 UI 逐步切到细粒度接口。
4. **不覆盖自动探测**：所有写模型能力的接口只写 `model-overrides.json`；`model-catalog.json` 只允许写 `manual:true` 条目或 `discover` 更新；探测更新时保留已有 `quirks/defaultParams/manual`。
5. **鉴权沿用**：所有 `/api/*` 已在 `handleApiRequest` 统一做登录 + 同源 + JSON content-type 校验（`api-routes.ts:288–300`、`http-utils.ts:95–165`），新路由不需要也不得绕过。

### 4.2 路由总表

新代码放 `src/plugins/webui/models-routes.ts`（新文件，避免 `api-routes.ts` 继续膨胀；`api-routes.ts:246` 的 `handleApiRequest` 在「Models & Endpoints」段前调用 `handleModelsRoutes(...)`，`console-routes.ts` 是同款模式）。

| # | Method | Path | 请求体 | 响应 | 语义 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | GET | `/api/models` | — | `{endpoints, catalog, overrides}` | **保持现状**（兼容） |
| 2 | GET | `/api/models/providers` | `?source=&capability=&enabled=` | `{providers:[ProviderView], modelMetadata}` | 合并视图：source 字段 + catalog + override + effective capabilities |
| 3 | GET | `/api/models/providers/:uid` | — | `{provider:ProviderView}` | 单条（uid 需 encode） |
| 4 | PATCH | `/api/models/providers/:uid/enabled` | `{enabled:boolean}` | `{ok,uid,enabled}` | 写 `overrides[uid].enabled`；auto/manual 都适用 |
| 5 | POST | `/api/models/providers/:uid/test` | `{timeoutMs?, kind?}`（kind 取 chat 或 embed） | `{ok,id,model,type,status,error,latencyMs}` | 可用性测试（§4.3.5） |
| 6 | POST | `/api/models/sources` | `{source:{id,protocol,baseUrl,apiKey?,headers?,enabled?}}` | `{ok,source}` | 新建 source（id 冲突 409） |
| 7 | PUT | `/api/models/sources/:id` | `{source:{...}}` | `{ok,source,renamed?:{from,to,migrated:{catalog,overrides,roles,embedProfiles}}}` | upsert；允许改 id（改名=原子迁移） |
| 8 | DELETE | `/api/models/sources/:id` | `?cascade=false&force=false` | `{ok,removed:{models,overrides,roleRefs}}` | 默认有模型时 409；`cascade=true` 级联删模型+overrides+清空角色引用 |
| 9 | GET | `/api/models/sources/:id/models` | `?refresh=true` | `{models,modelMetadata,discoveredAt?}` | 拉上游 `/models` **预览不落盘**（`refresh=true`）或读本地 catalog |
| 10 | POST | `/api/models/sources/:id/discover` | `{prune?:boolean}` | `{ok,count,added,updated,models}` | 探测并落盘（内部同现有 discover；新增计数） |
| 11 | GET | `/api/models/roles` | — | `{roles, embedProfiles}` | 任务路由读 |
| 12 | PUT | `/api/models/roles` | `{roles, embedProfiles?}` | `{ok,roles,embedProfiles}` | **只写这两个字段**，不动 endpoints |
| 13 | PUT | `/api/models/catalog` | 现状 | 现状 | 保留 |
| 14 | PUT | `/api/models/overrides` | 现状 | 现状 | 保留（路径不变；实现可继续留在 console-routes，或并入本模块，二选一） |
| 15 | PUT | `/api/models/endpoints` | 现状 | 现状 | **保留但标记 legacy**；新 UI 不再调用（避免与 6–8 竞态） |

`ProviderView` 建议形状（前端直接用，减少拼装）：

```jsonc
{
  "uid": "openai/gpt-4o",
  "id": "openai/gpt-4o",            // 与 uid 同值，兼容 AstrBot 字段名
  "sourceId": "openai",             // = AstrBot provider_source_id
  "model": "gpt-4o",                // = AstrBot model
  "protocol": "openai",
  "baseUrl": "https://api.openai.com/v1",
  "enable": true,                    // = !overrides[uid].enabled
  "manual": false,
  "capabilities": { "vision": true, "tools": true, "jsonMode": true, "reasoning": false, "embedding": false },
  "effectiveCapabilities": { "...": "catalog 与 override 合并后的结果" },
  "contextWindow": 128000,
  "quirks": {},
  "defaultParams": {},
  "discoveredAt": "2026-11-23T13:10:16.211Z",
  "capabilitySource": "auto"        // auto = 名称推断；metadata = 探测元数据；manual/override
}
```

### 4.3 关键语义细则

**4.3.1 source 新建/更新**

- `id` 校验：非空、≤64 字符、`[A-Za-z0-9._-]`（不得含 `/`，因为它是 uid 前缀分隔符）。
- `protocol` 只允许 `openai|gemini|anthropic|ollama`（`builtin` 不允许用户建）。
- `baseUrl` 必须 http(s)；`headers` 必须是字符串键值对（沿用 `normalizeEndpointsFileConfig` 的宽容读法 + 新写校验）。
- 更新时若 `id` 变化 → **原子重命名迁移**：
  1. 计算受影响 uid 集合：`catalog`/`overrides` 中 `endpointId===oldId` 的键；
  2. 若目标前缀已有键 → 409 拒绝（不猜）；
  3. `roles.*.primary/fallback`、`embedProfiles.*.modelUid` 中 `oldId/` 前缀改 `newId/`；
  4. 全部通过后一次性写三文件（`endpoints.json`、`model-catalog.json`、`model-overrides.json`）+ 备份 `.bak`，最后 `llm.reloadConfig()`（`api.ownerCtx.get('llm')` 现有模式，`api-routes.ts:579–601`）；
  5. 返回 `renamed.migrated` 计数供前端提示。

**4.3.2 source 删除**

- 默认 `cascade=false`：若存在该 source 下模型 → 409 `{error, modelCount, roleRefs}`，前端提示「先删除模型或勾选级联删除」。
- `cascade=true`：删 source + 其模型 catalog 条目 + overrides + 清空 roles/embedProfiles 中的引用（**写回**，不是留坏引用）。响应返回 `removed` 计数；前端 toast「已删除 N 个模型，清空 M 个角色引用」。
- 与 AstrBot 差异：AstrBot 直接级联（`config_service.py:1662–1670`）；Kenshio 加一步确认，避免误删。

**4.3.3 discover（自动探测落盘）——防覆盖规则**

```
for each discovered entry:
  existing = catalog[uid]
  if existing?.manual === true:
      # 人工条目：只补上下文/能力空字段，不改 manual 能力与 quirks
      merged = { ...existing, contextWindow: existing.contextWindow ?? discovered.contextWindow,
                 discoveredAt: now }                                  // 保留 manual: true
  else:
      merged = { ...discovered,
                 quirks: { ...discovered.quirks, ...(existing?.quirks ?? {}) },   // 保留自愈/人工 quirk
                 defaultParams: existing?.defaultParams ?? discovered.defaultParams,
                 contextWindow: existing?.contextWindow ?? discovered.contextWindow }
  if existing 的 uid 在 overrides 中: overrides 不动（overrides 永远优先，读取时合并在 getEffectiveMeta）
```
- `prune=false`（默认）：**不删除**本次未返回的旧条目（网关短时抖动不该丢数据）。
- `prune=true`：只删「非 manual 且 discoveredAt 早于本次」的条目，并同步删 overrides；返回 `removed` 计数（需二次确认）。
- 探测失败：502 原样返回上游错误，**不写任何文件**（现状 `refreshEndpointCatalog` 失败即抛，`index.ts:211–237`；落盘前不得改动，注意它现在先 fetch 后循环写内存再 persist，保持该结构）。

**4.3.4 roles 独立写**

- `GET /api/models/roles` 返回 `{roles, embedProfiles}`（从 `endpoints.json` 读）。
- `PUT /api/models/roles` 校验：`roles` 必须是对象；每个 key ∈ 7 角色；`primary/fallback` 若是非空字符串则**只校验格式**（`<endpoint>/<model>` 且 endpoint 存在），不强制模型已发现（保持 `resolveRoleCandidates` 的宽松语义，避免「先配路由后探测」被拒）；`params` 只允许白名单键；`embedProfiles` 校验同现有前端（`ModelsView.tsx:593–643` 的 `buildSanitizedEndpointsPayload`）。
- 写时 read-modify-write `endpoints.json` 的这两个字段，`endpoints` 数组原样保留（这是防覆盖核心）。

**4.3.5 可用性测试**

- 实现挂到 `LlmRouterService` 新方法 `testModel(uid, opts)`：
  - chat：最小请求 `{task:'chat', sessionId:'sys:model-test', messages:[{role:'user',content:'ping'}], maxTokens:1, temperature:0}`，复用 `executeCandidateWithHealing` 的协议分发但**不走 fallback 链**（只测这一个 uid）；
  - embed：`embed({modality:'text', input:['ping']})` 的轻量版；
  - 超时：默认 10s（可传 `timeoutMs`，上限 30s，避免 UI 卡死）；
  - 返回 `{status:'available'|'unavailable', error, latencyMs}`；**不写任何文件**（测试失败不应污染 catalog）。
- 响应形态对齐 AstrBot `test_provider`（`config_service.py:1983–2002`）。

**4.3.6 模型启用**

- `PATCH /providers/:uid/enabled` → 读 `model-overrides.json`，`enabled===true` 时删除该键（保持默认启用语义，和 `cleanOverridesForSave` 一致），`enabled===false` 时写 `{...existing, enabled:false}`；`llm.reloadConfig()`。
- 运行期已消费：`routing.ts:192–195` 会拒绝 disabled 模型。

### 4.4 自动探测保留（三层，逐层验收）

| 层 | 代码位置 | 触发 | 新方案如何保留 | 验收测试 |
| :--- | :--- | :--- | :--- | :--- |
| L1 上游拉取 | `catalog.ts:258–283`（openai）/ `gemini-driver.anthropic-driver.ollama-driver` 的 discover / `index.ts:211–237` | UI 点「获取模型列表」/「保存并获取模型」/新 `POST discover` | 保留 `refreshEndpointCatalog` 原函数；新路由仅调用它并补充计数；预览接口用新增 `listSourceModels`（不落盘） | `tests/llm-router.test.ts` 扩展：探测成功后 catalog 更新、manual 保留、失败不落盘 |
| L2 名称推断 | `catalog.ts:77–135`（vision/tools/json/reasoning/embedding/context/quirks 正则） | 探测时 / `ensureCatalogEntry`（`index.ts:254–262`）懒创建 | 不动；`capabilitySource:'auto'` 标记便于 UI 区分「推断」与「人工」 | 单测：`inferModelCatalogEntry` 现有用例（`tests/models-catalog.test.ts` 覆盖目录 API；补纯函数用例） |
| L3 400 自愈 | `catalog.ts:146–235` + `routing.ts:230–248` | 请求 400 时自动打 quirk 补丁并 `persistCatalog()` | 不动；`discover` 合并时**保留已有 quirks**（AstrBot 的「已配置字段优先」同理） | `tests/llm-router.test.ts` 现有 L3 用例 + 新增「探测不覆盖已自愈 quirk」 |

**防覆盖矩阵**（任何写操作后必须成立）：

| 写操作 | catalog 自动条目 | catalog manual 条目 | overrides | roles/embedProfiles |
| :--- | :--- | :--- | :--- | :--- |
| 新建/编辑/删除 source（未改名） | 不变 | 不变 | 不变 | 不变 |
| source 改名 | uid 前缀迁移 | 同左 | 键前缀迁移 | 引用前缀迁移 |
| discover | 合并（保 quirks/defaultParams/manual） | 只补空字段 | 不变 | 不变 |
| 手动添加/删除模型 | 不变（auto 拒删） | 增/删 | 不变 | 不变 |
| 启用开关 | 不变 | 不变 | 写 `enabled` | 不变 |
| 任务路由保存 | 不变 | 不变 | 不变 | 只改 roles/embedProfiles |
| 保存能力覆盖 | 不变 | 不变 | 整表替换（前端已按 uid 清理空值） | 不变 |

### 4.5 与旧 API 的兼容矩阵

| 旧接口 | 保留？ | 新 UI 是否用 | 注意事项 |
| :--- | :--- | :--- | :--- |
| `GET /api/models` | ✅ 保留 | 启动时拉一次（可继续） | 后续可加 `?view=providers` 返回新视图，但默认形状不变 |
| `PUT /api/models/endpoints` | ✅ 保留 | ❌ 新 UI 不再调用 | 文档标注 legacy；测试 `tests/webui.test.ts:1142` 继续绿 |
| `PUT /api/models/catalog` | ✅ 保留 | ✅（手动模型增删） | 单条/整表语义与 manual 保护保持（`api-routes.ts:474–578`） |
| `PUT /api/models/overrides` | ✅ 保留 | ✅ | 建议实现挪入 `models-routes.ts`，路径不变 |
| `POST /api/models/discover/:id` | ✅ 保留 | 可切到 `POST /api/models/sources/:id/discover` | 两个路径都指向同一实现 |

> 迁移期内**禁止同一页面混用**「整表 PUT endpoints」与「细粒度 source PUT」：整表 PUT 会用前端 draft 覆盖并发写入。实施时在 P4 一次性切换前端，旧接口只留给外部脚本/回归测试。

### 4.6 安全与错误码

- **鉴权/同源/Content-Type**：沿用 `handleApiRequest` 统一校验（`api-routes.ts:288–300`；`http-utils.ts:95–165`）。新路由只写业务逻辑，不重复鉴权。
- **UID 编码**：`/api/models/providers/:uid` 使用 `safeDecodeURIComponent`（`http-utils.ts:165`；现有 discover 路由同款，`api-routes.ts:605–608`），uid 内含 `/` 时必须 `encodeURIComponent`。
- **错误码约定**：

| 场景 | 状态码 | body |
| :--- | :--- | :--- |
| 参数非法（id/协议/baseUrl/roles 形状） | 400 | `{error}` |
| uid/source 不存在 | 404 | `{error}` |
| id 冲突、改名冲突、删 source 仍有模型、auto 条目被删除 | 409 | `{error, details?}` |
| 上游探测/测试失败 | 502 | `{error, upstreamStatus?}` |
| llm 服务不可用 | 503 | `{error}` |

- **API Key 决策（待确认）**：现状 `GET /api/models` 原样返回 `endpoints[].apiKey`（`api-routes.ts:459–471`；`data/endpoints.json` 为明文）。AstrBot 侧 key 走 config schema 的 `secret: true`（`default.py` provider item 的 `key`/`api_key` 字段）并在 dashboard 配置 API 中按 secret 处理。Kenshio 已有哨兵机制可复用：插件配置用 `__KENSHIO_KEEP__`（`AGENTS.md` 敏感配置约定；`console-routes.ts:446–466` 的 `mergePluginConfigsFile` 同思路）。建议 P1 增加：GET 返回 `apiKey: "***"`（或省略），PUT 时缺省/哨兵=保留原值；**这会改 `GET /api/models` 的既有形状**，需前端同步（一次改完）→ 需要 lead/用户确认（§8.3 C）。

### 4.7 文件 schema 增量（全部向后兼容）

```jsonc
// data/endpoints.json（新增字段均可选）
{
  "schemaVersion": 2,                 // 新：缺省视为 1
  "endpoints": [ { "id","protocol","baseUrl","apiKey?","headers?","enabled?",
                   "label?": "显示名",     // 新：可选，UI 显示用
                   "icon?": "openai"       // 新：可选，图标 key
  } ],
  "roles": { "chat": { "primary","fallback","params" } },
  "embedProfiles": { "text": {...}, "vision": {...} }
}

// data/model-catalog.json（保持 uid → entry；无 schemaVersion，靠字段可选）
{ "<uid>": { "uid","endpointId","modelId","contextWindow?","capabilities","quirks",
             "defaultParams?","discoveredAt?","manual?": true } }

// data/model-overrides.json（保持 uid → override；新增 no-op）
{ "<uid>": { "enabled?","capabilities?","quirks?","defaultParams?" } }
```

`LlmRouterService.reloadConfig()`（`index.ts:172–187`）已只读取它认识的字段，新增字段无影响；`normalizeEndpointsFileConfig` 会保留 extra 字段（当前实现会丢弃未知顶层键 → **P1 要改为 spread 保留**，否则 `schemaVersion/label/icon` 在热重载后被吞）。

---

## 5. 前端 React 方案

### 5.1 信息架构与 Tab

```
侧栏「模型提供商」（id: models，CORE_NAV_ITEMS 已存在：web/src/App.tsx:139–147）
ModelsPage
├ 页头：标题「模型提供商与任务路由」+ 未保存 Badge + [刷新]（保存按钮放各 Tab 自己的区域）
├ Tabs
│  ├ 对话提供商   chat_completion（AstrBot 主 Tab 复刻）
│  ├ 嵌入提供商   embedding（现有「向量引擎」+ 模型行）
│  ├ 任务路由     7 角色（Kenshio 特有；等价 AstrBot 设置页 select_provider 区）
│  └ 模型库与覆盖 catalog/overrides（现有 Tab 4 增强）
└ 弹窗：新增提供商源（模板选择）/ 模型配置编辑 / 自定义模型 / 手动模型（复用/迁移现有）
```

- **默认 Tab**：`chat_completion`（与 AstrBot 一致）；支持 `?tab=` / hash 深链（AstrBot `defaultTab` prop 的等价物，便于从「任务路由」的空模型引导跳转）。
- **嵌入 Tab 决策**：AstrBot 的 embedding tab 是 legacy 平铺 provider；Kenshio 的 embedding 走 `roles.embed_text/embed_vision` + `embedProfiles`（`ModelsView.tsx:1710–2110`）。方案：左侧仍显示 source 列表（过滤出有 embedding 能力模型的 source），右侧上半=embed profile 表单（现有），下半=embedding 模型行（测试/启用/删除）。不照抄 AstrBot 的 embedding legacy 表单。
- **STT/TTS/Rerank**：不建 Tab（Kenshio 无消费链路）。若用户选「6 tabs 照抄」，只做占位空态并注明「当前版本不支持」，不能假装可配置（§8.3 A）。

### 5.2 组件树（建议新目录 `web/src/views/models/`）

| 文件 | 职责 | 复用 |
| :--- | :--- | :--- |
| `web/src/views/models/ModelsPage.tsx` | 页面壳：页头 + Tabs + 全局数据装载（`GET /api/models`）+ toast | `Tabs/Button/Badge` |
| `web/src/views/models/useModelsEditor.ts` | 状态机 hook：draft/脏标记/保存/重载；对齐 AstrBot `useProviderSources` 语义 | — |
| `web/src/views/models/ProviderSourcesPanel.tsx` | 左栏 source 列表（图标、id、baseUrl、删除、新增按钮、移动端 Select） | `Button/Select/TooltipHint` |
| `web/src/views/models/ProviderSourceDialog.tsx` | 新增 source 的模板选择对话框：分组（官方/OpenAI 兼容/本地/自定义）+ 搜索 + 卡片 | `Modal/Input/EmptyState` |
| `web/src/views/models/ProviderConfigPanel.tsx` | 右栏 source 配置：basic（id/key/baseUrl）+ advanced（protocol/headers/enabled 折叠）+ 保存 | `Input/PasswordInput/Select/Switch` |
| `web/src/views/models/ProviderModelsPanel.tsx` | 模型工具栏（搜索/获取模型/自定义）+ 已配置/可用两段 + 行内开关/测试/编辑/删除 + 能力徽章 | `Switch/Button/Badge/TooltipHint` |
| `web/src/views/models/ProviderModelDialog.tsx` | 模型配置编辑弹窗（能力复选 + 上下文 + 默认参数 + quirks） | `Modal/Input/Select/Switch` |
| `web/src/views/models/TaskRoutingPanel.tsx` | 7 角色卡：primary/fallback/params；空态引导 | `ModelPicker/Card/Badge` |
| `web/src/views/models/EmbeddingPanel.tsx` | 迁移现有向量引擎表单（profile 预设 + dim/mrl/prefix + 自定义端点模型） | `Select/Input/Switch` |
| `web/src/views/models/ModelCatalogPanel.tsx` | 迁移现有模型库/overrides 编辑 + 手动添加 + 测试/启用入口 | `Input/Select/Badge` |
| `web/src/views/models/providerTemplates.ts` | source 模板常量（id/label/icon/protocol/baseUrl/hint/分组），替代/扩展 `ENDPOINT_PRESETS`（`ModelsView.tsx:75–131`） | — |
| `web/src/views/models/format.ts` | 能力徽章/上下文长度/参数格式化（对齐 `providerMetadata.ts`） | — |
| `web/src/views/models/api.ts` | 新 API 封装：`listProviders/updateSource/...`（薄封装 `api()`） | `web/src/lib` 现有 `api()` |

> 拆分原因：`ModelsView.tsx` 现 2629 行；按 AstrBot 组件颗粒度拆后每个文件 150–350 行，接近 `coss.tsx` 现有规模。`ModelsView.tsx` 先保留为 re-export（`export { ModelsPage as ModelsView }`），保证 `App.tsx:2401–2408` 的懒加载 import 不变，再逐步删除旧实现。

### 5.3 状态与数据流

```
App.tsx (modelsData via GET /api/models + onReload)
  └ ModelsPage
     ├ useModelsEditor({modelsData, onReload, showToast})
     │   ├ raw: {endpoints, catalog, overrides}（服务端）
     │   ├ draftProviders/sources/roles（本地编辑副本）
     │   ├ dirty: {sourceId?: boolean, roles?: boolean, overrides?: boolean, catalog?: boolean}
     │   ├ actions: saveSource(id), renameSource(old,new), deleteSource(id,cascade),
     │   │          discover(id), addModelFromCandidate(uid), toggleModel(uid,enabled),
     │   │          testModel(uid), saveRoles(), saveOverrides(), saveManualModel(...)
     │   └ after each write: PATCH 局部更新本地 state + onReload()（轻量重拉）
     ├ ProviderSourcesPanel（props: sources, selectedId, onSelect, onAdd, onDelete）
     ├ ProviderConfigPanel（props: source draft, dirty, onChange, onSave）
     └ ProviderModelsPanel（props: source, models(configured), candidates, on*）
```

- 脏标记粒度按「表单块」：source 配置一个、roles 一个、overrides 一个（现在 `ModelsView` 是 `endpointsDirty` 一锅端：`ModelsView.tsx:401–440`）。保存按钮在各自 Tab 内（与 AstrBot 一致：source 保存在右栏头，模型操作即时生效）。
- **即时生效型操作**（启用开关/测试/删除模型/添加模型）不置脏，直接调 API + 局部刷新（AstrBot 同款：`toggleProviderEnable`/`deleteProvider` 即时）。
- **乐观 UI**：开关先翻再发请求，失败回滚 + toast（AstrBot 是 await 后改 `provider.enable`，简单可靠；建议照抄 await 模式，避免回滚复杂度）。

### 5.4 观感对齐清单（AstrBot → coss 实现）

| AstrBot 观感 | 行号参考 | coss 实现建议 |
| :--- | :--- | :--- |
| 顶部分段类型 tabs（图标+文字，pill 高亮） | `ProviderPage.vue:4–24`、CSS `:757–805` | 复用现有 `Tabs/TabsList/TabsTrigger`（`ModelsView.tsx:1147–1174` 已是此形） |
| 三栏工作台（左列表 280–320px + 1px 分隔 + 右内容） | CSS `:818–845` | `grid grid-cols-[minmax(280px,320px)_1px_minmax(0,1fr)]`；窄屏 `lg:` 断点塌成上下 |
| 左栏列表项（图标 + id + 副标题 + hover 删除） | `ProviderSourcesPanel.vue:88–133` | `Card` 内自绘 row；图标用品牌色块/首字母（Kenshio 无 lobehub 图标依赖 → 用内联 SVG 表见 `providerTemplates.ts`） |
| 右栏头：大标题 + 副标题 + 右上保存 | `ProviderPage.vue:67–93` | `CardHeader` + `Button`（现有风格） |
| 基础设置区 / 「高级配置…」折叠 | `:96–128` | 基础字段直出；高级用 `<details>`（AstrBot 原生 details）或现有折叠模式 |
| 模型段：两段式（已配置 N / 可用 N）+ 行内徽章 + 开关 + 测试 | `ProviderModelsPanel.vue:45–261`、徽章 `:349–407` | `Badge` + `Switch` + 图标按钮 `Button variant=ghost size=xs`；能力徽章用文字/emoji 或内联 SVG（coss 无 mdi） |
| 搜索框 + 「保存并获取模型」（脏时换文案） | `:9–43` | `Input` + `Button`，文案逻辑照抄 `isSourceModified` |
| 自定义模型弹窗（显示 ID 预览 `源ID/模型ID`） | `ProviderPage.vue:257–286`、`useProviderSources.ts:251–256` | `Modal` + `Input`（只读预览）+ 说明文案 |
| 模型配置弹窗（隐藏 id/model，能力 checkbox） | `useProviderModelConfigDialog.ts:60–78` | `Modal` + `Switch/Select` 列表 |
| 能力 tooltip：supported / enabled 两态 | `providerMetadata.ts:45–95` | `TooltipHint`（已有，`coss.tsx:742`） |
| 测试结果 toast（含延迟 ms） | `useProviderSources.ts:751–767` | 现有 `showToast`（`ModelsView` props） |
| 模板选择对话框（分组 + 搜索 + 卡片网格） | `ProviderSourceDialog.vue:161–201` | `Modal` + `Input` + 自绘卡片网格 + 分组标题 |
| 删除确认文案（含级联警告） | i18n `provider.json:131` | 现有 `Modal` 确认（AstrBot 用 `askForConfirmation`；Kenshio 用 Modal） |

**不一致但保留**：AstrBot 用 Vuetify 的 `v-btn/v-chip/v-list` 圆角与配色；Kenshio 用 coss（zinc 系 + 亮/暗）。只对齐布局与交互，不对齐像素。

### 5.5 复用 coss 原语映射

| 需求 | coss 组件 | 备注 |
| :--- | :--- | :--- |
| Tab 切换 | `Tabs/TabsList/TabsTrigger/TabsContent`（`coss.tsx:533–624`） | 已用于 ModelsView |
| 卡片/分组 | `Card/CardHeader/CardTitle/CardDescription/CardContent` | — |
| 按钮 | `Button`（variants + loading + size） | 图标按钮用 `size="icon"` |
| 状态标签 | `Badge`（secondary/success/warning/outline/destructive） | 能力徽章复用 |
| 输入 | `Input` / `PasswordInput`（API Key）/ `Textarea`（headers JSON） | — |
| 下拉 | `Select`（原生 select 封装） | protocol/端点选择 |
| 开关 | `Switch` | 模型启用 |
| 弹窗 | `Modal` | 自定义模型/编辑/确认 |
| 空态 | `EmptyState` | 左栏/模型段 |
| 提示 | `TooltipHint` | 能力徽章/字段 hint |
| 模型选择 | `ModelPicker`（`coss.tsx:919`） | 任务路由；需要扩展：分组=source（现有 getEffectiveModelList 已按 endpoint 分组）、能力过滤、清空项 |
| 表单 | `SchemaForm`（`:1355`） | 可选：模型能力编辑可手写，不必上 SchemaForm |

### 5.6 关键交互细节（照抄清单）

1. **探测前自动保存**：点「获取模型列表」时若 source dirty → 先 PUT source，成功后探测；失败则不探测（AstrBot `useProviderSources.ts:610–618`）。
2. **探测结果合并显示**：已配置模型（catalog 中该 source 下全部条目）+ 可用候选（探测返回中未配置的）两段；搜索同时过滤两段（`:235–249`）。
3. **添加候选 = 写 manual 条目**：点 `+` → 打开模型配置弹窗预填能力（来自元数据/推断）→ 保存时 `PUT /api/models/catalog {uid, entry}`；如果用户希望「自动条目升级为可编辑」→ 保存后写 `overrides` 而不是 catalog（避免破坏 auto 语义）。**实现细节**：现有 catalog API 会把手动添加强制标 `manual:true`（`api-routes.ts:223–233`），不能用来「编辑 auto 条目」；因此候选添加若 uid 已存在，走「编辑 → 写 overrides」分支（前端判断 `entry.manual`）。见 §4.3 防覆盖矩阵。
4. **删除保护**：auto 条目行只显示「禁用」，不显示删除（AstrBot 所有模型都能删，因为它是显式 provider 条目；Kenshio 的 auto 条目是探测产物，删了下次探测又回来 → 用禁用代替删除，`overrides.enabled=false`）。
5. **删除 source 二次确认**：提示模型数量 + 角色引用数量；有引用时默认阻塞，勾选「级联删除并清空路由」才可提交。
6. **未保存离开保护**：切 Tab/关页面时若有脏标记 → Modal 确认（AstrBot 无此功能，Kenshio 现也无；作为增强，不做也行）。
7. **加载/禁用态**：探测按钮 loading + 行内测试按钮 loading（防止重复点击，AstrBot `testingProviders` 数组模式，`useProviderSources.ts:752–766`）。
8. **空态引导**：无 source → 引导「新增提供商源」；有 source 无模型 → 引导「获取模型列表 / 自定义模型」（对应 AstrBot `provider.json:156`「暂无已配置的模型，点击上方的『获取模型列表』添加」）。
9. **测试结果**：成功 `模型 X 测试通过，延迟 N ms`；失败展示上游 error（截断 200 字符）。
10. **键盘可达性**：所有行操作按钮 `aria-label`；对话框 Esc 关闭；Tab 焦点顺序（AstrBot 大量 `aria-label`，见 `ProviderSourcesPanel.vue:67/127`、`ProviderSourceDialog.vue:6/30/43`，照抄）。

### 5.7 响应式

- ≥1280px：三栏（左 300px 固定 + 右自适应）。
- 960–1280px：左 260px；模型行操作换行。
- <960px：左栏变为顶部下拉 + 新增/删除（AstrBot `ProviderSourcesPanel.vue:9–70` 的移动端模式）；右栏全宽。
- <640px：模型行纵向堆叠、保存按钮全宽（AstrBot CSS `:962–995` 响应式规则）。

---

## 6. 数据迁移与回滚

### 6.1 迁移内容（P1 实现，运行时自动执行，无需手工脚本）

在 `models-store.ts` 的首次读取处执行 `normalizeModelsStore()`（幂等）：

| 步骤 | 规则 | 失败处理 |
| :--- | :--- | :--- |
| M1 | `endpoints.json` 缺 `schemaVersion` → 视为 1 并写 2 | 写失败仅告警，不阻塞启动 |
| M2 | `endpoints.json` 缺 `roles`/`embedProfiles` → 补 `{}`/`{}`（现有 GET 已有默认，这里固化） | 同上 |
| M3 | `catalog` 条目 uid 与 `endpointId` 不一致 → 以 uid 为准修正 entry 内部字段（保留原始 `discoveredAt`） | 记录 `warn` 级日志（webui 侧走插件统一日志入口，禁止裸 `console.*`） |
| M4 | `manual` 非 boolean 或字符串 `"true"` → 规范化 boolean | 同上 |
| M5 | 孤儿条目（`endpointId` 不在 endpoints 中）→ **保留**（不删数据），标记 `orphan:true` 返回给前端提示 | 同上 |
| M6 | 每次写 JSON 前备份 `<file>.bak`（单份滚动） | 备份失败则中止写入（防丢数据） |
| M7 | 迁移后校验 roles/embedProfiles 引用：指向不存在 endpoint 的引用**不删除**（用户可能稍后恢复端点），只在 UI 标黄警告 | 不阻断 |

**不做的事**：不改写 uid、不重命名文件、不删除任何现有条目、不调整 `discoveredAt`。

### 6.2 回滚

| 层级 | 回滚方式 |
| :--- | :--- |
| 前端 | 重新部署上一版 `public/`（旧 `ModelsView` 仍兼容旧 API，因为旧接口全部保留） |
| 数据 | `data/*.json.bak` 覆盖回滚（P1 起每次写前备份）；新增 `schemaVersion/label/icon` 字段旧代码忽略 |
| 后端 | `models-routes.ts` 可整体删除（`api-routes.ts` 的调用点一行开关），旧 API 不受影响 |
| llm-router | 未改核心读取逻辑（只在 `normalizeEndpointsFileConfig` 加「保留未知顶层键」，属兼容增强） |

### 6.3 迁移测试（fixtures）

- `tests/fixtures/models/v1-endpoints-without-roles.json` → M1/M2。
- `tests/fixtures/models/catalog-orphan.json` → M5（保留 + 标记）。
- `tests/fixtures/models/catalog-manual-mixed.json` → discover 防覆盖（manual 保留、auto quirks 保留）。
- 幂等：`normalize ×2` 结果相等（deep equal）。
- 回滚：写 `source` 失败注入（模拟 rename 冲突）→ 三文件均未变（事务性）。

---

## 7. 分阶段任务清单

> 门禁：每阶段结束必须 `npm run check` 全绿；改 `web/` 的阶段额外 `npx tsc -p web/tsconfig.json && npm run build:ui`。

### P0 设计评审（本文件）

- 产出：本文档 + 需求确认（§8.3 的 A/B/C 必答，D/E/F 已给推荐默认）。
- 验收：lead/用户确认 Tab 集合、删除语义、API Key 策略（A/B/C）。
- 测试：无。

### P1 后端存储层 + source CRUD

| 项 | 内容 |
| :--- | :--- |
| 新增 | `src/plugins/webui/models-store.ts`：读写三文件、`normalizeModelsStore`（M1–M7）、串行写队列、原子写 + `.bak`、`resolveProviderView()`（source+catalog+override 合并）、uid/来源校验 |
| 新增 | `src/plugins/webui/models-routes.ts`：路由 #2/#3/#6/#7/#8（sources CRUD、providers 列表/详情） |
| 修改 | `src/plugins/webui/api-routes.ts`：`handleApiRequest` 内接线 `handleModelsRoutes`（放在现有 `/api/models` 分支前，未命中返回 false） |
| 修改 | `src/plugins/llm-router/catalog.ts`：`normalizeEndpointsFileConfig` 保留未知顶层字段（`schemaVersion/label/icon`） |
| 测试 | `tests/models-store.test.ts`（新）：迁移幂等/备份/串行写/rename 冲突回滚/delete 引用检查；扩展 `tests/webui.test.ts`：新路由鉴权 + 400/404/409 |
| 验收 | 旧 `GET /api/models` 形状不变；`PUT /endpoints` 测试仍绿；curl 可完成 source CRUD；rename 后 catalog/overrides/roles 引用全部迁移；删除有模型的 source 返回 409 |

### P2 模型发现 / 手动 / 启用 / 测试

| 项 | 内容 |
| :--- | :--- |
| 新增（路由） | #4 enabled、#5 test、#9 预览模型、#10 discover（带计数/prune） |
| 修改 | `src/plugins/llm-router/index.ts`：新增 `listSourceModels(sourceId)`（不落盘）与 `testModel(uid, opts)`；`refreshEndpointCatalog` 返回 `{added,updated}` 计数（保持旧返回兼容=保留原方法另加 `discoverSource`） |
| 测试 | `tests/models-discovery.test.ts`（新）：探测预览不落盘、discover 保留 manual/quirks、prune 只删 auto、测试成功/失败/超时、启用写 overrides、auto 条目拒删 |
| 验收 | UI 可「先预览后添加」；探测失败 502 且三文件不变；测试按钮返回 error/latency；`overrides.enabled=false` 后 `routing.ts` 拒绝该 uid |

### P3 任务路由 API + 会话隔离（会话隔离可后置）

| 项 | 内容 |
| :--- | :--- |
| 新增（路由） | #11/#12 roles 读写 |
| 修改 | `src/plugins/webui/models-store.ts`：roles/embedProfiles 校验与 read-modify-write |
| 可选 | 会话级模型切换：现有 `GovernanceRule.modelOverride` 已支持 chat；如需对齐 AstrBot 全角色，需扩展 `ext-session-rules` 消费 `embed_*`/`vision`——**需用户确认是否本期做**（§8.3） |
| 测试 | `tests/models-roles.test.ts`（新）：7 角色读写、非法角色/参数拒绝、保存 roles 不动 endpoints、旧整表 PUT 与新 roles PUT 交替不丢数据 |
| 验收 | `PUT /roles` 后 `endpoints.endpoints` 数组逐字节不变；`GET /api/models` 的 roles 反映最新；坏引用标黄提示 |

### P4 前端 AstrBot 观感工作台（对话 + 模型库）

| 项 | 内容 |
| :--- | :--- |
| 新增 | `web/src/views/models/` 下 9 个组件/hook（§5.2）；`web/src/views/ModelsView.tsx` 改为 re-export |
| 修改 | `web/src/types.ts`：新增 `ProviderView/SourceInput/RoleUpdatePayload` 等类型（与后端响应一致） |
| 修改 | `web/src/App.tsx`：`loadModels` 仍拉 `GET /api/models`（可顺带拉 `/providers`），导航文案保持「模型提供商」 |
| 测试/验收 | `npm run build:ui`；手工路径：新增 source → 填 key → 保存 → 探测 → 添加模型 → 启用/禁用 → 测试 → 编辑 → 删除；刷新后状态保留；窄屏布局正确 |
| 单测 | 可选：`format.ts` 纯函数（能力徽章/上下文格式化）用 vitest（web 侧无测试基建，优先级低） |

### P5 任务路由 Tab + 向量引擎整合 + 模型库增强

| 项 | 内容 |
| :--- | :--- |
| 新增 | `TaskRoutingPanel.tsx`、`EmbeddingPanel.tsx`（迁移现有表单）、`ModelCatalogPanel.tsx`（迁移 + 测试/启用入口） |
| 修改 | `coss.tsx` 的 `ModelPicker`：①分组已有；②增加「清空/默认」项（AstrBot `allowEmpty` 语义）；③能力过滤沿用 filter；④增加「按 source 过滤」下拉（AstrBot `ProviderSelectMenu.vue:33–84`），用于 7 角色选择器 |
| 验收 | 7 角色可仅用新 UI 配置完整；embed profile 三个预设不回归；模型库可对 auto 模型禁用/测试、对 manual 模型删除 |

### P6 迁移演练 / 回滚 / 文档 / 门禁

| 项 | 内容 |
| :--- | :--- |
| 迁移 | 用真实 `data/` 副本跑 M1–M7；断言 catalog 111 条一条不丢、roles 原样、discover 后 manual/quirks 保留 |
| 回滚 | 模拟 rename 冲突/写失败：三文件内容 md5 不变；旧 `PUT /endpoints` 仍可用 |
| 文档 | 更新 `ARCHITECTURE.md` §12（WebUI）与 `docs/architecture/webui.md`（若涉及模块树，需按 AGENTS.md §1.2 同步）；`PLUGINS.md` 仅在新增插件时更新（本方案无新插件） |
| 门禁 | `npm run check` + `npx tsc -p web/tsconfig.json` + `npm run build:ui` 全绿；`tests/webui.test.ts` 旧用例不改断言 |
| 清理 | 移除 legacy 整表 PUT 在前端的调用（保留后端）；旧 `ENDPOINT_PRESETS` 迁入 `providerTemplates.ts` |

---

## 8. 风险 / 不照抄项 / 需用户确认

### 8.1 风险清单

| # | 风险 | 等级 | 缓解 |
| :--- | :--- | :--- | :--- |
| R1 | 新旧 API 混用导致写覆盖（整表 PUT endpoints vs 细粒度 source PUT） | 高 | P4 一次性切换前端；旧接口只在测试/脚本用；store 层串行化 + 写前 `readFileSignature` 校验版本号（可选乐观锁 `If-Match`） |
| R2 | source 改名迁移破坏 uid 引用（roles/embedProfiles/overrides） | 高 | 事务性：先在内存构造三文件新内容 → 冲突则 409 不动盘 → 全部写成功才算成功；备份 `.bak`；单测覆盖 |
| R3 | 自动探测被人工操作覆盖 | 高 | §4.3.3 防覆盖矩阵 + §4.4 三层测试；overrides 永远最后合并 |
| R4 | 删除 source 后角色路由指向不存在模型（运行期 `NoModelConfiguredError`/候选失败） | 中 | 删除默认 409 + 级联时清空引用 + UI 标黄；`resolveRoleCandidates` 对未知 endpoint 返回错误但不崩溃（`routing.ts` 已有 throw 路径） |
| R5 | 模型可用性测试对外产生费用/被滥用 | 中 | 仅登录管理员可用；POST 需 JSON content-type；默认超时 10s；响应含 error；不自动批量测试（AstrBot 有 `reachability_check` 开关，Kenshio 不做自动） |
| R6 | API Key 泄漏（GET 明文 / 日志 / 备份） | 中高 | §8.3 C 决策；日志只打印 uid 与状态；`.bak` 与 data 同权限（现状） |
| R7 | `normalizeEndpointsFileConfig` 丢未知字段（热重载吞 `schemaVersion`） | 中 | P1 修改为保留；单测覆盖 |
| R8 | 前端拆文件期间 `App.tsx` lazy import 断裂 | 低 | `ModelsView.tsx` 保留 re-export 过渡 |
| R9 | AstrBot 观感差异导致验收争议（圆角/颜色/字号） | 低 | 只在布局与交互对齐，文档明确「不照抄像素」 |
| R10 | 迁移后 catalog 体积（探测条目多） | 低 | 现有 111 条无压力；prune 需显式触发 |

### 8.2 明确「不照抄」项

| AstrBot 特性 | 不照抄原因 |
| :--- | :--- |
| Vue3 + Vuetify + `AstrBotConfig` schema 渲染引擎（709 行，依赖 `CONFIG_METADATA_2` + i18n key 体系） | Kenshio 是 React + coss；字段少而固定，手写表单更可控，引入 schema 引擎会复制一套元数据体系到 TypeScript 侧（与 §1.2 上下文节流铁律冲突） |
| legacy 平铺 provider 双轨（stt/tts/decision/embedding/rerank 不走 source/model） | AstrBot 历史包袱；Kenshio 无历史数据，统一两层模型更简单 |
| sponsor/赞助商分组 + logo CDN（lobehub/simple-icons）+ `providerUtils.js` 图标表 | 商业合作与外部 CDN 依赖；Kenshio 用本地内联 SVG/首字母块，避免运行时外链 |
| `key: string[]` 多 key 轮询 | Kenshio 端点单 key；多 key 会牵动 driver（`openai-driver.ts` 等）与脱敏逻辑，本期不做 |
| `total_timeout`/`max_concurrency`/`probability_tolerance`（decision 专属） | Kenshio judge 是普通 chat 调用（`llm-router/index.ts:336`），无决策服务端 |
| `provider_pool` 白名单 | 无消费方（`default.py:143` 唯一出现），Kenshio 用显式角色路由 |
| `/api/config/provider/*` legacy 别名（`providers.py:417–592`） | Kenshio 无旧版 dashboard 客户端 |
| models.dev 元数据在线拉取 | 可选增强；Kenshio 本地名称推断（`inferModelCatalogEntry`）已覆盖主流量模型，离线可用性更好 |
| 「空=第一个模型」隐式默认（`default.py:3599` hint） | Kenshio 空=未配置（`NoModelConfiguredError`），显式失败更利于排障；保留 Kenshio 语义 |
| 会话隔离 UI 开关（`provider.json:77–83` 有文案无实现） | AstrBot 自身未实现；Kenshio 走治理规则，不做假开关 |

### 8.3 需用户确认的差异（实施前必须回答）

| # | 问题 | 选项 | 推荐 |
| :--- | :--- | :--- | :--- |
| A | Provider 类型 tabs 集合 | ①4 tabs 按能力裁剪（对话/嵌入/任务路由/模型库）②6 tabs 照抄 AstrBot（STT/TTS/Rerank 只读占位）③6 tabs 但 STT/TTS/Rerank 隐藏 | **①**（无消费链路的功能不做假 UI） |
| B | 删除 provider source 语义 | ①默认拒绝、需 `cascade=true` 才级联删模型并清空角色引用（推荐）②照抄 AstrBot 直接级联 | **①** |
| C | `GET /api/models` 的 `apiKey` 是否脱敏 | ①脱敏（`***`/哨兵，PUT 缺省保留原值）②保持明文（当前行为） | **①**（安全），但会改前端与既有 API 形状 |
| D | 会话级模型切换范围 | ①仅保留现有治理规则 chat 覆盖（不做新 UI）②新增「每会话 7 角色覆盖」③新增 WebChat 头部模型菜单（对齐 AstrBot） | **①** 本期；②③ 下一批 |
| E | 是否实现「探测预览→点选添加」 | ①实现（G8，更贴 AstrBot）②沿用「探测即落盘」 | **①** |
| F | 模型可用性测试是否默认开放 | ①每次手动点按（推荐）②不做 | **①** |

---

## 附录 A：行号索引（实现时快速跳转）

### AstrBot

| 主题 | 位置 |
| :--- | :--- |
| 页面骨架 / tabs / 三栏 | `dashboard/src/views/ProviderPage.vue:1–327`、CSS `:738–1017`（workbench `:818–845`、容器查询 `:962–995`） |
| 新增 source 对话框 | `dashboard/src/components/provider/ProviderSourceDialog.vue:1–206`（分组逻辑 `:161–201`） |
| 左栏列表 | `dashboard/src/components/provider/ProviderSourcesPanel.vue:1–243`（列表 `:88–133`、事件 `:199–203`） |
| 模型面板 | `dashboard/src/components/provider/ProviderModelsPanel.vue:1–411`（工具栏 `:9–43`、已配置 `:45–169`、可用 `:171–261`、徽章 `:349–407`） |
| 模型编辑弹窗 | `dashboard/src/composables/useProviderModelConfigDialog.ts:54–154` |
| 页面状态机 | `dashboard/src/composables/useProviderSources.ts`（类型 tabs `:90–97`、模板选择 `:100–137`、探测 `:610–642`、buildModel `:644–682`、测试 `:751–767`、load `:773–791`） |
| 会话选择 | `dashboard/src/composables/useProviderModelSelection.ts:1–46`；`dashboard/src/components/shared/ProviderSelectMenu.vue:1–1320`（列表 `:154–351`、编辑抽屉 `:400–456`、加载 `:690–719`） |
| 后端 API | `astrbot/dashboard/api/providers.py:90–414`（新）、`:417–592`（legacy） |
| 后端实现 | `astrbot/dashboard/services/config_service.py:1552–2048`（schema `:1581–1618`、upsert `:1631–1660`、delete `:1662–1670`、模型发现 `:1708–1748`、列表 `:1853–1894`、测试 `:1983–2002`、rename 迁移 `:2031–2041`） |
| 配置默认/templates/schema | `astrbot/core/config/default.py:93–227`（DEFAULT_CONFIG）、`:1304–2187`（config_template）、`:2188–3099`（provider item schema；关键字段 `id:2956`、`key:2974`、`api_base:2980`、`model:2989`、`max_context_tokens:2994`、`modalities:2312`、`custom_headers:2321`、`custom_extra_body:2332`） |
| 任务路由字段 | `default.py:3595–3658`、`:4240–4247`、`:4811–4819`；渲染 `dashboard/src/components/shared/ConfigItemRenderer.vue:19–39` |
| models.dev 元数据 | `astrbot/core/utils/llm_metadata.py:1–84`；启动 `astrbot/core/core_lifecycle.py:295` |
| 配置版本迁移 | `astrbot/core/utils/migra_helper.py:34–50`、`:170–300` |
| 会话级 provider 切换 | `astrbot/core/provider/manager.py:160–187`；`astrbot/builtin_stars/builtin_commands/commands/provider.py` |
| API 前缀/路由挂载 | `astrbot/dashboard/api/router.py:34`（`API_V1_PREFIX`）、`:37–97`（`build_api_router`） |
| 请求 schema | `astrbot/dashboard/schemas.py:497–554`（`ProviderSourceRequest`/`ProviderConfigRequest`）、`:170–176`（`ChatThreadMessageRequest.selected_provider/model`） |

### Kenshio

| 主题 | 位置 |
| :--- | :--- |
| 7 角色定义 | `src/contracts.ts:141–149`；`web/src/types.ts:1–18` |
| 角色路由解析 | `src/plugins/llm-router/routing.ts:80–124` |
| 存储类型 | `src/plugins/llm-router/catalog.ts:7–61` |
| 能力推断 | `src/plugins/llm-router/catalog.ts:77–135` |
| L3 自愈 | `src/plugins/llm-router/catalog.ts:146–235`；`src/plugins/llm-router/routing.ts:230–248` |
| 探测落盘 | `src/plugins/llm-router/index.ts:211–246` |
| 模型配置 API | `src/plugins/webui/api-routes.ts:459–471`（GET）、`:474–578`（catalog）、`:579–601`（endpoints）、`:605–623`（discover） |
| overrides API | `src/plugins/webui/console-routes.ts:467–482` |
| 会话级覆盖 | `src/contracts.ts:363–378`；`plugins/ext-session-rules.ts:41–43` |
| 前端页面 | `web/src/views/ModelsView.tsx`（状态 `:401–440`、Tab `:1147–1174`、端点 Tab `:1176–1419`、角色 Tab `:1421–1708`、向量 Tab `:1710–2110`、模型库 Tab `:2112–2420+`；处理函数 `:645–1083`） |
| 前端类型 | `web/src/types.ts:124–203` |
| 导航入口 | `web/src/App.tsx:139–147`（导航）、`:2401–2408`（模型页懒加载） |
| UI 原语 | `web/src/components/ui/coss.tsx`（`ModelPicker:919`、`Tabs:533`、`Modal:451`、`SchemaForm:1355`） |
| 测试基线 | `tests/models-catalog.test.ts`、`tests/webui.test.ts:1142/1683`、`tests/llm-router.test.ts`；规划新增 `tests/models-store.test.ts`、`tests/models-discovery.test.ts`、`tests/models-roles.test.ts` |

## 附录 B：实施相关命令

```bash
# 后端全量门禁（每阶段结束）
npm run check

# 前端类型 + 构建（改 web/ 时）
npx tsc -p web/tsconfig.json && npm run build:ui

# 只跑相关测试
npx vitest run tests/models-store.test.ts tests/models-catalog.test.ts tests/webui.test.ts

# 本地手工验收：启动后访问控制台 → 模型提供商
npm start
```

---

*本文档为只读研究产出；除本文与 `docs/README.md` 索引行外未修改任何文件。*

---

## 附录 3：落地与审计修复记录（2026-11-23）

已实施：P1 存储/迁移 + source CRUD（`models-store.ts`）、P2 发现/启用/可用性测试/手动模型保护、P3 角色/embedProfiles API（15 条路由，`models-routes.ts`）、P4–P6 AstrBot 式 React 工作台（`web/src/views/models/`，左列表右详情 / 模型面板 / 任务路由 / 模型库覆盖）。

审计修复（本轮）：
- **P0 catalog 覆盖**：`llm-router.reloadCatalogFromDisk()` + `persistCatalog(entries)` 改为磁盘 read-merge-write；models-store 写后刷新；真实 LlmRouter 集成测试覆盖「manual→400 heal→仍在且 quirk 生效」。
- **密钥面**：新 sources、legacy `/api/models`、配置中心 endpoints.json 的 apiKey 与敏感 headers 统一哨兵/打码；PUT 哨兵保留旧值，无旧值哨兵拒绝落盘。
- **健壮性**：畸形 JSON→400；损坏的 endpoints/catalog/overrides 读取→500 且写操作拒绝覆盖；embed 单模型测试返回 400 `ERR_EMBED_TEST_UNSUPPORTED`（不再假 available）。
- **一致性**：配置中心保存插件参数后 App 刷新插件状态；`plugin-configs.json` 整表 PUT 后 pluginManager 重载内存；前端 overrides 保存改为增量合并 + 冲突提示；Tabs 切页签草稿保留。

已知剩余（P2，未在本轮修）：discover 不校验异常 modelId、deleteModel/prune 不提示 roles 引用、cascade 后空 role/embedProfile、GET sources 触发迁移写盘、多文件事务非崩溃原子、跨写方竞态（旧整表 PUT）、前端若干删除确认/参数联动细节、admin outbound 无限流/错误回显上游 body、文档-实现少量字段差异。详见审计记录（/tmp 报告与 HANDOFF）。
