import type { EmbedProfile, ModelCallParams, ModelTaskRole } from '../../../contracts.ts';
import {
  MODEL_CAPABILITY_KEYS,
  ModelStoreError,
  normalizeModelCallParams,
  normalizeModelCapabilities,
  normalizeModelQuirks,
  parseModelCallParams,
  parseModelCapabilities,
  parseModelOverride,
  parseModelQuirks,
  splitModelUid,
  type ModelCapabilities,
  type ModelQuirks,
  type RoleRouteConfig,
} from '../../llm-router/catalog.ts';

export type Obj = Record<string, unknown>;
export type StoreFile = 'endpoints.json' | 'model-catalog.json';
export type FileWrite = { name: StoreFile; value: unknown };

export const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const SOURCE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
export const MAX_SOURCE_ID_LENGTH = 64;
export const MAX_MODEL_UID_LENGTH = 512;
export const CAPABILITY_KEYS = MODEL_CAPABILITY_KEYS;
export const PROTOCOLS = ['openai', 'gemini', 'anthropic', 'ollama', 'builtin'] as const;
export const USER_PROTOCOLS = ['openai', 'gemini', 'anthropic', 'ollama'] as const;

export const MODEL_TASK_ROLES = [
  'chat',
  'vision',
  'asr',
  'distill',
  'judge',
  'coding',
  'embed_text',
  'embed_vision',
] as const satisfies readonly ModelTaskRole[];

export const capabilities = normalizeModelCapabilities;
export const quirks = normalizeModelQuirks;
export const callParams = normalizeModelCallParams;
export const parseCapabilities = parseModelCapabilities;
export const parseQuirks = parseModelQuirks;
export const parseParams = parseModelCallParams;
export const parseOverride = parseModelOverride;

export const plain = (value: unknown): value is Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const has = (value: Obj, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);
export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export interface ModelMetadataView {
  contextLength?: number;
  maxOutputTokens?: number;
  supportedParameters?: string[];
  reasoningLevels?: string[];
  modalities?: string[];
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function metadataStrings(value: unknown, lowercase = false): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const normalized = lowercase ? trimmed.toLowerCase() : trimmed;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/** 把 catalog 内部的 contextWindow 映射为 API 的 contextLength，并只暴露合法元数据。 */
export function modelMetadataView(entry: Obj): ModelMetadataView {
  const contextLength = positiveInteger(entry.contextWindow);
  const maxOutputTokens = positiveInteger(entry.maxOutputTokens);
  const supportedParameters = metadataStrings(entry.supportedParameters);
  const reasoningLevels = metadataStrings(entry.reasoningLevels);
  const modalities = metadataStrings(entry.modalities, true);
  return {
    ...(contextLength !== undefined ? { contextLength } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(supportedParameters !== undefined ? { supportedParameters } : {}),
    ...(reasoningLevels !== undefined ? { reasoningLevels } : {}),
    ...(modalities !== undefined ? { modalities } : {}),
  };
}

export function fail(status: number, message: string, details?: Obj): never {
  throw new ModelStoreError(status, message, details);
}

export function objectMap(raw: unknown): Record<string, Obj> {
  const out: Record<string, Obj> = {};
  if (!plain(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!RESERVED_KEYS.has(key) && plain(value)) out[key] = value;
  }
  return out;
}

export function uidList(raw: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const uid = item.trim();
    if (uid && !out.includes(uid)) out.push(uid);
  }
  return out;
}

export function endpointOfUid(uid: string): string | undefined {
  return splitModelUid(uid)?.endpointId;
}

export interface ModelsStoreLogger {
  warn(message: string): void;
}

export interface ProviderSourceView {
  id: string;
  protocol: string;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  enabled: boolean;
  label?: string;
  icon?: string;
  modelCount: number;
}

export interface ProviderView extends ModelMetadataView {
  uid: string;
  id: string;
  sourceId: string;
  model: string;
  protocol: string;
  baseUrl: string;
  enable: boolean;
  sourceEnabled: boolean;
  effectiveEnabled: boolean;
  manual: boolean;
  capabilities: ModelCapabilities;
  effectiveCapabilities: ModelCapabilities;
  quirks: ModelQuirks;
  defaultParams?: ModelCallParams;
  discoveredAt?: string;
  capabilitySource: 'auto' | 'manual' | 'override';
  orphan: boolean;
  roleRefs: string[];
  sourceLabel?: string;
}

export interface ProviderModelView extends ModelMetadataView {
  uid: string;
  id: string;
  sourceId: string;
  model: string;
  manual: boolean;
  configured: boolean;
  capabilities: ModelCapabilities;
  quirks: ModelQuirks;
  discoveredAt?: string;
}

export interface RoleReferenceWarning {
  scope: 'role' | 'embedProfile';
  role?: ModelTaskRole;
  profile?: 'text' | 'vision';
  field: 'primary' | 'fallback' | 'modelUid';
  uid: string;
  reason: string;
}

export interface RolesSnapshot {
  roles: Record<string, RoleRouteConfig>;
  embedProfiles: Record<string, EmbedProfile>;
  warnings: RoleReferenceWarning[];
}

export interface NormalizeModelsResult {
  changed: boolean;
  changedFiles: StoreFile[];
  orphanUids: string[];
  warnings: string[];
}
