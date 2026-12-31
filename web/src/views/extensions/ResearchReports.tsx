import * as React from 'react';
import { Badge, Button, Input, Select } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { ExtError, ExtSection, fmtTime } from './shared';
import { selectedUploads, type ResearchBase as Base, type ResearchSource as Source } from './research-import';

interface Report {
  id: string; question: string; createdAt: number; summary: string;
  comparison: string[]; sources: Source[];
}
interface Result { reports: Report[]; ok?: boolean; error?: string }

function target(base: Base) {
  const scope = base.visibility === 'public' ? '公开' : base.visibility === 'private' ? '私有' : '群共享';
  return [base.name, scope, base.scopeKey, base.botId, base.personaId].filter(Boolean).join(' · ');
}

function download(report: Report) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  link.download = `research-${report.id}.json`;
  link.click();
  URL.revokeObjectURL(link.href);
}

export function ResearchReports({ pluginName, onFinish }: { pluginName: string; onFinish: () => Promise<void> }) {
  const [reports, setReports] = React.useState<Report[]>([]);
  const [selected, setSelected] = React.useState('');
  const [question, setQuestion] = React.useState('');
  const [runId, setRunId] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const report = reports.find((r) => r.id === selected) ?? reports[0];
  React.useEffect(() => {
    let active = true;
    void extApi<Result>(pluginName, 'GET', 'reports').then((data) => {
      if (active) setReports(data.reports ?? []);
    }).catch(() => { if (active) setError('报告列表读取失败，请重新打开此页。'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [pluginName]);

  async function run() {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) => v.toString(16).padStart(2, '0')).join('');
    setRunId(id);
    setError('');
    try {
      const data = await extApi<Result>(pluginName, 'POST', 'reports/run', { id, question: question.trim() });
      if (!data.ok) throw new Error(data.error || '本次研究没有返回报告');
      setReports(data.reports);
      setSelected(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '研究失败');
    } finally {
      setRunId('');
      void onFinish();
    }
  }

  return <ExtSection title="多来源研究" description="使用现有搜索预算，最长约 100 秒。只保留控制台发起的近 7 天内最新 12 份报告，不收录聊天研究。">
    <div className="flex flex-wrap gap-2">
      <div className="min-w-44 flex-1"><Input aria-label="研究问题" maxLength={500} placeholder="输入具体问题，例如：各地如何计算光伏发电补贴？" value={question} disabled={!!runId} onChange={(e) => setQuestion(e.target.value)} /></div>
      {runId ? <Button variant="outline" onClick={() => void extApi(pluginName, 'POST', 'reports/cancel', { id: runId }).catch(() => setError('取消请求失败，请重试。'))}>取消研究</Button>
        : <Button disabled={busy || loading || !question.trim()} onClick={() => void run()}>开始研究</Button>}
    </div>
    {runId && <p role="status" className="text-xs text-zinc-500">正在检索、精读和比对资料，下方保留历史结果。</p>}
    <ExtError message={error} />
    {report && <>
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="历史研究报告" wrapperClassName="min-w-0 flex-1" disabled={busy} value={report.id} onChange={(e) => setSelected(e.target.value)}>
          {reports.map((row) => <option key={row.id} value={row.id}>{fmtTime(row.createdAt)} · {row.question}</option>)}
        </Select>
        <Button variant="outline" size="sm" disabled={!!runId} onClick={() => setQuestion(report.question)}>复用问题</Button>
        <Button variant="outline" size="sm" onClick={() => download(report)}>导出报告</Button>
      </div>
      <ReportDetail key={report.id} report={report} disabled={!!runId || busy} setBusy={setBusy} />
    </>}
  </ExtSection>;
}

function ReportDetail({ report, disabled, setBusy }: { report: Report; disabled: boolean; setBusy: (busy: boolean) => void }) {
  const [checked, setChecked] = React.useState<number[]>([]);
  const [bases, setBases] = React.useState<Base[]>([]);
  const [baseId, setBaseId] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [reviewing, setReviewing] = React.useState(false);
  const base = bases.find((item) => String(item.id) === baseId);
  async function choose() {
    setBusy(true);
    try {
      const data = await extApi<{ bases: Base[] }>('ext-knowledge-base', 'GET', 'bases');
      setBases(data.bases);
      setMessage(data.bases.length ? '' : '请先在知识库中创建目标库。');
    } catch { setMessage('无法读取目标库，请检查知识库插件是否已启用。'); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!base || !checked.length || !reviewing || disabled) return;
    setBusy(true);
    const failed: number[] = [];
    const errors: string[] = [];
    try {
      const uploads = selectedUploads(report, base, checked, reviewing);
      if (!uploads.length) throw new Error('目标知识库或摘录无效，请重新选择');
      for (const { index, body } of uploads) {
        try {
          const result = await extApi<{ ok: boolean; error?: string }>('ext-knowledge-base', 'POST', 'upload', body);
          if (!result.ok) throw new Error(result.error || '未确认写入');
        } catch (err) {
          failed.push(index);
          errors.push(`[${index + 1}] ${err instanceof Error ? err.message : '导入失败'}`);
        }
      }
      setMessage(`已导入 ${checked.length - failed.length} 条至 ${base.name}。${errors.join('；')}`);
      setChecked(failed);
    } catch (err) { setMessage(err instanceof Error ? err.message : '无法导入所选资料'); }
    finally { setBusy(false); setReviewing(false); }
  }
  return <div className="space-y-3 text-[13px] leading-relaxed [overflow-wrap:anywhere]">
    <h3 className="font-semibold">{report.question}</h3>
    <p className="whitespace-pre-wrap">{report.summary}</p>
    <div className="rounded-xl bg-zinc-500/5 p-3">
      <strong>交叉比对 · {new Set(report.sources.map((source) => source.host)).size} 个站点</strong>
      {report.comparison.map((line) => <p key={line}>{line}</p>)}
      <p className="text-xs text-zinc-500">站点和检索引擎不同不代表信源独立。多条链接不能验证事实，请打开原文核对。</p>
    </div>
    {report.sources.map((source, i) => <article key={source.url} className="border-b border-zinc-500/15 pb-2">
      <div className="flex flex-wrap items-center gap-2">
        <input type="checkbox" aria-label={`选择出处 ${i + 1}`} disabled={disabled || reviewing || !source.excerpt} checked={checked.includes(i)} onChange={(e) => setChecked(e.target.checked ? [...checked, i] : checked.filter((n) => n !== i))} />
        <a className="underline underline-offset-2" href={source.url} target="_blank" rel="noopener noreferrer">[{i + 1}] {source.title}</a>
        <Badge variant="secondary">{source.read ? '正文' : '摘要'}</Badge>
      </div>
      <div className="mt-1 text-xs text-zinc-500">{source.host} · {source.engines.join('、')} · {source.queries.join(' / ')}</div>
      <details className="mt-1"><summary className="cursor-pointer">{source.excerpt.slice(0, 90) || '无摘录'}{source.excerpt.length > 90 ? '…' : ''}</summary>
        <p className="whitespace-pre-wrap">{source.excerpt}</p><p>{source.url}</p>
      </details>
    </article>)}
    <div className="flex flex-wrap items-center gap-2">
      {!bases.length ? <Button variant="outline" size="sm" disabled={disabled || !checked.length} onClick={() => void choose()}>选择目标知识库</Button> : <>
        <Select aria-label="目标知识库" wrapperClassName="max-w-full" disabled={disabled || reviewing} value={baseId} onChange={(e) => setBaseId(e.target.value)}>
          <option value="">请选择知识库与可见范围</option>
          {bases.map((item) => <option key={item.id} value={item.id}>{target(item)}</option>)}
        </Select>
        {!reviewing && <Button size="sm" disabled={disabled || !checked.length || !base} onClick={() => setReviewing(true)}>导入选中摘录</Button>}
      </>}
      <span className="text-xs text-zinc-500">已选 {checked.length} 条 · 只导入勾选的摘录与出处</span>
    </div>
    {reviewing && base && <div className="rounded-lg border border-amber-500/40 p-3">
      <p>确认将 {checked.map((n) => `[${n + 1}]`).join('、')} 写入「{target(base)}」？该范围内的会话可检索这些摘录。不会写入问题或模型归纳。</p>
      <div className="mt-2 flex gap-2"><Button size="sm" disabled={disabled} onClick={() => void save()}>确认入库</Button>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => setReviewing(false)}>返回选择</Button></div>
    </div>}
    <p role="status">{message}</p>
  </div>;
}
