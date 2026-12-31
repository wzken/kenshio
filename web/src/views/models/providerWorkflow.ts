import type { ModelCapabilities } from '../../types.ts';
import type { ProviderModelView, ProviderView } from './types.ts';

export const capabilityOptions = [
  { value: 'all', label: '全部能力' },
  { value: 'chat', label: '聊天' },
  { value: 'vision', label: '视觉' },
  { value: 'tools', label: '工具' },
  { value: 'reasoning', label: '推理' },
  { value: 'jsonMode', label: 'JSON 输出' },
  { value: 'embedding', label: '向量' },
  { value: 'decision', label: '判定' },
];

export function matchesCapability(caps: ModelCapabilities, filter: string): boolean {
  if (filter === 'all') return true;
  if (filter === 'chat') return caps.embedding === false && !caps.decision;
  return caps[filter as keyof ModelCapabilities] === true;
}

export function canSetChatPrimary(provider: ProviderView): boolean {
  return provider.protocol !== 'builtin' && provider.effectiveEnabled && provider.enabled && provider.sourceEnabled && !provider.orphan
    && matchesCapability(provider.effectiveCapabilities, 'chat');
}

export function filterModels<T extends ProviderModelView | ProviderView>(models: T[], query: string, filter: string): T[] {
  const keyword = query.trim().toLowerCase();
  return models.filter(model => model.uid.toLowerCase().includes(keyword)
    && matchesCapability('effectiveCapabilities' in model ? model.effectiveCapabilities : model.capabilities, filter));
}

export function selectCandidates(selected: ReadonlySet<string>, models: ProviderModelView[], checked: boolean) {
  const next = new Set(selected);
  for (const model of models) {
    if (checked && !model.configured) next.add(model.uid);
    else next.delete(model.uid);
  }
  return next;
}

export type JoinStatus = 'added' | 'existing' | 'failed';

/** 服务端逐次落盘，串行提交；单条失败不撤销其他成功项。 */
export async function joinCandidates(
  models: ProviderModelView[],
  sourceId: string,
  configured: ReadonlySet<string>,
  create: (model: ProviderModelView) => Promise<void>,
  active: () => boolean,
  progress: (completed: number) => void,
) {
  const results = new Map<string, JoinStatus>();
  for (const model of models) {
    if (!active()) break;
    if (results.has(model.uid)) continue;
    if (model.sourceId !== sourceId || !model.model || model.uid !== `${sourceId}/${model.model}`) {
      results.set(model.uid, 'failed');
    } else if (model.configured || configured.has(model.uid)) {
      results.set(model.uid, 'existing');
    } else {
      try {
        await create(model);
        results.set(model.uid, 'added');
      } catch (error) {
        results.set(model.uid, error && typeof error === 'object' && 'status' in error && error.status === 409
          ? 'existing' : 'failed');
      }
    }
    if (active()) progress(results.size);
  }
  return results;
}
