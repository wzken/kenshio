import * as React from 'react';
import { fetchScopes, type StudioScope } from './studio-api';
import { friendlyError } from './ui-errors';

export function useScopeSelection(memoryAvailable: boolean) {
  const [scopes, setScopes] = React.useState<StudioScope[]>([]);
  const [scopeKey, setScopeKey] = React.useState('');
  const [manual, setManual] = React.useState(false);
  const [loading, setLoading] = React.useState(memoryAvailable);
  const [error, setError] = React.useState('');

  const reload = React.useCallback(() => {
    if (!memoryAvailable) return;
    setLoading(true);
    setError('');
    fetchScopes()
      .then((items) => {
        setScopes(items);
        setScopeKey((current) => current || items[0]?.scopeKey || '');
      })
      .catch((err: unknown) => setError(friendlyError(err)))
      .finally(() => setLoading(false));
  }, [memoryAvailable]);

  React.useEffect(() => { reload(); }, [reload]);

  React.useEffect(() => {
    if (!scopeKey && !manual && scopes.length > 0) setScopeKey(scopes[0]!.scopeKey);
  }, [manual, scopeKey, scopes]);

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

/** 三大透镜共享同一份作用域选择（由 CognitiveView 顶层持有并透传）。 */
export type ScopeSelection = ReturnType<typeof useScopeSelection>;
