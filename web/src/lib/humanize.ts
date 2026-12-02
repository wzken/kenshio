/**
 * web/src/lib/humanize.ts — 全站人话文案翻译工具
 *
 * 将后端契约中的内部标识符（scopeKey、visibility、relation、kind、route 等）
 * 转换为真实用户一眼能看懂的中文表达，原始标识仅作为次要信息或悬停提示保留。
 */

export interface FriendlyScope {
  /** 主显示名称，如「QQ 群 10001」「网页私聊 · 默认」 */
  label: string;
  /** 简短类型标签，如「QQ 群」「QQ 私聊」「网页私聊」「公共」 */
  badge: string;
  /** 渠道类型，便于配色区分 */
  channel: 'qq-group' | 'qq-private' | 'web-group' | 'web-private' | 'global' | 'other';
  /** 原始 scopeKey */
  raw: string;
}

/** 将 `qq:group:12345` / `web:private:s1` / `global` 解析为直观中文 */
export function formatScopeKey(raw?: string | null): FriendlyScope {
  const value = String(raw ?? '').trim();
  if (!value) {
    return { label: '未选择对话空间', badge: '未选', channel: 'other', raw: '' };
  }
  if (value === 'global') {
    return { label: '全站公共空间', badge: '公共', channel: 'global', raw: value };
  }
  if (value === 'all') {
    return { label: '全部对话空间', badge: '全部', channel: 'global', raw: value };
  }

  const parts = value.split(':');
  if (parts.length >= 3) {
    const [platform, chatType, ...rest] = parts;
    const id = rest.join(':');
    const isGroup = chatType === 'group';
    if (platform === 'qq' || platform === 'onebot') {
      return {
        label: isGroup ? `QQ 群 ${id}` : `QQ 私聊 ${id}`,
        badge: isGroup ? 'QQ 群' : 'QQ 私聊',
        channel: isGroup ? 'qq-group' : 'qq-private',
        raw: value,
      };
    }
    if (platform === 'web' || platform === 'webchat') {
      return {
        label: isGroup ? `网页群聊 ${id}` : `网页对话 ${id}`,
        badge: isGroup ? '网页群聊' : '网页对话',
        channel: isGroup ? 'web-group' : 'web-private',
        raw: value,
      };
    }
    return {
      label: `${platform} ${isGroup ? '群聊' : '私聊'} ${id}`,
      badge: isGroup ? '群聊' : '私聊',
      channel: 'other',
      raw: value,
    };
  }

  if (parts.length === 2) {
    const [chatType, id] = parts;
    if (chatType === 'group') {
      return { label: `群聊 ${id}`, badge: '群聊', channel: 'qq-group', raw: value };
    }
    if (chatType === 'private') {
      return { label: `私聊 ${id}`, badge: '私聊', channel: 'qq-private', raw: value };
    }
  }

  return { label: value, badge: '会话', channel: 'other', raw: value };
}

/** 可见性语义翻译 */
export const VISIBILITY_LABELS: Record<string, string> = {
  group_shared: '群内共享',
  private: '仅本人可见',
  public: '全局公开',
};

export function formatVisibility(value?: string): string {
  if (!value) return '默认';
  return VISIBILITY_LABELS[value] ?? value;
}

/** 记忆节点类型人话标签 */
export const ATOM_KIND_META: Record<
  string,
  { label: string; starLabel: string; desc: string }
> = {
  entity: {
    label: '核心实体',
    starLabel: '恒星 · 核心主题',
    desc: '人物、事物或高频主题的星图锚点',
  },
  claim: {
    label: '长期记忆',
    starLabel: '行星 · 长期事实',
    desc: '从对话中提炼出的稳定事实与偏好',
  },
  directive: {
    label: '待办指令',
    starLabel: '星标 · 主动跟进',
    desc: '约定、提醒或待跟进的行动项',
  },
  utterance: {
    label: '对话原文',
    starLabel: '星尘 · 原始发言',
    desc: '支撑记忆事实的原始聊天记录',
  },
};

/** 记忆关系类型人话标签 */
export const RELATION_META: Record<string, { label: string; desc: string }> = {
  RELATES: { label: '语义关联', desc: '两条记忆在主题或上下文上彼此相关' },
  SUPERSEDES: { label: '记忆更新', desc: '新事实替代了旧事实（旧记忆归档可随时回滚）' },
  DERIVED_FROM: { label: '提炼自', desc: '这条记忆是从某句原始发言提炼而来' },
};

/** 把时间戳格式化成友好的相对时间 + 本地时间 */
export function formatRelativeTime(ts?: number | string | null): string {
  if (ts === undefined || ts === null || ts === '') return '—';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const diff = Date.now() - ms;
  if (diff < 0) return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  if (diff < 45_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return new Date(ms).toLocaleDateString('zh-CN');
}
