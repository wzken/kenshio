# 接入大模型服务商

Kenshio 原生支持 **OpenAI 兼容**（含 DeepSeek、通义千问、智谱 GLM、Moonshot、中转聚合与本地 `llama.cpp`）、**Anthropic**、**Google Gemini** 与 **Ollama** 四大协议，并具备运行时 400 Quirks 自动自愈能力。

## 一、通用接入 4 步流程

1. 打开 WebUI，点击左侧 **「模型与路由」** → **「提供商与模型」**，点击 **「新增提供商」**。
2. 选择协议类型（大多数国产模型与中转网关选 **OpenAI 兼容**），填入 **API Base URL** 与 **API Key** 并保存。
3. 点击该提供商右侧的 **「探测模型」**，在拉取到的模型列表中勾选需要启用的模型（如遇上游不提供 `/models` 接口，可点 **「手动添加模型」** 直接填模型 ID）。
   - 列表中会直接用图标标出每个模型的 **视觉**、**工具调用** 与 **深度思考** 能力，也可以点击铅笔图标微调能力覆盖或默认参数。
4. 切换到 **「任务路由」** 页签，将已启用的模型绑定到 **「主力对话」** 及其他可选角色，点击保存即生效。

## 二、以 DeepSeek 为例（完整实操）

1. 登录 [DeepSeek 开放平台](https://platform.deepseek.com/)，在左侧 **API Keys** 创建密钥并复制。
2. 在 Kenshio **「模型与路由 → 新增提供商」** 填写：
   - **ID / 名称**：`deepseek`
   - **协议**：`openai`（OpenAI 兼容）
   - **Base URL**：`https://api.deepseek.com/v1`
   - **API Key**：粘贴你的 `sk-...` 密钥
3. 保存后点击 **「探测模型」**，勾选启用：
   - `deepseek-chat`（日常对话与工具调用，速度快、支持前缀缓存）
   - `deepseek-reasoner`（复杂推理与规划）
4. 切到 **「任务路由」**：
   - **主力对话（`chat`）**：选 `deepseek/deepseek-chat`
   - **记忆整理（`distill`）**：选 `deepseek/deepseek-chat`
   - 可先点击模型行的闪电图标测试单模型连通性，再打开 **「聊天」** 发送第一条消息。

## 三、主流服务商参数速查

| 服务商 | 推荐协议 | Base URL 示例 | 备注 |
| :--- | :--- | :--- | :--- |
| **DeepSeek** | `openai` | `https://api.deepseek.com/v1` | 原生高缓存命中，适合主力与整理 |
| **OpenAI 官方** | `openai` | `https://api.openai.com/v1` | 支持多模态与严格工具调用 |
| **Anthropic Claude** | `anthropic` | `https://api.anthropic.com` | Kenshio 自动对 Segment 1/2 注入 `cache_control` 断点 |
| **Google Gemini** | `gemini` | `https://generativelanguage.googleapis.com` | 支持原生多模态与长上下文 |
| **本地 Ollama** | `ollama` | `http://127.0.0.1:11434` | 无需 API Key，Docker 部署时填宿主机可达地址 |
| **通义 / 智谱 / Kimi / 中转站** | `openai` | 厂商提供的 `/v1` 地址 | 若报 `temperature` / `top_p` 400 错误，路由器会自动降级重试 |

## 四、8 种任务角色与省钱搭配建议

Kenshio 将不同场景解耦为 8 个独立角色，你可以给每个角色配置 **主模型 + 备选降级链**：

| 任务角色 | 必填 | 作用 | 推荐搭配 |
| :--- | :---: | :--- | :--- |
| **主力对话（`chat`）** | 是 | 群聊与私聊主要回复、工具调度 | 高性价比强工具模型（如 DeepSeek / Claude / GPT / Gemini） |
| **视觉多模态（`vision`）** | 否 | 看图聊天、入站图片与表情包理解 | 便宜的视觉模型（如 Gemini Flash / Qwen-VL / GPT-4o-mini） |
| **语音转文字（`asr`）** | 否 | 语音消息自动转写为文本 | Whisper / 兼容 ASR 端点 |
| **记忆整理（`distill`）** | 否 | 后台提炼长期事实与图谱关联 | 极低价快速模型（如 DeepSeek Chat / Flash） |
| **意图判断（`judge`）** | 否 | 主动插话与群聊价值判断 | 低价快速模型或专用决策模型 |
| **代码与分析（`coding`）** | 否 | 沙箱脚本编写与复杂数据分析 | 强代码模型 |
| **文本向量（`embed_text`）** | 否 | 记忆与知识库语义召回 | 默认直接用内置 `bge-m3` 引擎，零 API 成本 |
| **视觉向量（`embed_vision`）** | 否 | 图片与表情包以图搜图 | 可选多模态向量模型 |

> **零成本起步**：只配一个 **主力对话** 模型即可跑通全部核心对话；文本检索默认走本地 SQLite FTS5 + 内置向量引擎，无需额外购买 Embedding 服务。
