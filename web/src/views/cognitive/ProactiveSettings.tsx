import * as React from 'react';
import { Button } from '../../components/ui/coss';
import { fetchProactive, type StudioProactive } from '../../lib/studio-api';
import { friendlyError } from '../../lib/ui-errors';
import { ProactiveConfigCard } from './ProactiveConfigCard';
import './diagnostic-lenses.css';

/** Mount directly from a care prerequisite instead of fetching all working-memory diagnostics. */
interface PolicyProps { scopeKey: string; learningEnabled: boolean }

export function ProactiveSettings(props: PolicyProps) {
  return <ScopedPolicy key={props.scopeKey} {...props} />;
}

function ScopedPolicy({ scopeKey, learningEnabled }: PolicyProps) {
  const [reload, refresh] = React.useReducer(n => n + 1, 0);
  const [data, setData] = React.useState<StudioProactive>();
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    let current = true;
    setError('');
    fetchProactive(scopeKey).then(value => { if (current) setData(value); })
      .catch(e => { if (current) setError(friendlyError(e)); });
    return () => { current = false; };
  }, [scopeKey, reload]);
  if (error) return <section className="memory-panel memory-empty" role="alert">
    <p>{error}</p><Button size="sm" variant="outline" onClick={refresh}>刷新策略</Button></section>;
  if (!data) return <p className="memory-empty" role="status">正在读取主动策略…</p>;
  return <section className="dx memory-panel dx-pad" aria-label="主动回复策略设置">
    <ProactiveConfigCard scopeKey={scopeKey} learningEnabled={learningEnabled} proactive={data} onSaved={() => { setData(undefined); refresh(); }} />
  </section>;
}
