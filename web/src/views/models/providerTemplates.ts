import type { ProviderTemplate } from './types';

/**
 * 新增提供商源的模板目录（替代旧 `ENDPOINT_PRESETS`）。
 *
 * 只做「协议 + 地址 + 建议 ID」的预填，不写任何配置：用户选中模板后仍要在右栏
 * 填 API Key 并点保存，因此模板本身不含密钥、也不访问网络。
 */
export const PROVIDER_TEMPLATE_GROUPS: string[] = [
  '常用官方服务',
  'OpenAI 兼容聚合与云服务',
  '本地部署',
  '自定义',
];

export const PROVIDER_TEMPLATES: ProviderTemplate[] = [
  {
    key: 'openai',
    label: 'OpenAI 官方',
    group: '常用官方服务',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    hint: 'GPT / o 系列推理模型',
    initialId: 'openai',
  },
  {
    key: 'anthropic',
    label: 'Anthropic Claude',
    group: '常用官方服务',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    hint: 'Claude Sonnet / Opus',
    initialId: 'anthropic',
  },
  {
    key: 'gemini',
    label: 'Google Gemini',
    group: '常用官方服务',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    hint: 'Gemini Pro / Flash',
    initialId: 'gemini',
  },
  {
    key: 'deepseek',
    label: 'DeepSeek',
    group: '常用官方服务',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    hint: 'DeepSeek Chat / Reasoner',
    initialId: 'deepseek',
  },
  {
    key: 'moonshot',
    label: 'Moonshot Kimi',
    group: '常用官方服务',
    protocol: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    hint: 'Kimi 长上下文模型',
    initialId: 'moonshot',
  },
  {
    key: 'zhipu',
    label: '智谱 GLM',
    group: '常用官方服务',
    protocol: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    hint: 'GLM 系列',
    initialId: 'zhipu',
  },
  {
    key: 'dashscope',
    label: '阿里通义千问',
    group: '常用官方服务',
    protocol: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    hint: 'Qwen 系列',
    initialId: 'dashscope',
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    group: 'OpenAI 兼容聚合与云服务',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    hint: '聚合多家模型，可配自定义请求头',
    initialId: 'openrouter',
  },
  {
    key: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    group: 'OpenAI 兼容聚合与云服务',
    protocol: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    hint: '托管开源模型与向量模型',
    initialId: 'siliconflow',
  },
  {
    key: 'groq',
    label: 'Groq',
    group: 'OpenAI 兼容聚合与云服务',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    hint: '低延迟推理加速',
    initialId: 'groq',
  },
  {
    key: 'together',
    label: 'Together AI',
    group: 'OpenAI 兼容聚合与云服务',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    hint: '开源模型托管',
    initialId: 'together',
  },
  {
    key: 'ollama',
    label: 'Ollama 本地',
    group: '本地部署',
    protocol: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    hint: '本地推理，免 Key',
    initialId: 'ollama',
  },
  {
    key: 'llamacpp',
    label: 'llama.cpp 本地',
    group: '本地部署',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8080/v1',
    hint: 'OpenAI 兼容本地服务',
    initialId: 'llamacpp',
  },
  {
    key: 'lmstudio',
    label: 'LM Studio 本地',
    group: '本地部署',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    hint: '桌面端本地推理',
    initialId: 'lmstudio',
  },
  {
    key: 'vllm',
    label: 'vLLM 自建服务',
    group: '本地部署',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    hint: '自建高吞吐推理服务',
    initialId: 'vllm',
  },
  {
    key: 'custom',
    label: '自定义 OpenAI 兼容服务',
    group: '自定义',
    protocol: 'openai',
    baseUrl: 'https://example.com/v1',
    hint: '任何兼容 OpenAI 接口的网关或代理',
    initialId: 'custom',
  },
];

export function templatesInGroup(group: string): ProviderTemplate[] {
  return PROVIDER_TEMPLATES.filter((template) => template.group === group);
}
