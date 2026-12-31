import * as React from 'react';
import { BadgeCheck, FlaskConical, MessagesSquare, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, Modal, Select, Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { errorCopy } from '../../lib/utils';
import { fetchScopes, type StudioScope } from '../../lib/studio-api';
import { ExtError, ExtLoading, ExtPageHeader, ExtSection, fmtTime } from './shared';

type PersonaTab = 'evolution' | 'style';

type ActionResult = { ok: true } | { ok: false; error: string };

interface Proposal {
  id: string;
  personaId: string;
  personaName?: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  rationale?: string;
  blockContent?: string;
  createdAt?: number;
  decidedAt?: number;
}

interface LearnedFeature {
  id: string;
  scopeKey: string;
  goal?: string;
  confidence?: number;
  generatedAt?: number;
  sampleCount?: number;
  summary?: string;
  review?: string;
}

interface LearnSummary {
  ok?: boolean;
  error?: string;
  disabled?: boolean;
  totalSamples?: number;
  byScope?: Array<{ scopeKey: string; samples: number }>;
  features?: LearnedFeature[];
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已拒绝',
  cancelled: '已取消',
};

export function PersonaEvolutionView({ pluginName }: { pluginName: string }) {
  const [tab, setTab] = React.useState<PersonaTab>('evolution');
  const [proposals, setProposals] = React.useState<Proposal[]>([]);
  const [learn, setLearn] = React.useState<LearnSummary>({});
  const [scopes, setScopes] = React.useState<StudioScope[]>([]);
  const [status, setStatus] = React.useState('pending');
  const [learnScope, setLearnScope] = React.useState('');
  const [loading, setLoading] = React.useState<Partial<Record<PersonaTab, boolean>>>({ evolution: true });
  const loadRequests = React.useRef({ evolution: 0, style: 0 });
  const [loadError, setLoadError] = React.useState<Partial<Record<PersonaTab, string>>>({});
  const [busy, setBusy] = React.useState('');
  const [error, setError] = React.useState('');
  const [deciding, setDeciding] = React.useState<{ proposal: Proposal; decision: 'approve' | 'reject' } | null>(null);

  const load = React.useCallback(async (section: PersonaTab) => {
    const request = ++loadRequests.current[section];
    const isCurrent = () => request === loadRequests.current[section];
    setLoading((current) => ({ ...current, [section]: true }));
    setLoadError((current) => ({ ...current, [section]: undefined }));
    try {
      if (section === 'evolution') {
        const data = await extApi<{ proposals?: Proposal[] }>(pluginName, 'GET', `proposals?limit=50${status ? `&status=${status}` : ''}`);
        if (isCurrent()) setProposals(data.proposals ?? []);
      } else {
        const data = await extApi<LearnSummary>(pluginName, 'GET', `learn/summary${learnScope ? `?scopeKey=${encodeURIComponent(learnScope)}` : ''}`);
        if (isCurrent()) setLearn(data);
      }
    } catch (err) {
      if (isCurrent()) setLoadError((current) => ({ ...current, [section]: errorCopy('页面加载失败', '请刷新后重试', err) }));
    } finally {
      if (isCurrent()) setLoading((current) => ({ ...current, [section]: false }));
    }
  }, [learnScope, pluginName, status]);

  React.useEffect(() => {
    void load(tab);
  }, [load, tab]);

  React.useEffect(() => {
    let active = true;
    void fetchScopes().then((items) => {
      if (active) setScopes(items);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const refresh = () => {
    setError('');
    void load(tab);
  };

  const decide = async () => {
    if (!deciding) return;
    setBusy(`decide-${deciding.proposal.id}`);
    setError('');
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `proposals/${encodeURIComponent(deciding.proposal.id)}/decide`,
        { decision: deciding.decision, note: deciding.decision === 'approve' ? 'webui approve' : 'webui reject' },
      );
      if (result.ok === false) {
        setError(result.error || '裁决失败');
        return;
      }
      setDeciding(null);
      await load('evolution');
    } catch (err) {
      setError(errorCopy('裁决失败', '请刷新提案后重试', err));
    } finally {
      setBusy('');
    }
  };

  const rollback = async (proposal: Proposal) => {
    setBusy(`rollback-${proposal.id}`);
    setError('');
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(
        pluginName,
        'POST',
        `proposals/${encodeURIComponent(proposal.id)}/rollback`,
        {},
      );
      if (result.ok === false) {
        setError(result.error || '回滚失败');
        return;
      }
      await load('evolution');
    } catch (err) {
      setError(errorCopy('回滚失败', '请刷新后重试', err));
    } finally {
      setBusy('');
    }
  };

  const runLearn = async () => {
    if (!learnScope) {
      setError('请选择要学习的群聊作用域');
      return;
    }
    setBusy('learn');
    setError('');
    try {
      const result = await extApi<{ ok?: boolean; message?: string; error?: string }>(
        pluginName,
        'POST',
        'learn',
        { scopeKey: learnScope },
      );
      if (result.ok === false) {
        setError(result.error || result.message || '特征学习失败');
        return;
      }
      await load('style');
    } catch (err) {
      setError(errorCopy('特征学习失败', '请检查模型配置或稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const propose = async (feature: LearnedFeature) => {
    setBusy(`propose-${feature.id}`);
    setError('');
    try {
      const result = await extApi<{ ok?: boolean; message?: string; error?: string }>(
        pluginName,
        'POST',
        'learn/propose',
        { featureId: feature.id },
      );
      if (result.ok === false) {
        setError(result.error || result.message || '提交提案失败');
        return;
      }
      setStatus('pending');
      setTab('evolution');
    } catch (err) {
      setError(errorCopy('提交提案失败', '请确认人格演化插件已启用', err));
    } finally {
      setBusy('');
    }
  };

  const deleteFeature = async (feature: LearnedFeature) => {
    setBusy(`feature-${feature.id}`);
    setError('');
    try {
      const result = await extApi<ActionResult>(pluginName, 'DELETE', `learn/features/${encodeURIComponent(feature.id)}`);
      if (!result.ok) throw new Error(result.error);
      await load('style');
    } catch (err) {
      setError(errorCopy('删除特征失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const clearSamples = async () => {
    setBusy('clear-samples');
    setError('');
    try {
      const result = await extApi<ActionResult>(pluginName, 'POST', 'learn/samples/clear', learnScope ? { scopeKey: learnScope } : {});
      if (!result.ok) throw new Error(result.error);
      await load('style');
    } catch (err) {
      setError(errorCopy('清空样本失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const features = Array.isArray(learn.features) ? learn.features : [];
  const visibleError = error || loadError[tab];

  return (
    <>
      <ExtPageHeader
        icon={<FlaskConical className="size-4.5" />}
        title="人格演化与学习"
        description="从群聊中提炼风格，审批或回滚人格提案。"
        actions={
          <>
            <Button variant="outline" size="sm" loading={loading[tab]} onClick={refresh}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <a href="#cognitive/personas" className="text-sm text-teal-700 hover:underline dark:text-teal-400">管理人格与会话绑定</a>
          </>
        }
      />

      <Tabs value={tab} onValueChange={(value) => {
        if (value === 'evolution' || value === 'style') {
          setError('');
          setTab(value);
        }
      }}>
        <TabsList aria-label="人格演化与学习" className="w-full self-start sm:w-fit">
          <TabsTrigger value="evolution" className="flex-1 px-2.5 whitespace-nowrap sm:flex-none sm:px-3">
            <FlaskConical className="hidden size-3.5 sm:block" /> 演化提案
          </TabsTrigger>
          <TabsTrigger value="style" className="flex-1 px-2.5 whitespace-nowrap sm:flex-none sm:px-3">
            <MessagesSquare className="hidden size-3.5 sm:block" /> 群聊风格
          </TabsTrigger>
        </TabsList>

        {visibleError && <div role="alert" className="mt-3"><ExtError message={visibleError} onRetry={refresh} /></div>}

        <TabsContent value="evolution">
          <ExtSection
            title="演化提案"
            description="批准会立即应用一次并记录回滚快照。"
            actions={
              <Select aria-label="提案状态" value={status} onChange={(event) => setStatus(event.target.value)} selectSize="sm" wrapperClassName="w-32">
                <option value="pending">待审批</option>
                <option value="approved">已批准</option>
                <option value="rejected">已拒绝</option>
                <option value="">全部</option>
              </Select>
            }
          >
            {(loading.evolution ?? true) ? (
              <ExtLoading />
            ) : proposals.length === 0 ? (
              <EmptyState icon={<Sparkles className="size-4.5" />} title="没有提案" description="学习特征后可生成人格演化提案。" />
            ) : (
              <div className="space-y-2">
                {proposals.map((proposal) => (
                  <article key={proposal.id} className="rounded-xl border border-black/[0.07] px-3.5 py-3 dark:border-white/[0.08]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-zinc-500">{proposal.id}</span>
                      <Badge
                        variant={proposal.status === 'pending' ? 'warning' : proposal.status === 'approved' ? 'success' : 'destructive'}
                      >
                        {STATUS_LABEL[proposal.status] ?? proposal.status}
                      </Badge>
                      <Badge variant="outline">{proposal.personaName || proposal.personaId}</Badge>
                      {proposal.createdAt && <span className="text-[11px] text-zinc-500">{fmtTime(proposal.createdAt)}</span>}
                    </div>
                    <p className="mt-1.5 text-[12.5px] text-zinc-600 dark:text-zinc-300">{proposal.rationale || '（无理由）'}</p>
                    {proposal.blockContent && (
                      <pre className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-zinc-50 p-2 font-mono text-[11.5px] text-zinc-700 dark:bg-white/[0.03] dark:text-zinc-300">
                        {proposal.blockContent}
                      </pre>
                    )}
                    {proposal.status === 'pending' && (
                      <div className="mt-2 flex gap-1.5">
                        <Button variant="success" size="xs" disabled={Boolean(busy)} loading={busy === `decide-${proposal.id}`} onClick={() => setDeciding({ proposal, decision: 'approve' })}>
                          <BadgeCheck className="size-3.5" />
                          批准
                        </Button>
                        <Button variant="outline" size="xs" disabled={Boolean(busy)} onClick={() => setDeciding({ proposal, decision: 'reject' })}>
                          拒绝
                        </Button>
                      </div>
                    )}
                    {proposal.status === 'approved' && (
                      <Button variant="outline" size="xs" className="mt-2" disabled={Boolean(busy)} loading={busy === `rollback-${proposal.id}`} onClick={() => void rollback(proposal)}>
                        回滚到应用前
                      </Button>
                    )}
                  </article>
                ))}
              </div>
            )}
          </ExtSection>
        </TabsContent>

        <TabsContent value="style">
          <ExtSection title="风格学习" description={learn.ok ? `已收集 ${learn.totalSamples ?? 0} 条样本，生成 ${features.length} 条特征。` : undefined}>
            {(loading.style ?? true) ? (
              <ExtLoading label="正在加载风格特征…" />
            ) : learn.ok === false ? (
              <ExtError message={learn.disabled ? '群聊风格学习未启用。请在扩展中心启用人格学习后重试。' : errorCopy('风格特征读取失败', '请刷新后重试', learn.error)} onRetry={refresh} />
            ) : <>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-[1_1_13rem] space-y-1 text-[12px] font-medium">
                  <span>学习作用域</span>
                  <Select aria-label="学习作用域" value={learnScope} onChange={(event) => setLearnScope(event.target.value)} selectSize="sm">
                    <option value="">全部 / 未指定</option>
                    {learn.byScope?.map((row) => (
                      <option key={row.scopeKey} value={row.scopeKey}>{row.scopeKey}（{row.samples}）</option>
                    ))}
                    {scopes.filter((scope) => !learn.byScope?.some((row) => row.scopeKey === scope.scopeKey)).map((scope) => (
                      <option key={scope.scopeKey} value={scope.scopeKey}>{scope.scopeKey}</option>
                    ))}
                  </Select>
                </div>
                <Button variant="brand" size="sm" disabled={Boolean(busy) || !learnScope} loading={busy === 'learn'} onClick={() => void runLearn()}>开始学习</Button>
                <Button variant="outline" size="sm" disabled={Boolean(busy)} loading={busy === 'clear-samples'} onClick={() => void clearSamples()}>清空样本</Button>
              </div>
              {features.length === 0 ? (
                <p className="py-4 text-center text-[13px] text-zinc-500 dark:text-zinc-400">还没有捕获到风格特征。</p>
              ) : (
                <div className="space-y-2">
                  {features.map((feature) => (
                    <article key={feature.id} className="rounded-xl border border-black/[0.06] px-3 py-2.5 dark:border-white/[0.07]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="info" size="xs">{feature.scopeKey}</Badge>
                        <span className="text-[11px] text-zinc-500">置信度 {Number(feature.confidence ?? 0).toFixed(2)}</span>
                        <span className="text-[11px] text-zinc-500">{feature.sampleCount ?? 0} 样本</span>
                        {feature.generatedAt && <span className="text-[11px] text-zinc-500">{fmtTime(feature.generatedAt)}</span>}
                      </div>
                      <p className="mt-1 text-[12.5px] text-zinc-700 dark:text-zinc-300">{feature.summary || feature.goal || '—'}</p>
                      <div className="mt-2 flex gap-1.5">
                        <Button variant="outline" size="xs" disabled={Boolean(busy)} loading={busy === `propose-${feature.id}`} onClick={() => void propose(feature)}>
                          生成提案
                        </Button>
                        <Button variant="ghost" size="xs" disabled={Boolean(busy)} loading={busy === `feature-${feature.id}`} onClick={() => void deleteFeature(feature)}>
                          <Trash2 className="size-3.5 text-red-500" />
                          删除
                        </Button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </>}
          </ExtSection>
        </TabsContent>
      </Tabs>

      <Modal
        open={Boolean(deciding)}
        onOpenChange={(open) => { if (!open) setDeciding(null); }}
        title={deciding?.decision === 'approve' ? '批准并应用提案？' : '拒绝提案？'}
        description={deciding ? `${deciding.proposal.id} · ${deciding.proposal.personaName || deciding.proposal.personaId}` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeciding(null)}>取消</Button>
            <Button
              variant={deciding?.decision === 'approve' ? 'success' : 'destructive'}
              size="sm"
              loading={Boolean(deciding && busy === `decide-${deciding.proposal.id}`)}
              onClick={() => void decide()}
            >
              {deciding?.decision === 'approve' ? '批准并应用' : '拒绝'}
            </Button>
          </>
        }
      >
        <p className="text-[13px] leading-relaxed text-zinc-600 dark:text-zinc-300">
          {deciding?.decision === 'approve'
            ? '批准后会立即修改人格正文并保存演化前快照，可在提案列表回滚。'
            : '拒绝不会修改人格正文。'}
        </p>
      </Modal>
    </>
  );
}
