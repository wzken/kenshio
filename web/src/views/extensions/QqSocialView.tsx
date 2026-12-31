import * as React from 'react';
import { Activity, Check, Handshake, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Modal, Select, Textarea } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { errorCopy } from '../../lib/utils';
import { ExtError, ExtKpi, ExtPageHeader, ExtSection, fmtTime } from './shared';
import { QqDiagnostics } from './QqDiagnostics';

interface QqRequest {
  id: string;
  kind: string;
  platform?: string;
  userId?: string;
  nickname?: string;
  groupId?: string;
  comment?: string;
  flag?: string;
  status: string;
  at?: number;
  handledAt?: number;
  rejectReason?: string;
}

interface SenseEvent {
  ts: number;
  kind: string;
  platform?: string;
  groupId?: string;
  summary?: string;
  action?: string;
}

interface SenseConfig {
  pokeBotMode?: string;
  pokeOtherMode?: string;
  recallMode?: string;
  memberChangeMode?: string;
  requestMode?: string;
  otherNoticeMode?: string;
  ignoredGroups?: string[];
}

interface SenseResponse {
  ok?: boolean;
  error?: string;
  events?: SenseEvent[];
  config?: SenseConfig;
  enabledCount?: number;
}

interface PendingAction {
  id: string;
  action: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  requesterId?: string;
  expiresAt?: number;
}

interface ActionSnapshot {
  ok?: boolean;
  disabled?: boolean;
  error?: string;
  enabledPacks?: string[];
  pending?: PendingAction[];
}

interface AuditRow {
  id?: string;
  ts: number;
  status: string;
  action: string;
  actorId?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
}

interface AuditResponse {
  ok?: boolean;
  error?: string;
  items?: AuditRow[];
  total?: number;
}

const SENSE_MODES = [
  { key: 'pokeBotMode', label: '戳一戳机器人' },
  { key: 'pokeOtherMode', label: '戳一戳他人' },
  { key: 'recallMode', label: '消息撤回' },
  { key: 'memberChangeMode', label: '成员进退群' },
  { key: 'requestMode', label: '好友/入群申请' },
  { key: 'otherNoticeMode', label: '其他通知' },
] as const;

const STATUS_LABEL: Record<string, string> = {
  pending: '待处理',
  approved: '已同意',
  rejected: '已拒绝',
};

const AUDIT_LABEL: Record<string, string> = {
  executed: '已执行',
  failed: '执行异常',
  pending: '待审批',
  cancelled: '已取消',
  rejected: '已拒绝',
};

const ACTION_LABEL: Record<string, string> = {
  ignored_off: '关闭未处理',
  ignored_group: '忽略群',
  cooldown: '冷却中',
  error: '响应失败',
  context: '注入上下文',
  respond: '唤醒回复',
};

export function QqSocialView({ pluginName }: { pluginName: string }) {
  const [tab, setTab] = React.useState<'requests' | 'sense' | 'actions' | 'diagnostics'>('requests');
  const [requests, setRequests] = React.useState<QqRequest[]>([]);
  const [sense, setSense] = React.useState<SenseResponse>({ events: [], config: {}, enabledCount: 0 });
  const [actions, setActions] = React.useState<ActionSnapshot>({ enabledPacks: [], pending: [] });
  const [audit, setAudit] = React.useState<AuditRow[]>([]);
  const [auditTotal, setAuditTotal] = React.useState(0);
  const [auditAction, setAuditAction] = React.useState('');
  const [auditGroup, setAuditGroup] = React.useState('');
  const [filter, setFilter] = React.useState('all');
  const [query, setQuery] = React.useState('');
  const [senseQuery, setSenseQuery] = React.useState('');
  const [ignoredGroupsText, setIgnoredGroupsText] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [handling, setHandling] = React.useState<{ request: QqRequest; approve: boolean } | null>(null);
  const [reason, setReason] = React.useState('');

  const loadRequests = React.useCallback(async () => {
    const data = await extApi<{ requests?: QqRequest[] }>(pluginName, 'GET', 'requests');
    setRequests(Array.isArray(data.requests) ? data.requests : []);
  }, [pluginName]);

  const loadSense = React.useCallback(async () => {
    const data = await extApi<SenseResponse>(pluginName, 'GET', 'sense');
    setSense({
      ok: data.ok,
      ...(data.error ? { error: data.error } : {}),
      events: Array.isArray(data.events) ? data.events : [],
      config: data.config && typeof data.config === 'object' ? data.config : {},
      enabledCount: Number(data.enabledCount) || 0,
    });
    setIgnoredGroupsText(Array.isArray(data.config?.ignoredGroups) ? data.config.ignoredGroups.join(', ') : '');
  }, [pluginName]);

  const loadActions = React.useCallback(async () => {
    const data = await extApi<ActionSnapshot>(pluginName, 'GET', 'actions/snapshot');
    setActions({ ...data, pending: Array.isArray(data.pending) ? data.pending : [] });
  }, [pluginName]);

  const loadAudit = React.useCallback(async () => {
    const params = new URLSearchParams({ limit: '50', offset: '0' });
    if (auditAction.trim()) params.set('action', auditAction.trim());
    if (auditGroup.trim()) params.set('groupId', auditGroup.trim());
    const data = await extApi<AuditResponse>(pluginName, 'GET', `actions/audit?${params.toString()}`);
    setAudit(Array.isArray(data.items) ? data.items : []);
    setAuditTotal(Number(data.total) || 0);
  }, [auditAction, auditGroup, pluginName]);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([loadRequests(), loadSense(), loadActions()]);
      setError('');
    } catch (err) {
      setError(errorCopy('QQ 社交数据加载失败', '请刷新后重试', err));
    } finally {
      setLoading(false);
    }
  }, [loadActions, loadRequests, loadSense]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    if (tab === 'actions') void loadAudit().catch((err: unknown) => setError(errorCopy('审计加载失败', '请稍后重试', err)));
  }, [tab, loadAudit]);

  const pendingCount = requests.filter((request) => request.status === 'pending').length;
  const friendPending = requests.filter((request) => request.status === 'pending' && request.kind === 'friend_request').length;

  const visibleRequests = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return requests.filter((request) => {
      if (filter === 'handled' && request.status === 'pending') return false;
      if (filter === 'friend' && request.kind !== 'friend_request') return false;
      if (filter === 'group' && request.kind === 'friend_request') return false;
      if (!q) return true;
      return [request.id, request.userId, request.nickname, request.groupId, request.comment, request.flag]
        .some((value) => String(value ?? '').toLowerCase().includes(q));
    });
  }, [filter, query, requests]);

  const visibleEvents = React.useMemo(() => {
    const q = senseQuery.trim().toLowerCase();
    return (sense.events ?? []).filter((event) => (
      !q || [event.summary, event.groupId, event.platform, event.action]
        .some((value) => String(value ?? '').toLowerCase().includes(q))
    ));
  }, [sense.events, senseQuery]);

  const handleRequest = async () => {
    if (!handling) return;
    setBusy(`request-${handling.request.id}`);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `requests/${encodeURIComponent(handling.request.id)}/handle`,
        {
          action: handling.approve ? 'approve' : 'reject',
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      );
      if (result.ok === false) {
        setError(result.error || '处理申请失败');
        return;
      }
      setHandling(null);
      setReason('');
      await loadRequests();
    } catch (err) {
      setError(errorCopy('处理申请失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const clearHandled = async () => {
    setBusy('clear-handled');
    try {
      await extApi(pluginName, 'POST', 'requests/clear-handled', {});
      await loadRequests();
    } catch (err) {
      setError(errorCopy('清理申请失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const saveSense = async () => {
    setBusy('sense-save');
    try {
      const config: SenseConfig = {
        ...(sense.config ?? {}),
        ignoredGroups: ignoredGroupsText.split(/[,\n\s]+/).map((item) => item.trim()).filter(Boolean),
      };
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'PUT', 'sense-config', { config });
      if (result.ok === false) {
        setError(result.error || '保存感知配置失败');
        return;
      }
      await loadSense();
    } catch (err) {
      setError(errorCopy('保存感知配置失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const clearEvents = async () => {
    setBusy('sense-clear');
    try {
      await extApi(pluginName, 'POST', 'sense-clear', {});
      await loadSense();
    } catch (err) {
      setError(errorCopy('清空事件流失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const decideAction = async (op: PendingAction, approve: boolean) => {
    setBusy(`action-${op.id}`);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `actions/pending/${encodeURIComponent(op.id)}/decide`,
        { approve },
      );
      if (result.ok === false) setError(result.error || '动作裁决失败');
      await Promise.all([loadActions(), loadAudit()]);
    } catch (err) {
      setError(errorCopy('动作裁决失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const setSenseMode = (key: keyof SenseConfig, value: string) => {
    setSense((current) => ({ ...current, config: { ...(current.config ?? {}), [key]: value } }));
  };

  return (
    <>
      <ExtPageHeader
        icon={<Handshake className="size-4.5" />}
        title="QQ 社交与感知"
        description="按实例检测 OneBot 能力，查看 QQ 事件并审批申请与高危动作。"
        actions={tab !== 'diagnostics' &&
          <Button variant="outline" size="sm" loading={loading} onClick={() => void load()}>
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        }
      />

      {tab !== 'diagnostics' && <ExtError message={error || sense.error || actions.error || ''} onRetry={() => void load()} />}

      {tab !== 'diagnostics' && <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <ExtKpi label="待审申请" value={pendingCount} detail={`好友 ${friendPending} · 加群 ${Math.max(0, pendingCount - friendPending)}`} tone="warning" />
        <ExtKpi label="近期感知事件" value={sense.events?.length ?? 0} detail={`${sense.enabledCount ?? 0}/6 类感知开启`} tone="info" />
        <ExtKpi label="待审高危动作" value={actions.pending?.length ?? 0} detail={actions.disabled ? 'ext-qq-actions 未启用' : `${actions.enabledPacks?.length ?? 0} 个能力包`} tone={(actions.pending?.length ?? 0) > 0 ? 'danger' : 'success'} />
      </div>}

      <div className="flex flex-wrap gap-1.5">
        {[
          { id: 'requests' as const, label: '好友 / 入群申请' },
          { id: 'sense' as const, label: '感知时间线' },
          { id: 'actions' as const, label: '动作审计与待审' },
          { id: 'diagnostics' as const, label: '能力检测' },
        ].map((item) => (
          <Button key={item.id} aria-pressed={tab === item.id} variant={tab === item.id ? 'brand' : 'outline'} size="sm" onClick={() => setTab(item.id)}>
            {item.label}
          </Button>
        ))}
      </div>

      {tab === 'diagnostics' && <QqDiagnostics pluginName={pluginName} />}

      {tab === 'requests' && (
        <ExtSection
          title="申请列表"
          description="只读历史 + 待处理审批；同源 /qq requests。"
          actions={
            <>
              <Select value={filter} onChange={(event) => setFilter(event.target.value)} selectSize="sm" wrapperClassName="w-32">
                <option value="all">全部</option>
                <option value="friend">好友</option>
                <option value="group">加群</option>
                <option value="handled">已处理</option>
              </Select>
              <Input className="w-44" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索昵称 / 群号" />
              <Button variant="outline" size="xs" loading={busy === 'clear-handled'} onClick={() => void clearHandled()}>清理已处理</Button>
            </>
          }
        >
          {visibleRequests.length === 0 ? (
            <EmptyState icon={<Handshake className="size-4.5" />} title="没有匹配的申请" description="新的好友/入群申请会自动出现在这里。" />
          ) : (
            <div className="space-y-2">
              {visibleRequests.map((request) => (
                <article key={request.id} className="rounded-xl border border-black/[0.07] px-3.5 py-3 dark:border-white/[0.08]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={request.kind === 'friend_request' ? 'info' : 'secondary'}>{request.kind === 'friend_request' ? '好友申请' : '入群申请'}</Badge>
                    <Badge variant={request.status === 'pending' ? 'warning' : request.status === 'approved' ? 'success' : 'destructive'}>
                      {STATUS_LABEL[request.status] ?? request.status}
                    </Badge>
                    <span className="text-[13px] font-medium text-zinc-800 dark:text-zinc-100">{request.nickname || request.userId || request.id}</span>
                    <span className="font-mono text-[11px] text-zinc-500">{request.platform ?? 'qq'} · {request.groupId || request.userId || '-'}</span>
                    {request.at && <span className="text-[11px] text-zinc-500">{fmtTime(request.at)}</span>}
                  </div>
                  {request.comment && <p className="mt-1.5 text-[12.5px] text-zinc-600 dark:text-zinc-300">验证消息：{request.comment}</p>}
                  {request.rejectReason && <p className="mt-1 text-[12px] text-red-600 dark:text-red-400">拒绝原因：{request.rejectReason}</p>}
                  {request.status === 'pending' && (
                    <div className="mt-2 flex gap-1.5">
                      <Button variant="success" size="xs" onClick={() => setHandling({ request, approve: true })}>
                        <Check className="size-3.5" />
                        同意
                      </Button>
                      <Button variant="outline" size="xs" onClick={() => setHandling({ request, approve: false })}>
                        <X className="size-3.5" />
                        拒绝
                      </Button>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </ExtSection>
      )}

      {tab === 'sense' && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <ExtSection title="感知模式" description="关闭、仅注入上下文或唤醒回复。">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {SENSE_MODES.map((mode) => (
                <label key={mode.key} className="space-y-1 text-[12px] font-medium">
                  <span>{mode.label}</span>
                  <Select value={String(sense.config?.[mode.key] ?? 'off')} onChange={(event) => setSenseMode(mode.key, event.target.value)} selectSize="sm">
                    <option value="off">关闭</option>
                    <option value="context">仅入上下文</option>
                    <option value="respond">唤醒回复</option>
                  </Select>
                </label>
              ))}
            </div>
            <label className="space-y-1 text-[12px] font-medium">
              <span>忽略群号（逗号/换行分隔）</span>
              <Textarea rows={2} className="font-mono" value={ignoredGroupsText} onChange={(event) => setIgnoredGroupsText(event.target.value)} placeholder="123456, 654321" />
            </label>
            <div className="flex gap-1.5">
              <Button variant="brand" size="sm" loading={busy === 'sense-save'} onClick={() => void saveSense()}>保存配置</Button>
              <Button variant="outline" size="sm" loading={busy === 'sense-clear'} onClick={() => void clearEvents()}>清空事件流</Button>
            </div>
          </ExtSection>
          <ExtSection
            title="事件时间线"
            description="按时间倒序；摘要已脱敏。"
            actions={<Input className="w-44" value={senseQuery} onChange={(event) => setSenseQuery(event.target.value)} placeholder="搜索摘要 / 群号" />}
          >
            {visibleEvents.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">暂无匹配事件。</p>
            ) : (
              <div className="max-h-[520px] space-y-2 overflow-y-auto pr-1">
                {visibleEvents.map((event, index) => (
                  <div key={`${event.ts}-${event.kind}-${index}`} className="rounded-xl border border-black/[0.06] px-3 py-2 dark:border-white/[0.07]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-zinc-500">{fmtTime(event.ts, true)}</span>
                      <Badge variant="outline" size="xs">{event.kind}</Badge>
                      <span className="font-mono text-[11px] text-zinc-500">{event.platform ?? '-'} · {event.groupId || '-'}</span>
                      {event.action && <Badge variant="secondary" size="xs">{ACTION_LABEL[event.action] ?? event.action}</Badge>}
                    </div>
                    <p className="mt-1 text-[12.5px] text-zinc-700 dark:text-zinc-300">{event.summary || '—'}</p>
                  </div>
                ))}
              </div>
            )}
          </ExtSection>
        </div>
      )}

      {tab === 'actions' && (
        <>
          {actions.disabled ? (
            <ExtSection title="能力包与待审批">
              <div className="flex items-center gap-2 rounded-xl border border-amber-200/80 bg-amber-50/80 px-3.5 py-3 text-[13px] text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/35 dark:text-amber-200">
                <ShieldAlert className="size-4 shrink-0" />
                {actions.error || 'ext-qq-actions 未启用，动作审计与待审不可用。'}
              </div>
            </ExtSection>
          ) : (
            <ExtSection
              title="能力包与待审批"
              description="高危动作必须先经真人确认；此处与 /qq pending 同源。"
              actions={<Badge variant="warning">{actions.pending?.length ?? 0} 待审</Badge>}
            >
              <div className="flex flex-wrap gap-1">
                {(actions.enabledPacks ?? []).map((pack) => <Badge key={pack} variant="info">{pack}</Badge>)}
              </div>
              {(actions.pending ?? []).length === 0 ? (
                <p className="py-5 text-center text-[13px] text-zinc-500 dark:text-zinc-400">当前没有待审批的 QQ 高危动作。</p>
              ) : (
                <div className="space-y-2">
                  {(actions.pending ?? []).map((op) => (
                    <article key={op.id} className="rounded-xl border border-black/[0.07] px-3.5 py-2.5 dark:border-white/[0.08]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="warning">{op.action}</Badge>
                        <span className="font-mono text-[11px] text-zinc-500">{op.id}</span>
                        <span className="text-[11px] text-zinc-500">{op.sessionId || '-'}</span>
                      </div>
                      <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
                        {JSON.stringify(op.params ?? {}, null, 2)}
                      </pre>
                      <div className="mt-2 flex gap-1.5">
                        <Button variant="success" size="xs" loading={busy === `action-${op.id}`} onClick={() => void decideAction(op, true)}>批准并执行</Button>
                        <Button variant="outline" size="xs" onClick={() => void decideAction(op, false)}>取消</Button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </ExtSection>
          )}

          <ExtSection
            title="动作审计"
            description="参数已脱敏、长文本已截断；最多保留最新 2000 行。"
            actions={
              <>
                <Input className="w-40" value={auditAction} onChange={(event) => setAuditAction(event.target.value)} placeholder="按动作名过滤" />
                <Input className="w-36" value={auditGroup} onChange={(event) => setAuditGroup(event.target.value)} placeholder="按群号过滤" />
                <Button variant="outline" size="xs" onClick={() => void loadAudit()}>筛选</Button>
                <Badge variant="outline">{auditTotal} 条</Badge>
              </>
            }
          >
            {audit.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">暂无审计记录。</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-left text-[12px]">
                  <thead className="text-[12px] text-zinc-500 dark:text-zinc-400">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">时间</th>
                      <th className="py-1.5 pr-3 font-medium">状态</th>
                      <th className="py-1.5 pr-3 font-medium">动作</th>
                      <th className="py-1.5 pr-3 font-medium">操作者</th>
                      <th className="py-1.5 font-medium">群 / 会话</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                    {audit.map((row, index) => (
                      <tr key={`${row.id ?? row.ts}-${index}`}>
                        <td className="py-1.5 pr-3 text-zinc-500">{fmtTime(row.ts)}</td>
                        <td className="py-1.5 pr-3">
                          <Badge variant={row.status === 'executed' ? 'success' : row.status === 'failed' ? 'destructive' : 'warning'} size="xs">
                            {AUDIT_LABEL[row.status] ?? row.status}
                          </Badge>
                        </td>
                        <td className="py-1.5 pr-3 font-mono">{row.action}</td>
                        <td className="py-1.5 pr-3 font-mono text-zinc-500">{row.actorId || '-'}</td>
                        <td className="py-1.5 font-mono text-zinc-500">
                          {String(row.params?.group_id ?? row.sessionId ?? '-')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </ExtSection>
        </>
      )}

      <Modal
        open={Boolean(handling)}
        onOpenChange={(open) => { if (!open) { setHandling(null); setReason(''); } }}
        title={handling?.approve ? '同意这条申请？' : '拒绝这条申请？'}
        description={handling ? `${handling.request.nickname || handling.request.userId || handling.request.id}` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => { setHandling(null); setReason(''); }}>取消</Button>
            <Button
              variant={handling?.approve ? 'success' : 'destructive'}
              size="sm"
              loading={Boolean(handling && busy === `request-${handling.request.id}`)}
              onClick={() => void handleRequest()}
            >
              {handling?.approve ? '同意' : '拒绝'}
            </Button>
          </>
        }
      >
        <label className="space-y-1 text-[12px] font-medium">
          <span>处理备注（拒绝时作为原因）</span>
          <Textarea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
      </Modal>

      <div className="flex items-center gap-2 text-[12px] text-zinc-500 dark:text-zinc-400">
        <Activity className="size-3.5" />
        感知与动作为旁路能力；关闭对应插件时页面会给出可操作提示。
      </div>
    </>
  );
}
