import * as React from 'react';
import { ArrowUpRight, Check, ChevronDown, CircleAlert, CircleCheck, Compass, HeartHandshake, Info, RefreshCw, ShieldCheck, Sparkles, Stethoscope, TestTubeDiagonal } from 'lucide-react';
import type { GuideChoice, GuideMode, MemoryGuideProbe, MemoryGuideReport } from '../../../../src/shared/memory-guide';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { Button, Modal } from '../../components/ui/coss';
import { api } from '../../lib/utils';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import './memory-guide.css';

interface Props {
  scopeKey: string;
  writable: boolean;
  webchatAvailable?: boolean;
  choose: () => void;
  onNavigate: (id: 'portraits' | 'list' | 'connection' | 'care' | 'dream' | 'retention' | 'lab' | 'eval' | 'quality' | 'maintenance' | 'cost' | 'wm' | 'flow' | 'memory' | 'webchat' | 'chat' | 'models' | 'proactive') => void;
  onSaved?: () => void;
}

type Destination = Parameters<Props['onNavigate']>[0] | 'choose';
type Section = 'memory' | 'care';
type WebStatus = 'off' | 'on' | 'absent' | 'unknown';
interface Item { label: string; note: string; ok: boolean | null; target?: Destination; action?: string }
const names: Record<GuideMode, string> = { full: '读写与学习', readonly: '仅读取', off: '仅会话历史' };
const modes = [
  ['privacy', ShieldCheck, '隐私优先', '仅保留会话历史，不调用长期记忆。适合先试聊。'],
  ['assistant', Sparkles, '日常助手', '允许长期记忆读写和学习，可在人物画像里管理偏好。'],
  ['companion', HeartHandshake, '长期陪伴', '与日常助手权限相同，在此浏览器优先显示陪伴体检，逐项引导私聊授权。'],
] as const;
const preferenceKey = 'kenshio:memory-guide:choice';
const endpoint = '/api/cognitive/memory-guide';

function preference() {
  try { return modes.find(([id]) => id === localStorage.getItem(preferenceKey))?.[0]; }
  catch { return undefined; }
}

function memoryChecks(report: MemoryGuideReport, web: WebStatus): Item[] {
  const { active, saved, schedule } = report;
  const full = active === 'full';
  const rows: Item[] = [
    { label: '长期记忆', ok: saved ? (saved === active && full ? true : null) : false,
      note: !saved ? '无法核对已保存的设置，请检查插件状态。' : active !== saved ? `当前${names[active]}，重启后${names[saved]}。`
        : full ? '可学习新对话，是否记录还受来源和本人设置限制。' : active === 'off' ? '仅保留会话历史，不检索或学习长期记忆。' : '可查已有记忆，不学习新消息。',
      target: 'memory', action: '记忆设置' },
    { label: '网页聊天', ok: web === 'on' ? true : web === 'unknown' ? false : null,
      note: web === 'on' ? '已允许记录，单次对话仍可跳过。' : web === 'off' ? '未允许写入记忆。在插件设置中开启后，仅影响之后的对话。'
        : web === 'absent' ? '未启用网页聊天，不影响其他平台。' : '未能核对写入开关，请刷新或检查插件。', target: 'webchat', action: '插件设置' },
  ];
  if (report.scopeKey) rows.push({ label: '当前会话', ok: report.independent === null ? false : report.independent ? null : true,
    note: report.independent === null ? '无法核对人格绑定，请检查会话。' : report.independent ? '绑定了独立人格。这里浏览的共享记录不含其专属记忆。' : '未绑定独立记忆，实际对话仍以当轮人格为准。' });
  if (parseScopeKey(report.scopeKey)?.chatType === 'private' && report.restrictedTopics !== 0) {
    rows.push({ label: '个人边界', ok: report.restrictedTopics === null ? false : null, note: report.restrictedTopics === null
      ? '暂时无法核对本人设置，请检查记忆数据。' : `本人已限制 ${report.restrictedTopics} 个话题的长期学习和引用。` });
  }
  rows.push(
    { label: '数据与检索', ok: !report.storage ? false : active === 'off' ? null : report.recall,
      note: !report.storage ? '无法核对记忆库结构，请先检查存储。' : report.recall ? '能读取记忆库，已加载本地召回。' : active === 'off' ? '能读取记忆库，长期检索已关闭。' : '未加载检索服务，请检查运行状态。',
      target: !report.storage ? 'maintenance' : report.scopeKey && report.recall ? 'lab' : 'eval', action: !report.storage ? '检查数据' : report.scopeKey && report.recall ? '测试召回' : '离线评测' },
    { label: '对话模型', ok: report.chat, note: report.chat ? '已找到可用配置，未向服务商发起请求。' : '未找到可解析的对话模型。请检查模型与路由。', target: 'models', action: '模型设置' },
    { label: '自动整理', ok: !full || schedule?.paused ? null : !!schedule && schedule.remaining > 0 && report.distill,
      note: !full ? '当前模式不自动整理。' : !schedule ? '无法核对整理任务，请检查服务。' : schedule.paused ? '整机自动整理已暂停，仍可手工整理。'
        : !report.distill ? '未找到可用的整理模型。请检查任务路由。' : !schedule.remaining ? '今日整理预算已用完，等待下个 UTC 日。'
          : `${schedule.busy ? '正在执行' : '已开启'}，每 ${Math.round(schedule.scanMs / 1000)} 秒扫描，今日剩余 ${schedule.remaining.toLocaleString()} token。`,
      target: full && !report.distill ? 'models' : 'dream', action: full && !report.distill ? '模型设置' : '查看整理' },
    { label: '语义检索', ok: report.vectors === 'ready' ? true : null,
      note: report.vectors === 'ready' ? '向量模型配置与索引相符，未测试连接。' : report.vectors === 'unconfigured' ? '未配置向量模型。开启长期记忆后仍可用关键词查找。' : '索引与模型不匹配或暂不可用，请检查向量设置。', target: 'models', action: '模型设置' },
  );
  return rows;
}

function careChecks(report: MemoryGuideReport, web: WebStatus): Item[] {
  const { care, scopeKey } = report;
  const scope = parseScopeKey(scopeKey);
  const rows: Item[] = [{ label: '记忆权限', ok: report.active === 'full', note: report.active === 'full' ? '读写与学习已生效。' : '预约关心需要读写与学习，保存后重启生效。', target: 'memory', action: '记忆设置' }];
  if (scope?.network === 'web') rows.push(memoryChecks(report, web)[1]!);
  if (scope?.chatType !== 'private') return [...rows, { label: '选择私聊', ok: null, note: '请先选择要检查的私聊。群聊不能预约私聊关心。', target: 'choose', action: '选择会话' }];
  if (!care) return [...rows, { label: '主动服务', ok: false, note: '未加载主动服务或无法核对策略，请检查运行状态。', target: 'care', action: '查看陪伴' }];
  if (care.pausedByUser) rows.push({ label: '本人意愿', ok: false, note: '本人暂停了主动联系，或暂时无法核实意愿。只有本人能在私聊中确认恢复。' });
  if (care.reason === 'invalid_timezone') return [...rows, { label: '联系时区', ok: false, note: '主动策略时区无效。已停止联系，请修正时区；仍可暂停陪伴。', target: 'care', action: '查看陪伴' }];
  if (care.reason === 'unavailable' && report.active === 'full') rows.push({ label: '主动服务', ok: false, note: '整机主动调度未启用，请检查启动配置。' });
  if (report.independent || care.reason === 'persona_disabled') rows.push({ label: '当前人格', ok: false, note: '独立记忆或禁用主动互动的人格不参与预约关心。' });
  const blocked = [!care.proactive && '主动回复', !care.allowed && '会话白名单', !care.followUp && '跟进'].filter(Boolean);
  rows.push(
    { label: '主动策略', ok: !blocked.length, note: blocked.length ? `还需核对：${blocked.join('、')}。单独开启这些开关可能允许自动闲聊。` : '主动回复、白名单及跟进均允许。', target: 'proactive', action: '主动策略' },
    { label: '陪伴策略', ok: care.managed && care.enabled, note: care.managed && care.enabled ? '本私聊仅对已授权事项发起关心。' : care.managed ? '已暂停自动关心。' : '尚未启用预约关心，其他主动设置独立生效。', target: 'care', action: '模拟检查' },
    { label: '预约与同意', ok: care.pending === null ? null : care.pending > 0,
      note: care.pending === null ? '暂不能核实有效预约。请先核对以上条件。' : `${care.pending} 项已获确认${care.awaitingConsent ? `，${care.awaitingConsent} 项等本人确认` : ''}。${care.pending ? '仍须满足联系时段和频率限制。' : '私聊本人可说“查看关心安排”，再按提示确认。'}`,
      target: 'connection', action: '查看经历' },
  );
  return rows;
}

export function MemoryGuide(props: Props) {
  return <Guide key={JSON.stringify([props.scopeKey, props.writable, props.webchatAvailable])} {...props} />;
}

function Guide({ scopeKey, webchatAvailable, choose, onNavigate, onSaved }: Props) {
  const [report, setReport] = React.useState<MemoryGuideReport>();
  const [web, setWeb] = React.useState<WebStatus>('unknown');
  const [preferred, setPreferred] = React.useState(preference);
  const [section, setSection] = React.useState<Section>(preferred === 'companion' ? 'care' : 'memory');
  const [expanded, setExpanded] = React.useState(false);
  const [dialog, open] = React.useState<'modes' | 'review' | 'probe'>();
  const [choice, select] = React.useState<GuideChoice>();
  const [probe, setProbe] = React.useState<MemoryGuideProbe>();
  const [notice, notify] = React.useState('');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [refresh, reload] = React.useReducer(n => n + 1, 0);
  const lock = React.useRef(false);
  const mounted = React.useRef(false);
  React.useEffect(() => {
    let active = true;
    mounted.current = true;
    setReport(undefined); setError('');
    const status: Promise<WebStatus> = webchatAvailable === false ? Promise.resolve('absent')
      : api<{allowObserveMemory: boolean}>('GET', '/api/ext/ext-webchat/memory-status')
        .then<WebStatus>(r => r.allowObserveMemory === true ? 'on' : r.allowObserveMemory === false ? 'off' : 'unknown')
        .catch(e => isApiStatus(e, 404) ? 'absent' : 'unknown');
    Promise.all([api<MemoryGuideReport>('GET', `${endpoint}${scopeKey ? `?scopeKey=${encodeURIComponent(scopeKey)}` : ''}`), status])
      .then(([data, webStatus]) => {
        if (!active) return;
        if (data.scopeKey !== (scopeKey || null) || !Object.hasOwn(names, data.active)) throw new Error('体检范围不符，请刷新。');
        setWeb(webStatus); setReport(data);
      }).catch(reason => { if (active) setError(friendlyError(reason)); });
    return () => { active = false; mounted.current = false; };
  }, [scopeKey, webchatAvailable, refresh]);

  const run = async (action: 'save' | 'test') => {
    if (lock.current || (action === 'save' && (!choice || !report?.version))) return;
    lock.current = true; setBusy(true); setError(''); notify('');
    try {
      if (action === 'test') {
        open('probe'); setProbe(undefined);
        const result = await api<MemoryGuideProbe>('POST', endpoint, { action });
        if (mounted.current) setProbe(result);
      } else if (choice) {
        const result = await api<{ saved: GuideMode; needsRestart: boolean }>('POST', endpoint, { action, choice, version: report?.version, confirm: 'global' });
        if (result.saved !== (choice === 'privacy' ? 'off' : 'full')) throw new Error('未能核对结果，请刷新记忆设置。');
        let message = result.needsRestart ? `已保存「${names[result.saved]}」，需重启服务才生效。` : `当前已是「${names[result.saved]}」。`;
        try { localStorage.setItem(preferenceKey, choice); } catch { message += '此浏览器无法记住引导偏好。'; }
        onSaved?.();
        if (!mounted.current) return;
        setPreferred(choice); open(undefined); notify(message); setExpanded(true); setSection(choice === 'companion' ? 'care' : 'memory'); reload();
      }
    } catch (e) {
      if (mounted.current) { setError(friendlyError(e)); open(undefined); if (action === 'save') setReport(undefined); }
    } finally { lock.current = false; if (mounted.current) setBusy(false); }
  };

  const pending = report && report.saved && report.saved !== report.active;
  const webBlocked = web !== 'on' && (parseScopeKey(scopeKey)?.network === 'web' || (!scopeKey && web === 'off'));
  const description = !report ? error ? '体检暂不可用，请刷新。' : '正在检查运行状态…' : pending ? `已保存「${names[report.saved!]}」，重启服务后生效。`
    : !report.storage ? '未能核验记忆库，请展开检查。' : report.active === 'off' ? '当前只保留会话历史，不读取或学习长期记忆。'
    : report.active === 'readonly' ? '可使用已有记忆，但不会学习新对话。' : webBlocked ? (web === 'off' ? '网页聊天未允许写入记忆。展开查看设置方法。' : '无法确认网页聊天写入权限，请检查插件。')
    : !report.chat ? '未找到可用的对话模型，请先检查模型设置。' : !report.schedule || report.schedule.paused ? '自动整理未开启，请展开核对原因。'
    : !report.distill ? '未找到可用的整理模型，请检查任务路由。' : !report.schedule.remaining ? '今天的整理预算已用完。'
    : report.independent ? '当前绑定了独立人格，这里只展示共享记忆。' : '新对话可按授权学习。展开检查记忆来源和主动联系条件。';
  const checks = report ? (section === 'care' ? careChecks(report, web) : memoryChecks(report, web)) : [];
  const modeName = modes.find(([id]) => choice === id)?.[2];
  const targetMode = choice === 'privacy' ? 'off' : 'full';
  const first = !preferred && !scopeKey;
  return <section className="memory-guide memory-panel" aria-label="记忆体检">
    <header>
      <button type="button" className="mg-heading" aria-label="记忆体检" aria-expanded={expanded} disabled={!report} onClick={() => setExpanded(!expanded)}>
        <Stethoscope size={18} /><span><strong>记忆体检</strong>{report && <b>{names[report.active]}</b>}<small>{notice || description}</small></span><ChevronDown size={16} />
      </button>
      <div className="mg-actions">
        <Button variant={first ? 'brand' : 'outline'} size="xs" disabled={busy || !report?.version} onClick={() => { select(undefined); open('modes'); }}><Compass size={14} />{preferred ? '使用向导' : '开始设置'}</Button>
        <Button variant="ghost" size="xs" disabled={busy} onClick={() => void run('test')}><TestTubeDiagonal size={14} />测试一次记忆</Button>
        <Button variant="ghost" size="xs" disabled={busy} aria-label="刷新记忆体检" onClick={() => { notify(''); reload(); }}><RefreshCw size={14} /></Button>
      </div>
    </header>
    {error && <p className="mg-warning" role="alert">{error} 请刷新体检后再试。</p>}
    {report && !report.version && <p className="mg-warning" role="alert">无法核实已保存的配置，已停用向导保存。请在记忆设置中检查。</p>}
    {expanded && report && <div className="mg-body">
      <div className="mg-sections" role="group" aria-label="体检项目">{(['memory', 'care'] as const).map(item => <Button key={item} size="xs" variant={section === item ? 'secondary' : 'ghost'} aria-pressed={section === item} onClick={() => setSection(item)}>{item === 'memory' ? '记忆与学习' : '主动陪伴体检'}</Button>)}</div>
      <ul>{checks.map(({ label, ok, note, target, action }) => {
        const Icon = ok === null ? Info : ok ? CircleCheck : CircleAlert;
        return <li key={label} data-state={ok === null ? 'note' : ok ? 'ok' : 'warning'}>
          <strong><Icon size={15} aria-label={ok === null ? '提示' : ok ? '已核对' : '请检查'} />{label}</strong><span>{note}</span>
          {target && <Button variant="ghost" size="xs" onClick={() => target === 'choose' ? choose() : onNavigate(target)}>{action}<ArrowUpRight size={13} /></Button>}
        </li>;
      })}</ul>
      <p>检查不向模型发送数据，不代表外部服务一定可用。主动关心还需本人逐条确认；这里不会发送消息或代为授权。</p>
    </div>}
    {dialog === 'probe' && <Modal open title="测试一次记忆" description="独立临时库 · 不读取你的对话，不发送消息，不调用模型" onClose={() => open(undefined)}
      footer={<><Button variant="outline" onClick={() => open(undefined)}>关闭</Button>
        <Button onClick={() => scopeKey && report?.recall ? onNavigate('lab') : onNavigate('eval')}>{scopeKey && report?.recall ? '核对当前会话' : '离线评测'}</Button></>}>
      <div className="mg-dialog" role="status">{!probe ? '正在临时写入示例并检索…' : <>
        <p>示例记忆：{probe.sample}</p><p>检索关键词：{probe.question}</p>
        <strong>{probe.matched ? '同一私聊已命中' : '同一私聊未命中'} · {probe.isolated ? '其他私聊未命中' : '范围检查未通过'}</strong>
        <p>测试数据已释放。这只验证本地检索和会话隔离，不会开启真实对话的写入权限。</p>
      </>}</div>
    </Modal>}
    {(dialog === 'modes' || dialog === 'review') && report && <Modal open size="lg" preventClose={busy} onClose={() => open(undefined)}
      title={dialog === 'modes' ? '你希望它怎样记忆？' : `确认选择「${modeName}」？`} description="整机设置 · 影响所有会话，不只是当前聊天"
      footer={<><Button variant="outline" disabled={busy} onClick={() => open(dialog === 'modes' ? undefined : 'modes')}>{dialog === 'modes' ? '取消' : '上一步'}</Button>
        {dialog === 'modes' ? <Button disabled={!choice} onClick={() => open('review')}>核对选择</Button>
          : <Button loading={busy} onClick={() => void run('save')}>确认保存</Button>}</>}>
      <div className="mg-dialog">
        <p>当前运行：{names[report.active]} · 已保存：{names[report.saved!]}</p>
        {dialog === 'modes' ? <div className="mg-modes" role="group" aria-label="引导模式">{modes.map(([id, Icon, name, copy]) =>
          <button type="button" key={id} aria-pressed={choice === id} onClick={() => select(id)}><Icon size={18} /><span><strong>{name}</strong><small>{copy}</small></span>{choice === id && <Check size={16} />}</button>)}</div>
          : <><strong>整机长期记忆：{names[report.saved!]} → {names[targetMode]}</strong>
            <p>{report.active === targetMode ? '此模式已在运行。' : '保存后需手动重启服务才会生效；现在的运行状态保持不变。'}不会自动重启或清空已有数据。</p>
            <p>{targetMode === 'off' ? '不会关闭普通会话历史、网页聊天记录或其他独立的提醒功能。这不是无痕模式。'
              : '允许记忆学习后，配置的模型可能收到对话材料并产生费用。不会补学停学期间的消息。已授权且仍有效的预约可能恢复执行。'}</p>
            {choice === 'companion' && <p>保存后显示陪伴体检。每次关心都须私聊本人确认，仍受主动策略和免打扰限制。</p>}</>}
        <p>不改变网页聊天写入权限、主动联系设置或模型配置。只在此浏览器记住引导偏好。若要仅读取，请前往「记忆设置」。</p>
      </div>
    </Modal>}
  </section>;
}
