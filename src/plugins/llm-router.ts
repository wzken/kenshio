export {
  apply,
  inject,
  LlmRouterService,
  name,
  NO_MODEL_CONFIGURED_CODE,
  NoModelConfiguredError,
  schema,
  type LlmRouterConfig,
} from './llm-router/index.ts';
export {
  buildSanitizedOpenAiMessages,
  DEFAULT_MAX_IMAGE_BYTES,
  type ImageResizerFn,
  type OpenAiWireMessage,
} from './llm-router/sanitize.ts';
export {
  checkMultimodalEmbedCompatibility,
  formatMultimodalEmbedInput,
  isEmbeddingGemmaModel,
  type MultimodalEmbedCompatibility,
} from './llm-router/embed.ts';
export { detectQuirkFrom400 } from './llm-router/catalog.ts';
export type {
  EndpointConfig,
  EndpointProtocol,
  EndpointsFileConfig,
  ModelCapabilities,
  ModelCatalogEntry,
  ModelOverrideEntry,
  ModelQuirks,
  RoleRouteConfig,
} from './llm-router/catalog.ts';

export {
  ASR_NOT_CONFIGURED_CODE,
  AsrNotConfiguredError,
  AsrProtocolError,
  AsrTimeoutError,
  DEFAULT_ASR_TIMEOUT_MS,
  MAX_ASR_AUDIO_BYTES,
  buildTranscriptionFormData,
  callOpenAiTranscribe,
  transcribeWithFallback,
} from './llm-router/asr.ts';
