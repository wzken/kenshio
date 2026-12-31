import * as React from 'react';
import { fetchScopes, type StudioScope } from './studio-api';
import { friendlyError } from './ui-errors';
import { SAFE_SCOPE_KEY_RE } from '../../../src/ledger/scope-key.ts';

export const ConversationSelection = React.createContext<[string, React.Dispatch<React.SetStateAction<string>>] | null>(null);

export function useScopeSelection(memoryAvailable: boolean) {
  const [scopes, setScopes] = React.useState<StudioScope[]>([]);
  const local = React.useState('');
  const [scopeKey, setScopeKey] = React.useContext(ConversationSelection) ?? local;
  const generation = React.useRef(0);
  const [manual, setManual] = React.useState(false);
  const [loading, setLoading] = React.useState(memoryAvailable);
  const [error, setError] = React.useState('');

  const reload = React.useCallback(() => {
    if (!memoryAvailable) return;
    const request = ++generation.current;
    setLoading(true);
    setError('');
    fetchScopes()
      .then(items => {
        if (request === generation.current) setScopes(items.filter(item => SAFE_SCOPE_KEY_RE.test(item.scopeKey)));
      })
      .catch((err: unknown) => { if (request === generation.current) setError(friendlyError(err)); })
      .finally(() => { if (request === generation.current) setLoading(false); });
  }, [memoryAvailable]);

  React.useEffect(() => {
    reload();
    return () => { generation.current++; };
  }, [reload]);

  React.useEffect(() => {
    if (memoryAvailable && !manual && scopes.length > 0) setScopeKey(current => current || scopes[0]!.scopeKey);
  }, [memoryAvailable, manual, scopes, setScopeKey]);

  return {
    scopes: memoryAvailable ? scopes : [],
    scopeKey,
    setScopeKey,
    manual: manual || !memoryAvailable,
    setManual,
    loading: memoryAvailable && loading,
    error: memoryAvailable ? error : '',
    reload,
  };
}

/** 记忆与媒体共用对话选择，不共享公共库或全局浏览模式。 */
export type ScopeSelection = ReturnType<typeof useScopeSelection>;
