import { describe, expect, it } from 'vitest';
import { parseScopeKey } from '../../src/ledger/scope-key.ts';

describe('chat scope parsing', () => {
  it.each([
    ['web:private:tenant:alice', { network: 'web', chatType: 'private', targetId: 'tenant:alice' }],
    ['telegram:group:-123:thread:4', { network: 'telegram', chatType: 'group', targetId: '-123:thread:4' }],
  ])('preserves the full target in %s', (scopeKey, expected) => {
    expect(parseScopeKey(scopeKey)).toEqual(expected);
  });

  it.each(['global', 'persona:alice', 'web:private:', 'web:unknown:alice', 'web:private:alice\n', undefined])(
    'rejects invalid chat scope %s',
    (scopeKey) => expect(parseScopeKey(scopeKey)).toBeUndefined(),
  );
});
