import * as React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { ExtError, ExtLoading, fmtTime } from './shared';

interface Instance {
  id: string;
  name: string;
  state: string;
  registered: boolean;
  accessible: boolean;
  appName: string | null;
  appVersion: string | null;
  protocol: string | null;
  userId: string | null;
  online: boolean | null;
  good: boolean | null;
  image: boolean | null;
  voice: boolean | null;
  issues: { action: string; reason: keyof typeof REASONS }[];
}

interface Snapshot {
  ok: boolean;
  checkedAt: number;
  platformAvailable: boolean;
  instances: Instance[];
  tools: number;
  actions: number;
}

const STATES: Record<string, string> = {
  connected: '已连接', disabled: '已停用', listening: '等待接入', connecting: '连接中',
  retrying: '重连中', unavailable: '不可用', disconnected: '已断开', error: '连接异常',
};
const REASONS = { timeout: '超时', disconnected: '已断开', failed: '查询失败', unavailable: '未检测', disabled: '协议端未开放', unsupported: '不支持此查询' };
const muted = 'text-xs text-zinc-500 dark:text-zinc-400';
const surface = 'rounded-[20px] border border-[var(--coss-border)] bg-[var(--coss-surface)] shadow-2xs dark:border-t-white/15 dark:bg-linear-to-b dark:from-white/[0.035] dark:to-transparent';

function media(row: Instance) {
  if (!row.accessible || row.online === false || row.good === false) return '待确认';
  if (row.image === false || row.voice === false) return '有限制';
  return row.image && row.voice ? '两项支持' : '待确认';
}

function Inspector({ row }: { row: Instance }) {
  const support = (value: boolean | null) => value === null ? '未知' : value ? '支持' : '不支持';
  const fields = [
    ['账号', row.userId ?? '未知'], ['协议版本', row.protocol ?? '未知'],
    ['QQ 在线', row.online === null ? '未知' : row.online ? '在线' : '离线'],
    ['运行状态', row.good === null ? '未知' : row.good ? '正常' : '异常'],
    ['发送图片', support(row.image)], ['发送语音', support(row.voice)],
  ];
  return (
    <aside data-qq-detail="" aria-live="polite" className="min-w-0 space-y-3 border-t border-black/[0.07] p-5 xl:border-t-0 xl:border-l dark:border-white/[0.08]">
      <h3 className="font-semibold">实例诊断 · {row.name}</h3>
      <dl className="space-y-2">
        {fields.map(([key, value]) => <div key={key} className="flex justify-between gap-2"><dt className={muted}>{key}</dt><dd>{value}</dd></div>)}
      </dl>
      {!row.registered || (row.state !== 'connected' && row.state !== 'unknown') ? (
        <p className={muted}>未连接或未注册。请在机器人配置中核对该实例的 WebSocket 连接，接入后再刷新。</p>
      ) : row.issues.length > 0 && (
        <ul className="text-xs leading-5 text-amber-700 dark:text-amber-300">
          {row.issues.map(({ action, reason }) => <li key={action}>{action} · {REASONS[reason]}</li>)}
        </ul>
      )}
      {row.appName && /^neronet\b/i.test(row.appName) && <div className="space-y-1 border-t border-[var(--coss-border)] pt-3 text-xs leading-5">
        <strong>NeroNet 动作权限</strong>
        <p className={muted}>能收消息并不表示能处理入群申请或执行群管理。可到 NeroNet 的「管理 → 动作权限」核对。1404 可能表示未开放，也可能表示未实现。</p>
      </div>}
      {row.id !== 'onebot' && <p className={`${muted} leading-5`}>附加实例不开放 QQ 动作插件的群管理和高风险审批操作。</p>}
      <p className={`${muted} leading-5`}>按实际回执判断，不按品牌或版本一刀切。缺失或格式异常记为未知。未试发消息，也未检测群管、戳一戳、文件或历史消息等操作。</p>
    </aside>
  );
}

function Report({ data }: { data: Snapshot }) {
  const [selected, setSelected] = React.useState('');
  const rows = data.instances;
  const active = rows.find(row => row.id === selected) ?? rows.find(row => row.accessible) ?? rows[0];
  const metrics = [
    ['可访问 / 发现', `${rows.filter(row => row.accessible).length} / ${rows.length}`, '至少一项查询有返回'],
    ['工具 / 操作', `${data.tools} / ${data.actions}`, '本地动作插件注册数'],
    ['图片和语音', rows.filter(row => media(row) === '两项支持').length, '两项均声明支持'],
    ['待确认', rows.filter(row => media(row) === '待确认').length, `另有 ${rows.filter(row => media(row) === '有限制').length} 个实例受限`],
  ];
  return (
    <>
      <dl className={`${surface} grid grid-cols-2 divide-black/[0.07] xl:grid-cols-4 xl:divide-x dark:divide-white/[0.08]`}>
        {metrics.map(([label, value, hint]) => (
          <div key={label} className="min-w-0 p-4 sm:p-5">
            <dt className={muted}>{label}</dt>
            <dd className="my-1 text-2xl font-semibold tracking-tight sm:text-3xl">{value}</dd>
            <dd className={muted}>{hint}</dd>
          </div>
        ))}
      </dl>
      <div className={`${surface} grid min-w-0 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]`}>
        <div className="min-w-0 py-5">
          <h3 className="px-5 text-base font-semibold">OneBot v11 平台实例</h3>
          <p className={`${muted} px-5 pt-1 pb-4`}>选择实例查看诊断。工具注册数不代表协议端支持或当前账号有权限。</p>
          {!data.platformAvailable && <p className="px-5">平台服务未装配，无法查询。</p>}
          {!active && data.platformAvailable && <p className="px-5">未发现 OneBot 实例，请先在机器人配置中添加。</p>}
          {active && <table className="block w-full text-left sm:table sm:table-fixed">
            <thead className={`hidden sm:table-header-group ${muted}`}><tr>
              <th className="w-[30%] pb-2 pl-5">实例</th><th className="w-[19%] pb-2">连接</th><th className="pb-2">实现与版本</th><th className="w-[21%] pb-2">媒体能力</th>
            </tr></thead>
            <tbody className="block sm:table-row-group">
              {rows.map(row => (
                <tr key={row.id} data-qq-instance={row.id} onClick={() => setSelected(row.id)}
                  className={`grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-5 py-3 sm:table-row ${active.id === row.id ? 'bg-blue-500/10 shadow-[inset_3px_0_#528df6]' : 'hover:bg-zinc-500/5'}`}>
                  <td className="sm:py-3 sm:pr-2 sm:pl-5"><button type="button" aria-pressed={active.id === row.id} className="w-full cursor-pointer text-left font-medium">{row.name}<span className={`${muted} block font-normal`}>{row.id}</span></button></td>
                  <td>{STATES[row.state] ?? '未知'}</td>
                  <td className="sm:pr-2">{row.appName ?? '未知实现'}<span className={`${muted} block`}>{row.appVersion ?? '版本未知'}</span></td>
                  <td>{media(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>}
        </div>
        {active && <Inspector row={active} />}
      </div>
    </>
  );
}

export function QqDiagnostics({ pluginName }: { pluginName: string }) {
  const [data, setData] = React.useState<Snapshot>();
  const [error, setError] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [revision, setRevision] = React.useState(0);
  const refresh = () => setRevision(value => value + 1);
  React.useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    void extApi<Snapshot>(pluginName, 'GET', 'diagnostics').then(result => {
      if (!result.ok || !Array.isArray(result.instances)) throw new Error();
      if (current) setData(result);
    }).catch(() => {
      if (current) setError('检测失败，请确认 QQ 通知插件正在运行后重试。');
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [pluginName, revision]);
  return (
    <section data-qq-diagnostics="" aria-label="OneBot 能力检测" className="min-w-0 space-y-4 text-[13px] wrap-anywhere text-zinc-900 tabular-nums dark:text-zinc-100">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">运行概览 {data && <span className={`${muted} font-normal`}>上次检测 {fmtTime(data.checkedAt, true)}</span>}</h2>
        <Button size="sm" variant="outline" loading={loading} onClick={refresh}><RefreshCw className="size-3.5" />只读刷新</Button>
      </div>
      <ExtError message={error} onRetry={refresh} />
      {loading && !data && <ExtLoading label="正在查询各实例，不会发送消息…" />}
      {data && <Report data={data} />}
    </section>
  );
}
