import path from 'node:path';
import type { Context, PluginConfigSchema } from './contracts.ts';
import { mountPluginProfile, type MountedProfilePlugins, type PluginProfileEntry, type ReadSavedPluginConfig } from './plugin-profile.ts';
import * as lifecycle from './plugins/lifecycle.ts';
import * as logging from './plugins/logging/index.ts';
import * as approval from './plugins/approval/index.ts';
import * as auth from './plugins/auth.ts';
import * as storage from './plugins/storage-sqlite/index.ts';
import * as llm from './plugins/llm-router/index.ts';
import * as embed from './plugins/embed-builtin.ts';
import * as pipeline from './engine/pipeline.ts';
import * as localSandbox from './plugins/local-sandbox.ts';

export type FoundationProfileEntry = PluginProfileEntry;

export interface FoundationProfileOptions {
  dataDir: string;
  safeMode: boolean;
  registerSignalHandlers: boolean;
  httpProxy?: string;
  noProxy?: string[];
  savedConfig?: ReadSavedPluginConfig;
}

export function defaultFoundationProfile(options: FoundationProfileOptions): readonly FoundationProfileEntry[] {
  const { dataDir, safeMode, registerSignalHandlers, httpProxy, noProxy } = options;
  const saved = (plugin: { name: string; schema: PluginConfigSchema }) => options.savedConfig?.(plugin.name, plugin.schema) ?? {};
  return [
    { plugin: lifecycle, config: { dataDir, safeMode, registerSignalHandlers }, services: ['lifecycle'] },
    {
      plugin: logging, config: { ...saved(logging), dataDir }, services: ['logs'],
      hotReload: (ctx, config) => ctx.logs.updateConfig?.(config),
    },
    {
      plugin: approval, config: saved(approval), services: ['approval'],
      hotReload: (ctx, config) => ctx.approval.updateConfig?.(config),
    },
    { plugin: auth, config: { adminsPath: path.join(dataDir, 'admins.json') }, services: ['auth'] },
    { plugin: storage, config: { ...saved(storage), dataDir }, services: ['storage'] },
    {
      plugin: llm, config: { ...saved(llm), dataDir, httpProxy, noProxy }, services: ['llm'],
      hotReload: (ctx, config) => ctx.llm.updateConfig?.(config),
    },
    { plugin: embed, config: { ...saved(embed), dataDir }, services: [] },
    {
      plugin: pipeline, config: saved(pipeline), services: ['pipeline'],
      hotReload: (ctx, config) => ctx.pipeline.updateConfig?.(config),
    },
    ...(process.platform === 'linux' && process.env.KENSHIO_LOCAL_SANDBOX === '1'
      ? [{ plugin: localSandbox, config: { dataDir }, services: ['localSandbox'] }]
      : []),
  ];
}

const REQUIRED_SERVICES = ['lifecycle', 'logs', 'approval', 'auth', 'storage', 'llm', 'pipeline'] as const;

export function mountFoundationProfile(ctx: Context, profile: readonly FoundationProfileEntry[], mounted: MountedProfilePlugins): Promise<void> {
  return mountPluginProfile(ctx, 'Foundation', profile, REQUIRED_SERVICES, mounted);
}
