import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

describe('upstream model metadata wiring', () => {
  it('parses the documented aliases and carries them through catalog storage', () => {
    const catalog = read('src/plugins/llm-router/catalog.ts');
    for (const field of [
      'context_length',
      'context_window',
      'max_model_len',
      'inputTokenLimit',
      'input_token_limit',
      'max_output_tokens',
      'maxOutputTokens',
      'outputTokenLimit',
      'output_token_limit',
      'max_completion_tokens',
      'supported_parameters',
      'supportedParameters',
      'reasoning_levels',
      'reasoningLevels',
      'supported_reasoning_efforts',
      'reasoning_efforts',
      'input_modalities',
      'architecture',
    ]) {
      expect(catalog, field).toContain(field);
    }

    const discovery = read('src/plugins/llm-router/models/discovery.ts');
    for (const field of [
      'maxOutputTokens',
      'supportedParameters',
      'reasoningLevels',
      'modalities',
    ]) {
      expect(discovery, field).toContain(field);
    }
  });

  it('exposes contextLength, limits, levels, and capabilities in both model views', () => {
    const shared = read('src/plugins/llm-router/models/shared.ts');
    for (const field of [
      'contextLength',
      'maxOutputTokens',
      'supportedParameters',
      'reasoningLevels',
      'modalities',
      'modelMetadataView',
    ]) {
      expect(shared, field).toContain(field);
    }

    const providers = read('src/plugins/llm-router/models/providers.ts');
    expect(providers).toContain('modelMetadataView(entry)');
    expect(providers).toContain('modelMetadata');

    const webTypes = read('web/src/views/models/types.ts');
    expect(webTypes).toContain('export interface ModelMetadataView');
    expect(webTypes).toContain('interface ProviderView extends ModelMetadataView');
    expect(webTypes).toContain('interface ProviderModelView extends ModelMetadataView');
  });

  it('drives dialog reasoning choices and limit placeholders from discovered metadata', () => {
    const dialog = read('web/src/views/models/ProviderModelDialog.tsx');
    expect(dialog).toContain('initialMetadata');
    expect(dialog).toContain('discovered.contextLength');
    expect(dialog).toContain('discovered.maxOutputTokens');
    expect(dialog).toContain('reasoningLevels.map');
    expect(dialog).toContain('上游档位');
    expect(dialog).toContain('上游上下文');
    expect(dialog).toContain('上游上限');
    expect(dialog).toContain('（留空默认）');
    expect(dialog).toContain('留空沿用系统默认');
    expect(dialog).toContain('自定义档位（如 none / max）');
    expect(dialog).not.toContain('默认 2048');
    expect(dialog).toContain('<details');

    const api = read('web/src/views/models/api.ts');
    expect(api).toContain('input.maxOutputTokens');
    expect(api).toContain('input.supportedParameters');
    expect(api).toContain('input.reasoningLevels');
    expect(api).toContain('input.modalities');

    const page = read('web/src/views/models/ModelsPage.tsx');
    expect(page).toContain('initialMetadata');
    expect(page).toContain('candidate.reasoningLevels');
    expect(page).toContain('candidate.maxOutputTokens');
  });
});
