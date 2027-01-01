import * as React from 'react';
import { ArrowUpRight, CircleAlert, CircleCheck, Download, History, RefreshCw, ShieldCheck } from 'lucide-react';
import type { MaintenancePreview, MaintenanceReport, MaintenanceRow, MaintenanceTarget } from '../../../../src/shared/memory-maintenance';
import { Button, Modal } from '../../components/ui/coss';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import { api } from '../../lib/utils';
import './memory-maintenance.css';

interface Props { scopeKey: string; writable: boolean; onBackup?: () => void }
interface Check { scopeKey: string | null; structure: boolean; integrity: boolean; references: boolean; checkedAt: number }
const endpoint = '/api/cognitive/memory-maintenance';
const status = { ok: '正常', default: '默认', invalid: '需核对' };
const matches = (a: MaintenanceTarget, b: MaintenanceTarget) => a.module === b.module && a.seq === b.seq;
const time = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });

function exportCheck(data: { row: MaintenanceRow; checkedAt: number; schema: number }) {
  const { row, checkedAt, schema } = data;
  // No scope identifier in the download, even when the browser save location is shared.
  const snapshot = { schema, checkedAt, module: row.module, seq: row.seq, title: row.title, state: row.state, detail: row.detail };
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = `kenshio-check-${row.module}-${checkedAt}.json`;
  try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(url), 2000); }
}

export function MemoryMaintenance(props: Props) {
  return <Workspace key={JSON.stringify([props.scopeKey, props.writable])} {...props} />;
}

function Workspace({ scopeKey, writable, onBackup }: Props) {
  const [report, setReport] = React.useState<MaintenanceReport>();
  const [check, setCheck] = React.useState<Check>();
  const [preview, setPreview] = React.useState<MaintenancePreview>();
  const [accepted, setAccepted] = React.useState(false);
  const [expired, setExpired] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [pages, setPages] = React.useState<number[]>([0]);
  const [reload, refresh] = React.useReducer(n => n + 1, 0);
  const request = React.useRef(0);
  const page = pages[pages.length - 1]!;
  const current = scopeKey || null;
  React.useEffect(() => {
    const id = ++request.current;
    const query = new URLSearchParams();
    if (scopeKey) query.set('scopeKey', scopeKey);
    if (page) query.set('after', String(page));
    setError(''); setReport(undefined); setBusy(true);
    void api<MaintenanceReport>('GET', `${endpoint}?${query}`).then(r => {
      if (request.current !== id) return;
      if (r.scopeKey !== current || !Array.isArray(r.rows) || !Array.isArray(r.history)) throw new Error('请刷新后重新核对会话。');
      setReport(r);
    }).catch(e => { if (request.current === id) setError(friendlyError(e)); })
      .finally(() => { if (request.current === id) setBusy(false); });
    return () => { request.current++; };
  }, [scopeKey, current, page, reload]);
  React.useEffect(() => {
    if (!preview) return;
    const timer = window.setTimeout(() => setExpired(true), 120_000);
    return () => window.clearTimeout(timer);
  }, [preview]);
  async function run(action: 'preview' | 'reset' | 'export' | 'check', row?: MaintenanceRow) {
    if (busy || (action === 'reset' && (!preview || !accepted || expired || !row || !matches(preview.row, row)))) return;
    const id = ++request.current;
    setBusy(true); setError(''); setNotice('');
    if (action === 'check') setCheck(undefined);
    try {
      const data = await api<Check | MaintenancePreview | { ok: true; scopeKey: string } | { scopeKey: string; row: MaintenanceRow; checkedAt: number; schema: number }>('POST', endpoint, {
        scopeKey: scopeKey || undefined, action, module: row?.module, seq: row?.seq,
        ...(action === 'reset' ? { ticket: preview!.ticket, confirm: true } : {}),
      });
      if (request.current !== id) return;
      if (data.scopeKey !== current || ('row' in data && (!row || !matches(data.row, row)))) throw new Error('操作对象不一致，请刷新后重新核对。');
      if (action === 'check' && 'integrity' in data) setCheck(data);
      else if (action === 'export' && 'schema' in data) exportCheck(data);
      else if (action === 'preview' && 'ticket' in data && data.row.impact) {
        setAccepted(false); setExpired(false); setPreview(data);
      } else if (action === 'reset' && 'ok' in data && data.ok) {
        setPreview(undefined); setCheck(undefined); setNotice(`已重置「${row!.title}」，本次操作已记录。`); refresh();
      } else throw new Error('无法核实返回结果，请刷新后重试。');
    } catch (e) {
      if (request.current === id) {
        setPreview(undefined);
        setError(isApiStatus(e, 409) ? '预览已过期、记录有变化或整理服务正忙，请刷新后核对。' : friendlyError(e));
      }
    } finally { if (request.current === id) setBusy(false); }
  }
  const pass = check?.structure && check.integrity && check.references;
  const titleOf = (item: MaintenanceTarget) => report?.rows.find(row => matches(row, item))?.title ?? `事实优先级 #${item.seq}`;
  return <section className="mm-workspace" aria-label="记忆维护">
    <section className="memory-panel mm-card">
      <header><h3><ShieldCheck size={18} />记忆维护</h3><div className="mm-actions">
        <Button variant="ghost" size="sm" onClick={() => { refresh(); setNotice(''); setCheck(undefined); }} disabled={busy}><RefreshCw size={14} />刷新</Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('check')}>检查整机完整性</Button>
        {onBackup && <Button variant="outline" size="sm" onClick={onBackup}>备份与恢复<ArrowUpRight size={14} /></Button>}
      </div></header>
      <p>整机检查只核对数据结构、存储与关联，不读取聊天正文供展示。数据量大时可能需要较长时间。</p>
      {check && <div className="mm-check" role="status" data-invalid={!pass}>
        {pass ? <CircleCheck size={16} /> : <CircleAlert size={16} />}
        <div>结构{check.structure ? '正常' : '异常'} · 存储{check.integrity ? '正常' : '异常'} · 关联{check.references ? '正常' : '异常'}
          <p>{time(check.checkedAt)} · {pass ? '未发现上述问题，不代表每条设置都有效。' : '请先备份，并核对下方异常项。无法确认时请停用相关功能。'}</p></div>
      </div>}
      {!onBackup && <p>如需完整备份或恢复，请先启用系统维护插件，再进入「系统设置 → 备份与诊断」。</p>}
    </section>
    {error && <p className="mm-alert" role="alert">{error}</p>}
    {notice && <p className="mm-check" role="status">{notice}</p>}
    {busy && !report && <p role="status">正在检查…</p>}
    {report && !report.structure && <p className="mm-alert" role="alert">账本结构与当前版本不一致。已停止会话维护，请核对版本和备份。</p>}
    {report?.structure && !scopeKey && <section className="memory-panel mm-card"><h4>请选择要检查的会话</h4>
      <p>账本结构正常。选择具体会话后，可检查该会话的设置、导出诊断，或预览单项重置的影响。</p></section>}
    {report?.structure && scopeKey && <>
      <section className="memory-panel mm-card">
        <header><h4>当前会话 · {scopeKey}</h4><small>{time(report.checkedAt)}</small></header>
        <p>仅检查共享设置和有效事实的优先级。单项导出只含诊断摘要，不含账号、原文、凭据，不能用作恢复备份。</p>
        <p>{writable ? '可重置项须先预览。锁定、授权、投递记录和质量数据不提供重置。' : '当前只读，仅可检查与导出。'}</p>
        {report.rows.map(row => <article key={`${row.module}:${row.seq ?? ''}`} data-invalid={row.state === 'invalid'}>
          <div><h4>{row.title}<small>{status[row.state]}</small></h4><p>{row.detail}</p></div>
          <div className="mm-actions">
            <Button size="xs" variant="ghost" aria-label={`导出${row.title}`} disabled={busy} onClick={() => void run('export', row)}><Download size={13} />导出</Button>
            {writable && row.impact && <Button size="xs" variant="outline" aria-label={`预览重置${row.title}`} disabled={busy}
              onClick={() => void run('preview', row)}>预览重置</Button>}
          </div>
        </article>)}
        {(pages.length > 1 || report.next !== null) && <footer>
          <Button size="xs" variant="outline" disabled={busy || pages.length < 2} onClick={() => setPages(pages.slice(0, -1))}>上一页</Button>
          <small>事实优先级 · 第 {pages.length} 页</small>
          <Button size="xs" variant="outline" disabled={busy || report.next === null} onClick={() => setPages([...pages, report.next!])}>下一页</Button>
        </footer>}
      </section>
      <section className="memory-panel mm-card"><h4><History size={16} />重置记录</h4>
        {!report.history.length ? <p>此会话暂无重置记录。</p> : <><p>显示最近 20 次成功操作，不保存修改前的内容。</p>
          {report.history.map((item, i) => <article key={i}><strong>{titleOf(item)}</strong><time>{time(item.at)}</time></article>)}</>}
      </section>
    </>}
    {preview && <Modal open title={`重置「${preview.row.title}」？`} onClose={() => setPreview(undefined)} preventClose={busy}
      description={<span className="break-all">仅当前会话 · {scopeKey}</span>}
      footer={<><Button variant="outline" disabled={busy} onClick={() => setPreview(undefined)}>取消</Button>
        <Button variant="destructive" disabled={busy || expired || !accepted} onClick={() => void run('reset', preview.row)}>确认重置</Button></>}>
      <div className="space-y-3 text-sm leading-relaxed"><p>当前：{preview.row.detail}</p><p>{preview.row.impact}</p>
        <p>此操作无法从重置记录撤回。预览两分钟内有效，状态变化后需重新检查。</p>
        {expired ? <p role="alert">预览已过期，请关闭后重新预览。</p> : <label className="flex items-center gap-2">
          <input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} />我已核对影响范围和备份</label>}
      </div></Modal>}
  </section>;
}
