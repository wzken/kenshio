import * as React from 'react';
import { ArrowUpRight, Check, Clock3, History, MessageCircleHeart, RefreshCw, ShieldCheck } from 'lucide-react';
import { parseScopeKey } from '../../../../src/ledger/scope-key';
import { Button, Modal, Switch } from '../../components/ui/coss';
import { api } from '../../lib/utils';
import { friendlyError, isApiStatus } from '../../lib/ui-errors';
import { emitToast } from '../../lib/use-toast';
import './care.css';

interface Props {
  scopeKey: string;
  writable: boolean;
  proactiveAvailable: boolean;
  onConnection: () => void;
  onProactive: () => void;
}
interface Policy { enabled: boolean; start: string; end: string; dailyLimit: number; backoffHours: number }
interface CareData {
  scopeKey: string; revision: number; managed: boolean; policy: Policy;
  now: number; timezone: string | null; reason: string | null; today: number | null; streak: number | null;
  recent: { at: number; status: string; repliedAt: number | null }[];
  waitUntil: number | null; proactive: boolean; allowed: boolean; followUp: boolean; judge: boolean;
  quiet: { start: string; end: string } | null; skipped: number; pending: number | null;
  companionPaused: boolean; awaitingConsent: number | null;
  appointments: { topic: string; dueAt: number; expiresAt: number; message: string }[];
}
const reasons = new Map(Object.entries({
  companion_paused: '对方已暂停主动联系。仅本人可在私聊发送“恢复主动关心”。',
  awaiting_consent: '等待本人确认。对方可在私聊发送“查看关心安排”。',
  invalid_timezone: '主动策略时区无效，已停止联系。请核对会话及免打扰时区。',
  unavailable: '当前没有可写记忆或主动调度未启动', persona_disabled: '当前为独立人格或人格禁用主动互动',
  unmanaged: '尚未应用陪伴策略，原有主动策略保持不变', paused: '已暂停此私聊的自动搭话与关心',
  disabled: '此会话尚未开启主动回复', scope_not_allowed: '当前私聊不在主动白名单中',
  follow_up_disabled: '主动策略未开启跟进', no_event: '没有可跟进的授权事项',
  not_due: '还没到约定时间', duplicate: '已有提醒或发送记录，不重复联系',
  outside_window: '不在允许联系的时段内', care_daily: '今天的陪伴额度已用完',
  backoff: '此前的主动消息未收到回复，正在延长间隔', cooldown: '正在等待冷却、静默或免打扰期结束',
  quiet_hours: '主动策略的免打扰时段', suppressed_until: '此会话已要求暂停主动联系',
  hourly_quota: '已达到主动策略的每小时上限', daily_quota: '已达到主动策略的 24 小时上限',
  max_unanswered: '主动消息未回应数已达上限', reply_rate_too_low: '近期主动消息回应率过低',
  value_score_below_threshold: '当前主动策略的意愿分不足', whitelist_empty: '主动白名单为空',
}));
const statuses = new Map(Object.entries({ sent: '等待回应', replied: '已回应', ignored: '未回应', hushed: '要求安静' }));

export function verifyCare(data: CareData, scopeKey: string) {
  if (!data || data.scopeKey !== scopeKey || !Number.isSafeInteger(data.revision) || data.revision < 0
    || typeof data.managed !== 'boolean' || typeof data.policy?.enabled !== 'boolean'
    || !Array.isArray(data.appointments) || !Array.isArray(data.recent)
    || (data.reason === 'invalid_timezone' ? data.timezone !== null : typeof data.timezone !== 'string')
    || (data.reason !== null && typeof data.reason !== 'string')) throw new Error('陪伴数据或会话不匹配，请刷新');
  return data;
}

function time(at: number, timezone: string | null) {
  if (!timezone) return '—';
  return new Date(at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timezone });
}

export function CarePanel(props: Props) {
  const scope = parseScopeKey(props.scopeKey);
  if (!scope || scope.network === 'persona' || scope.chatType !== 'private' || !props.proactiveAvailable) {
    return <section className="memory-panel memory-empty"><ShieldCheck /><strong>{!props.proactiveAvailable ? '主动服务未启用' : '只在私聊中预约关心'}</strong>
      <p>请切换到具体私聊。群聊不读取私聊的经历、短期状态或预约，群内自动互动仍由原主动策略控制。</p>
      {props.proactiveAvailable && <Button size="sm" variant="outline" onClick={props.onProactive}>主动策略 <ArrowUpRight size={14} /></Button>}
    </section>;
  }
  return <PrivateCare key={JSON.stringify([props.scopeKey, props.writable])} {...props} />;
}

function PrivateCare({ scopeKey, onProactive, onConnection, writable }: Props) {
  const [live, setLive] = React.useState<CareData>();
  const [draft, setDraft] = React.useState<Policy>();
  const [preview, setPreview] = React.useState<CareData>();
  const [when, setWhen] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [stale, setStale] = React.useState(false);
  const [dialog, setDialog] = React.useState<'save' | 'release' | 'refresh'>();
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  const sending = React.useRef(false);
  const mounted = React.useRef(false);
  const useData = (next: CareData) => {
    setLive(next); setDraft(next.policy); setPreview(undefined); setWhen(''); setStale(false);
  };
  React.useEffect(() => {
    mounted.current = true;
    let active = true;
    setLive(undefined); setMessage('');
    void api<CareData>('GET', `/api/cognitive/care?scopeKey=${encodeURIComponent(scopeKey)}`).then(result => {
      if (active) useData(verifyCare(result, scopeKey));
    }).catch(cause => { if (active) setMessage(friendlyError(cause)); });
    return () => { active = false; mounted.current = false; };
  }, [scopeKey, revision]);
  if (!live || !draft) return <section className="memory-panel memory-empty" role={message ? 'alert' : 'status'}>
    {message || '正在核对此私聊的主动策略…'}{message && <Button variant="outline" size="sm" onClick={refresh}>重试</Button>}
  </section>;
  const display = preview ?? live;
  const dirty = JSON.stringify(draft) !== JSON.stringify(live.policy);
  const valid = !!draft.start && !!draft.end && draft.start !== draft.end && Number.isInteger(draft.dailyLimit)
    && draft.dailyLimit >= 1 && draft.dailyLimit <= 3 && Number.isInteger(draft.backoffHours) && draft.backoffHours >= 1 && draft.backoffHours <= 72;
  const change = (patch: Partial<Policy>) => { setDraft({ ...draft, ...patch }); setPreview(undefined); if (!stale) setMessage(''); };
  const submit = async (action: 'save' | 'release' | 'preview') => {
    if (sending.current || stale || (action !== 'preview' && !writable)) return;
    sending.current = true; setBusy(true); setMessage('');
    try {
      const result = verifyCare(await api<CareData>('POST', '/api/cognitive/care', {
        scopeKey, action, ...(action === 'release' ? {} : { policy: draft }),
        ...(action === 'preview' ? when ? { at: Number(when) } : {} : { revision: live.revision, confirm: true }),
      }), scopeKey);
      if (!mounted.current) return;
      if (action === 'preview' && result.revision === live.revision) setPreview(result);
      else if (action === 'preview') { setStale(true); setMessage('当前策略已改变，请刷新后再检查。'); }
      else {
        useData(result);
        emitToast(action === 'save' ? '已保存陪伴策略' : '已恢复原主动策略', 'success');
      }
    } catch (error) {
      if (isApiStatus(error, 409)) { setStale(true); setMessage('策略已被修改，请刷新核对。'); }
      else setMessage(friendlyError(error));
    } finally { setBusy(false); sending.current = false; setDialog(undefined); }
  };
  const canCheck = valid && !busy && !stale;
  return <section className="memory-panel care-panel" aria-label="主动陪伴">
    <header className="care-line"><h3><MessageCircleHeart size={18} />主动陪伴</h3>
      <span className="care-state">{live.managed ? live.policy.enabled ? '仅授权事项' : '已暂停' : '沿用原策略'}</span>
      <Button variant="ghost" size="sm" aria-label="刷新陪伴状态" disabled={busy} onClick={() => dirty ? setDialog('refresh') : refresh()}><RefreshCw size={14} /></Button>
    </header>
    <div className="care-grid">
      <div>
        <div className="care-line"><h4>只在约定时问候</h4><Switch aria-label="启用主动陪伴" checked={draft.enabled}
          disabled={busy || !writable || stale || (!live.timezone && !live.policy.enabled)} onCheckedChange={enabled => change({ enabled })} /></div>
        <p>开启后只跟进对方亲自确认的经历。暂停不会自动恢复闲聊；已有提醒和承诺仍按原策略处理。对方暂停主动联系时，以上消息都不会发送。</p>
        <fieldset disabled={!writable || busy || stale || !live.timezone}>
          <label>允许联系 · 从<input type="time" value={draft.start} onChange={e => change({ start: e.target.value })} /></label>
          <label>到（不含）<input type="time" value={draft.end} onChange={e => change({ end: e.target.value })} /></label>
          <label>每日上限（1–3 次）<input type="number" min={1} max={3} value={draft.dailyLimit || ''} onChange={e => change({ dailyLimit: Number(e.target.value) })} /></label>
          <label>未回复间隔（1–72 小时）<input type="number" min={1} max={72} value={draft.backoffHours || ''} onChange={e => change({ backoffHours: Number(e.target.value) })} /></label>
        </fieldset>
        {live.timezone ? <p>时区 {live.timezone}，可跨午夜。连续未回应时等待时间翻倍，最长 7 天。主动策略的免打扰时段与额度仍然有效。</p>
          : <p role="alert">时区无效，无法计算可联系时段和当日额度。仍可暂停或恢复原主动策略。</p>}
        {!valid && <p role="alert">起止时间不能相同；额度和间隔请填写范围内的整数。</p>}
        {!writable ? <p>仅查看。修改需启用读写与学习并重启生效。</p> : <div className="care-line care-ops">
          <Button size="sm" variant="brand" disabled={!canCheck || !dirty || (!live.managed && !draft.enabled)} onClick={() => setDialog('save')}>保存陪伴策略</Button>
          {dirty && <Button disabled={busy} size="sm" variant="ghost" onClick={() => change(live.policy)}>撤销修改</Button>}
          {live.managed && <Button size="sm" disabled={busy || stale} variant="ghost" onClick={() => setDialog('release')}>恢复原主动策略</Button>}
        </div>}
        <div className="care-section"><div className="care-line"><h4>其他必要条件</h4><Button size="xs" variant="ghost" onClick={onProactive}>主动策略 <ArrowUpRight size={13} /></Button></div>
          {live.timezone && <><div className="care-flags">{[[live.proactive, '主动回复'], [live.allowed, '会话白名单'], [live.followUp, '跟进']].map(([ok, label]) =>
            <span key={String(label)} data-ok={ok}>{ok && <Check size={13} />}{label} · {ok ? '已满足' : '未满足'}</span>)}</div>
          <p>原免打扰时段：{live.quiet ? `${live.quiet.start} 至 ${live.quiet.end}` : '未设置'}。保存这里的规则不会修改主动策略。</p></>}
        </div>
      </div>
      <div>
        <div className="care-line"><h4><ShieldCheck size={16} />{preview ? '模拟结果' : '当前检查'}</h4>
          <small>{time(display.now, display.timezone)}</small></div>
        <div className="care-result" role="status"><strong>{display.reason ? reasons.get(display.reason) ?? '原主动策略暂不允许联系' : '满足本地条件，实际发送前会再次核对'}</strong>
          <p>{display.waitUntil && `最早等待至 ${time(display.waitUntil, display.timezone)}。`}此处不发送、不调用模型。{live.judge && '实际投递还须通过主动判断模型。'}</p>
        </div>
        <div className="care-line care-ops"><select aria-label="模拟检查时间" value={when} disabled={busy} onChange={e => { setWhen(e.target.value); setPreview(undefined); }}>
          <option value="">现在</option>{live.appointments.filter(item => item.dueAt > live.now && item.dueAt <= live.now + 7 * 86_400_000).map((item, i) =>
            <option key={i} value={item.dueAt}>{time(item.dueAt, live.timezone)} · {item.topic}</option>)}
        </select><Button variant="outline" size="sm" disabled={!canCheck} onClick={() => void submit('preview')}>模拟检查</Button>
          {preview && <Button size="xs" variant="ghost" disabled={busy} onClick={() => { setPreview(undefined); setWhen(''); }}>返回当前</Button>}
        </div>
        <p>{preview ? '使用草稿与已有记录推演，不预测未来回复或策略变化。' : '可模拟未来 7 天内的预约，修改草稿不会自动保存。'}</p>
        {message && <p role="alert">{message}</p>}
        {live.timezone && <><div className="care-section"><div className="care-line"><h4><Clock3 size={15} />待关心 · {live.pending ?? '—'}</h4>
          <Button size="xs" variant="ghost" onClick={onConnection}>前往经历 <ArrowUpRight size={13} /></Button></div>
          {live.appointments.length ? <ol>{live.appointments.map((event, i) => <li key={i}>
            <strong>{event.topic}</strong> <small>{time(event.dueAt, live.timezone)} 至 {time(event.expiresAt, live.timezone)}</small>
            <p>{event.message}</p></li>)}</ol> : live.awaitingConsent === 0 && <p>在「经历」里提出关心安排，等待对方在私聊里确认。心情记录不会自动触发问候。</p>}
          {(live.awaitingConsent ?? 0) > 0 && <p>另有 {live.awaitingConsent} 项等待本人确认。仅管理员安排时间不会发送。</p>}
          {(live.pending ?? 0) > 8 && <p>仅展示最近到期的 8 条。</p>}
          {live.skipped > 0 && <p>已跳过 {live.skipped} 条已有提醒或投递记录的事项。</p>}
        </div>
        <div className="care-section"><h4><History size={15} />私聊互动反馈</h4>
          <p>今日关心占用 {live.today} / {live.policy.dailyLimit} 次（含回执未知） · 连续未回应 {live.streak} 次（最多统计 10 次）</p>
          <div className="care-flags">{live.recent.map((event, i) => <span key={i}>{time(event.at, live.timezone)} · {statuses.get(event.status) ?? '未知'}</span>)}</div>
          <p>按近期主动消息统计，不含表情回应。这里只记录是否收到回复，不推断感情或关系。</p>
        </div></>}
      </div>
    </div>
    {dialog && <Modal open preventClose={busy} onClose={() => setDialog(undefined)} title={dialog === 'refresh' ? '放弃草稿并刷新？' : dialog === 'release' ? '恢复原主动策略？' : '保存此私聊的陪伴策略？'}
      description={<span className="break-all">{scopeKey}</span>} footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setDialog(undefined)}>取消</Button>
        <Button variant="brand" loading={busy} onClick={() => { if (dialog === 'refresh') { setDialog(undefined); refresh(); } else void submit(dialog); }}>
          {dialog === 'refresh' ? '确认刷新' : dialog === 'release' ? '确认恢复' : '确认保存'}</Button></>}>
      <p className="text-sm leading-6">{dialog === 'refresh' ? '将重新读取当前私聊的已保存策略。' : dialog === 'release' ? '停止此处的预约关心，原有主动策略可能恢复自动闲聊。已授权的经历不会因此删除。'
        : draft.enabled ? `仅在 ${live.timezone} ${draft.start} 至 ${draft.end} 内，对明确授权的经历发送一次简短问候，每天最多 ${draft.dailyLimit} 次。首次未回应后至少等待 ${draft.backoffHours} 小时。此私聊不再自动闲聊，已有提醒和承诺不受影响。`
          : '暂停自动关心和闲聊，不取消已有预约；恢复后，仍有效且未发出的预约可能被跟进。已有提醒和承诺不受影响。'}</p>
    </Modal>}
  </section>;
}
