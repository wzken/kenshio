export const TTS_PROVIDERS = {
  openai_compatible: {
    label: 'OpenAI 兼容',
    path: '/audio/speech',
    example: 'https://api.openai.com/v1',
    description: '填写兼容服务的 API 根地址和模型。可以直接填写预设音色，也可以登记网关提供的克隆音色 ID。',
    defaultModel: 'tts-1',
    defaultVoice: 'alloy',
  },
  siliconflow: {
    label: '硅基流动 SiliconFlow',
    path: '/audio/speech',
    example: 'https://api.siliconflow.cn/v1',
    description: '填写 API 密钥和支持语音克隆的模型。保存后可上传参考音频，也可从云端同步已有音色。',
    defaultModel: 'FunAudioLLM/CosyVoice2-0.5B',
    defaultVoice: '',
  },
  gpt_sovits: {
    label: '自建 GPT-SoVITS',
    path: '/tts',
    example: 'http://127.0.0.1:9880',
    description: '使用 api_v2.py 启动的服务。上传参考音频、填好准确台词及语种，再从音色库设为当前音色。',
    defaultModel: '',
    defaultVoice: '',
  },
  fish_speech: {
    label: 'Fish Speech / Fish Audio',
    path: '/v1/tts',
    example: 'https://api.fish.audio',
    description: 'Fish Audio 填写云端参考音色 ID。自建服务可上传参考音频，服务需支持 JSON 请求中的 Base64 参考音频及台词。',
    defaultModel: '',
    defaultVoice: '',
  },
  custom_clone: {
    label: '自定义 OpenAI 兼容克隆',
    path: '/audio/speech',
    example: 'https://api.example.com/v1',
    description: '填写 CosyVoice、F5-TTS 等 OpenAI 兼容网关的地址和模型，再登记网关已创建的音色 ID。',
    defaultModel: 'tts-1',
    defaultVoice: '',
  },
  edge_http: {
    label: 'Edge 语音网关',
    path: '/tts',
    example: 'http://127.0.0.1:8080',
    description: '填写 Edge 语音网关的地址和音色名称，例如 zh-CN-XiaoxiaoNeural。',
    defaultModel: '',
    defaultVoice: 'zh-CN-XiaoxiaoNeural',
  },
} as const;

export type TtsProvider = keyof typeof TTS_PROVIDERS;

export interface VoiceProfile {
  id: string;
  name: string;
  provider: TtsProvider;
  voiceId?: string;
  localAudioFile?: string;
  promptText?: string;
  promptLang?: string;
  textLang?: string;
  createdAt: string;
  lastPreviewAt?: string;
  note?: string;
}

export const TTS_LANGUAGES = [
  ['zh', '中文'],
  ['en', '英语'],
  ['ja', '日语'],
  ['yue', '粤语'],
  ['ko', '韩语'],
  ['auto', '自动识别'],
] as const;
