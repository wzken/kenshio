/** These labels are untrusted context for a chat model, never a permission source. */
export const DEFAULT_SEGMENT4 = {
  datetimeSystemPrompt: true,
  identifier: true,
  groupNameDisplay: true,
  promptPrefix: '{{prompt}}',
} as const;

/** A missing field takes its default. Malformed identity flags must not opt in. */
export function segment4Settings(value: unknown) {
  const raw = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
  const identity = (key: 'identifier' | 'groupNameDisplay') => {
    if (value !== undefined && !raw) return false;
    return raw?.[key] === undefined ? DEFAULT_SEGMENT4[key] : raw[key] === true;
  };
  return {
    identifier: identity('identifier'),
    groupNameDisplay: identity('groupNameDisplay'),
    datetimeSystemPrompt: typeof raw?.datetimeSystemPrompt === 'boolean' ? raw.datetimeSystemPrompt : DEFAULT_SEGMENT4.datetimeSystemPrompt,
    promptPrefix: typeof raw?.promptPrefix === 'string' && raw.promptPrefix.trim() ? raw.promptPrefix : DEFAULT_SEGMENT4.promptPrefix,
  };
}

interface Identity {
  chatType: 'group' | 'private';
  senderName?: string;
  senderId?: string;
  groupName?: string;
  groupId?: string;
}

// A name must not inject extra message boundaries, headings or role labels.
function label(value?: string) {
  if (typeof value !== 'string') return '';
  return Array.from(value.slice(0, 512).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()).slice(0, 128).join('');
}

export function identityLines(current: Identity, options?: { identifier?: boolean; groupNameDisplay?: boolean }): string[] {
  const lines: string[] = [];
  const flags = segment4Settings(options);
  if (current.chatType === 'group' && flags.groupNameDisplay) {
    const group = label(current.groupName);
    const groupId = label(current.groupId);
    if (group) lines.push(`群名：${group}`);
    if (groupId) lines.push(`群号：${groupId}`);
  }
  if (flags.identifier) {
    const name = label(current.senderName);
    const id = label(current.senderId);
    const sender = name && id && name !== id ? `${name}（UID ${id}）` : name || id;
    if (sender) lines.push(`发送者：${sender}`);
  }
  return lines;
}
