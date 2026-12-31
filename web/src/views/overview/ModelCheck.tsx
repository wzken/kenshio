import { useState } from 'react';
import { Button } from '../../components/ui/coss';
import { testProvider } from '../models/api';

/** No background probes: a provider may bill a test as a real model request. */
export function ModelCheck({ uid }: { uid: string }) {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState('将发起一次模型请求');
  async function test() {
    setPending(true);
    setResult('正在检查主力对话模型…');
    try {
      const check = await testProvider(uid, 'chat');
      setResult(check.ok && check.status === 'available' && check.uid === uid
        ? `测试成功 · ${Math.round(check.latencyMs)} ms` : '未连接，请检查提供商设置');
    } catch { setResult('测试失败，请检查网络和模型配置'); }
    finally { setPending(false); }
  }
  return <div className="flex flex-wrap items-center justify-between gap-2 py-2">
    <span role="status" className="text-xs text-[var(--coss-muted)]">{result}</span>
    <Button variant="outline" size="xs" loading={pending} onClick={() => void test()}>测试主模型</Button>
  </div>;
}
