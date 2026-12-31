/** Same exact keys as the workspace reader: preserve instance and target suffixes. */
export function workspaceChatType(key: unknown): 'group' | 'private' | undefined {
  if (typeof key !== 'string' || key.length > 512 || /[\u0000-\u001f\u007f]/.test(key)) return;
  const type = /^[^\s:*]+:(group|private):[^\s:*]+(?::[^\s:*]+)*$/u.exec(key)?.[1];
  if (type === 'group' || type === 'private') return type;
}
