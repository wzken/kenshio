import { api } from '../../lib/utils.ts';

export const portraitKinds = {
  preference: '偏好习惯', identity: '身份关系', project_fact: '计划目标', correction: '约定更正', temporary: '近期事项', other: '其他',
};
export const portraitSources = { manual: '人工确认', self: '本人直述', reported: '转述或推断', conversation: '对话整理' };
export type Category = keyof typeof portraitKinds;
export type Tab = 'facts' | 'messages';
export interface PortraitMember { uid: string; name: string; messages: number; lastAt: number }
export interface Directory { scopeKey: string; members: PortraitMember[]; memberTotal: number; memberPageSize: number }
export interface Quote { id: string; seq: number; content: string; createdAt: number; name: string; uid: string; truncated: number }
export interface PortraitFact {
  temporal?: 'current' | 'plan' | 'past';
  basis?: 'confirmed' | 'reported' | 'unknown';
  id: string; seq: number; content: string; createdAt: number; expiresAt: number | null; category: Category;
  sources: number; source: keyof typeof portraitSources; evidence: Quote[];
}
export interface PortraitSummary {
  messages: number; speakers: number; facts: number; firstAt: number | null; lastAt: number | null; activity: number[];
}
export interface PortraitPage extends Partial<Directory> {
  scopeKey: string; uid?: string; name?: string; summary: PortraitSummary; categories: Partial<Record<Category, number>>;
  total: number; pageSize: number; items: (PortraitFact | Quote)[];
}
export interface RecordQuery { tab: Tab; page: number; category?: Category }

export function portraitUrl(scopeKey: string, uid: string | undefined, options: RecordQuery) {
  const query = new URLSearchParams({ scopeKey, tab: options.tab, page: String(options.page) });
  if (uid !== undefined) query.set('uid', uid);
  if (options.tab === 'facts' && options.category) query.set('category', options.category);
  return `/api/cognitive/portraits?${query}`;
}

export async function loadPortrait(url: string, scopeKey: string, uid?: string) {
  const data = await api<PortraitPage>('GET', url);
  if (data.scopeKey !== scopeKey || data.uid !== uid || !Array.isArray(data.summary?.activity)
    || data.summary.activity.length !== 7 || !Array.isArray(data.items) || !(data.pageSize > 0)) {
    throw new Error('画像范围或数据异常，请刷新重试。');
  }
  return data;
}

export async function searchMembers(scopeKey: string, q: string, memberPage: number) {
  const query = new URLSearchParams({ scopeKey, tab: 'directory', q, memberPage: String(memberPage) });
  const data = await api<Directory>('GET', `/api/cognitive/portraits?${query}`);
  if (data.scopeKey !== scopeKey || !Array.isArray(data.members) || !(data.memberPageSize > 0)) {
    throw new Error('成员目录与当前群聊不匹配。');
  }
  return data;
}
