import { portraitSpecs, type PortraitField, type PortraitHistoryEntry, type PortraitSnapshot } from '../../../../src/shared/portrait-fields.ts';
import { api } from '../../lib/utils.ts';

export const sourceText: Record<PortraitHistoryEntry['source'], string> = {
  manual: '人工填写', review: '审核通过', block: '核心记忆', suggestion: '采纳建议', restore: '版本恢复',
};

export type EvolutionAction =
  | { action: 'enable' | 'disable' }
  | { action: 'lock' | 'unlock'; field: PortraitField }
  | { action: 'accept' | 'append' | 'dismiss'; id: string }
  | { action: 'restore'; id: string; confirmClear: boolean };

export function fieldLabel(field: PortraitField, group: boolean) {
  const spec = portraitSpecs.find(item => item.id === field)!;
  return group ? spec.groupLabel : spec.label;
}

const validField = (key: string) => portraitSpecs.some(spec => spec.id === key);
const validId = (id: string) => typeof id === 'string' && !!id;
const validIds = (ids: string[]) => Array.isArray(ids) && ids.every(validId);

export function checkSnapshot(data: PortraitSnapshot, scope: string, uid?: string) {
  if (data?.scopeKey !== scope || data.uid !== uid || !/^[a-f0-9]{64}$/.test(data.version)
    || !data.fields || typeof data.fields !== 'object' || Array.isArray(data.fields)
    || Object.entries(data.fields).some(([key, field]) => !validField(key) || typeof field?.value !== 'string'
      || !Number.isFinite(field.updatedAt) || !Object.hasOwn(sourceText, field.source))
    || !Array.isArray(data.locked) || !data.locked.every(validField)
    || !Array.isArray(data.protectedFields) || !data.protectedFields.every(validField)
    || typeof data.suggestionsEnabled !== 'boolean' || !Array.isArray(data.suggestions)
    || data.suggestions.some(s => !validId(s?.id) || !validField(s.field) || !Number.isFinite(s.createdAt)
      || !['self', 'group'].includes(s.source) || typeof s.value !== 'string' || !s.value.trim()
      || !Number.isFinite(s.confidence) || s.confidence < 0 || s.confidence > 1 || !validIds(s.claimIds)
      || !Array.isArray(s.evidence) || s.evidence.some(e => !validId(e?.id) || !Number.isSafeInteger(e.seq)
        || !Number.isFinite(e.createdAt) || typeof e.content !== 'string'))
    || !Array.isArray(data.history) || data.history.some(item => !validId(item?.id) || !validField(item.field)
      || !Number.isFinite(item.at) || typeof item.before !== 'string' || typeof item.after !== 'string'
      || !Object.hasOwn(sourceText, item.source) || (item.claimIds !== undefined && !validIds(item.claimIds)))) {
    throw new Error('无法确认画像范围或版本，请刷新后重试');
  }
  return data;
}

export function editableField(snapshot: PortraitSnapshot, id: PortraitField) {
  return !snapshot.locked.includes(id) && !snapshot.protectedFields.includes(id);
}

/** Always submit the version used to render the comparison, never a later background read. */
export async function submitEvolution(base: PortraitSnapshot, action: EvolutionAction) {
  const { scopeKey, uid, version } = base;
  const response = await api<PortraitSnapshot>('PUT', '/api/cognitive/portrait-fields', { scopeKey, uid, version, ...action });
  return checkSnapshot(response, scopeKey, uid);
}
