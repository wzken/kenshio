import * as React from 'react';
import { BookOpen, Database, FileText, Pencil, Plus, RefreshCw, Search, Trash2, Upload } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Modal, Select, Textarea } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { api, errorCopy } from '../../lib/utils';
import { KnowledgeImport } from './KnowledgeImport';
import { fetchScopes, type StudioScope } from '../../lib/studio-api';
import { ExtError, ExtKpi, ExtLoading, ExtPageHeader, ExtSection, fmtTime } from './shared';

interface KbBase {
  id: number;
  name: string;
  description?: string;
  scopeKey: string;
  visibility: string;
  botId?: string;
  personaId?: string;
  docCount?: number;
  chunkCount?: number;
  pendingCount?: number;
  params?: { chunkSize?: number; chunkOverlap?: number; topK?: number };
  created_at?: number;
}

interface KbDoc {
  id: number;
  title: string;
  source: string;
  base_id: number;
  revision: number;
  localRecordedAt?: number | null;
  pendingCount?: number;
  chunkCount?: number;
  created_at?: number;
}

interface KbStats {
  docs?: number;
  chunks?: number;
}

interface KbResponse {
  bases?: KbBase[];
  personas?: Identity[];
  docs?: KbDoc[];
  stats?: KbStats;
  vecAvailable?: boolean;
  rebuilding?: boolean;
  config?: { chunkSize?: number; chunkOverlap?: number; topK?: number; injectMode?: string };
}

interface KbHit {
  id: number;
  docId: number;
  revision: number;
  localRecordedAt: number | null;
  localRecordKind: 'import' | 'revision';
  chunkIndex: number;
  page?: number;
  score: number;
  content?: string;
  baseName?: string;
  docTitle?: string;
  source?: string;
}

interface WebPreview {
  url: string;
  title: string;
  content: string;
  sameContent: boolean;
  doc: KbDoc;
  base: KbBase;
}

type WebImportResult = { ok: false; error: string }
  | { ok: true; preview?: false; docId: number }
  | ({ ok: true; preview: true } & Omit<WebPreview, 'doc' | 'base'>);

interface KbChunk {
  id: number;
  index: number;
  page?: number;
  content: string;
  vecStatus: string;
}

const pageSize = 15;
const unbound = { botId: '', personaId: '' };
const emptyBase = { name: '', visibility: 'public', scopeKey: '', ...unbound };
interface Identity { id: string; name: string; knowledgeBaseIds?: number[] }

function IdentityFields({ bots, personas, value, change, baseId, preview }: {
  bots: Identity[]; personas: Identity[]; value: typeof unbound; change: (value: typeof unbound) => void;
  baseId?: number; preview?: boolean;
}) {
  const allowed = personas.find(persona => persona.id === value.personaId)?.knowledgeBaseIds;
  return <div className="space-y-1.5 text-xs">
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {(['botId', 'personaId'] as const).map(key => {
        const choices = key === 'botId' ? bots : personas;
        return <label key={key} className="min-w-0 space-y-1">
          {preview ? '模拟' : '限定'}{key === 'botId' ? '机器人' : '人格'}
          <Select searchable value={value[key]} onValueChange={id => change({ botId: value.botId, personaId: value.personaId, [key]: id })}>
            <option value="">{preview ? (key === 'botId' ? '按作用域推断' : '不指定人格') : '不额外限制'}</option>
            {value[key] && !choices.some(choice => choice.id === value[key]) && <option value={value[key]}>{value[key]}（不可用）</option>}
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name} · {choice.id}</option>)}
          </Select>
        </label>;
      })}
    </div>
    {allowed && <p className="text-amber-600">{!allowed.length ? '该人格已禁用知识库。' : baseId && !allowed.includes(baseId)
      ? '该人格未授权使用此库。' : `该人格只允许 ${allowed.length} 个库；仍需满足作用域和机器人限制。`}</p>}
  </div>;
}

export function KnowledgeBaseView({ pluginName }: { pluginName: string }) {
  const [bases, setBases] = React.useState<KbBase[]>([]);
  const [docs, setDocs] = React.useState<KbDoc[]>([]);
  const [stats, setStats] = React.useState<KbStats>({});
  const [scopes, setScopes] = React.useState<StudioScope[]>([]);
  const [selectedBaseId, setSelectedBaseId] = React.useState(0);
  const [bots, setBots] = React.useState<Identity[]>([]);
  const [personas, setPersonas] = React.useState<Identity[]>([]);
  const [preview, setPreview] = React.useState(unbound);
  const [offset, setOffset] = React.useState(0);
  const [expectedDoc, setExpectedDoc] = React.useState('');
  const [rebuilding, setRebuilding] = React.useState(false);
  const [vectorReady, setVectorReady] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [topK, setTopK] = React.useState('4');
  const [hits, setHits] = React.useState<KbHit[] | null>(null);
  const [searchMeta, setSearchMeta] = React.useState('');
  const [showBaseForm, setShowBaseForm] = React.useState(false);
  const [baseForm, setBaseForm] = React.useState(emptyBase);
  const [editingBase, setEditingBase] = React.useState<KbBase | null>(null);
  const [editBaseForm, setEditBaseForm] = React.useState({ name: '', description: '', chunkSize: '', chunkOverlap: '', topK: '', ...unbound });
  const [uploadTarget, setUploadTarget] = React.useState<{ base: KbBase; doc?: KbDoc }>();
  const [urlForm, setUrlForm] = React.useState<{ url: string; title: string; doc?: KbDoc }>({ url: '', title: '' });
  const [webPreview, setWebPreview] = React.useState<WebPreview>();
  const [webNotice, setWebNotice] = React.useState('');
  const [deletingBase, setDeletingBase] = React.useState<KbBase | null>(null);
  const [deletingDoc, setDeletingDoc] = React.useState<KbDoc | null>(null);
  const [chunkDoc, setChunkDoc] = React.useState<KbDoc | null>(null);
  const [chunks, setChunks] = React.useState<KbChunk[]>([]);
  const [chunksLoading, setChunksLoading] = React.useState(false);

  const selectedBase = bases.find((base) => base.id === selectedBaseId) ?? bases[0];
  const generation = React.useRef(0);

  const load = React.useCallback(async () => {
    const ticket = ++generation.current;
    setLoading(true);
    try {
      const [data, scopeItems] = await Promise.all([
        extApi<KbResponse>(pluginName, 'GET', 'bases'),
        fetchScopes().catch(() => []),
      ]);
      if (ticket !== generation.current) return;
      const nextBases = Array.isArray(data.bases) ? data.bases : [];
      setBases(nextBases);
      setPersonas(data.personas ?? []);
      setRebuilding(Boolean(data.rebuilding));
      setVectorReady(Boolean(data.vecAvailable));
      setStats(data.stats ?? {});
      setScopes(scopeItems);
      setSelectedBaseId((current) => (nextBases.some((base) => base.id === current) ? current : nextBases[0]?.id ?? 0));
      setError('');
    } catch (err) {
      if (ticket === generation.current) setError(errorCopy('知识库加载失败', '请刷新后重试', err));
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }, [pluginName]);

  const refresh = () => {
    if (busy) return;
    setHits(null);
    setSearchMeta('');
    setWebPreview(undefined);
    setWebNotice('');
    setDocs([]);
    // An existing page is a versioned edit target, not a draft for a new import.
    setUrlForm(form => form.doc ? { url: '', title: '' } : form);
    void load();
  };

  React.useEffect(() => {
    void load();
    void api<{bots: (Identity & {platform: string})[]}>('GET', '/api/bots').then(({ bots }) => {
      setBots([{ name: '网页对话', id: 'webchat' }, ...bots.map(bot => ({ name: bot.name,
        id: bot.id === 'default' ? bot.platform : `${bot.platform}-${bot.id}` }))]);
    }).catch(() => setBots([{ name: '网页对话', id: 'webchat' }]));
  }, [load]);

  React.useEffect(() => {
    if (!rebuilding || loading || busy || webPreview) return;
    const timer = setTimeout(() => void load(), 2500);
    return () => clearTimeout(timer);
  }, [load, loading, rebuilding, busy, webPreview]);

  React.useEffect(() => {
    if (!selectedBase) return;
    if (offset && offset >= (selectedBase.docCount ?? 0)) { setOffset(0); return; }
    let active = true;
    const ticket = generation.current;
    void extApi<{ docs: KbDoc[] }>(pluginName, 'GET', `docs?baseId=${selectedBase.id}&offset=${offset}&limit=${pageSize}`)
      .then(data => {
        if (!active || ticket !== generation.current) return;
        setDocs(data.docs);
        setUrlForm(form => {
          if (!form.doc) return form;
          const current = data.docs.find(item => item.id === form.doc?.id && item.base_id === selectedBase.id);
          return current && current.revision === form.doc.revision && current.source === form.doc.source
            ? form : { url: '', title: '' };
        });
      })
      .catch(error => { if (active && ticket === generation.current) { setDocs([]); setError(errorCopy('文档列表加载失败', '请刷新重试', error)); } });
    return () => { active = false; };
  }, [pluginName, selectedBase, offset]);

  React.useEffect(() => {
    setHits(null);
    setExpectedDoc('');
    setTopK(String(selectedBase?.params?.topK ?? 4));
    setPreview({ botId: selectedBase?.botId ?? '', personaId: selectedBase?.personaId ?? '' });
  }, [selectedBase?.id, selectedBase?.botId, selectedBase?.personaId, selectedBase?.params?.topK]);

  const scopeOf = (base: KbBase | undefined): string =>
    base?.scopeKey || (base?.visibility === 'public' ? 'global' : '');

  const createBase = async () => {
    if (!baseForm.name.trim()) {
      setError('知识库名称不能为空');
      return;
    }
    setBusy('create-base');
    try {
      const result = await extApi<{ ok?: boolean; id: number; error?: string }>(pluginName, 'POST', 'bases', {
        name: baseForm.name.trim(),
        botId: baseForm.botId, personaId: baseForm.personaId,
        visibility: baseForm.visibility,
        ...(baseForm.visibility === 'public' ? {} : { scopeKey: baseForm.scopeKey.trim() }),
      });
      if (result.ok === false) {
        setError(result.error || '创建知识库失败');
        return;
      }
      setShowBaseForm(false);
      setBaseForm(emptyBase);
      await load();
      setOffset(0);
      setSelectedBaseId(result.id);
    } catch (err) {
      setError(errorCopy('创建知识库失败', '请检查作用域后重试', err));
    } finally {
      setBusy('');
    }
  };

  const importUrl = async () => {
    if (!selectedBase || !urlForm.url.trim() || (urlForm.doc && selectedBase.id !== urlForm.doc.base_id)) {
      setError('请选择知识库并填写 URL');
      return;
    }
    setBusy('url');
    setWebNotice('');
    setError('');
    try {
      const result = await extApi<WebImportResult>(pluginName, 'POST', 'import-url', {
        baseId: selectedBase.id,
        scopeKey: selectedBase.scopeKey,
        url: urlForm.url.trim(),
        ...(urlForm.doc && { docId: urlForm.doc.id, expectedRevision: urlForm.doc.revision, preview: true }),
        ...(urlForm.title.trim() ? { title: urlForm.title.trim() } : {}),
      });
      if (!result.ok) {
        setError(result.error || 'URL 导入失败');
        return;
      }
      if (result.preview) {
        if (!urlForm.doc || !result.content) throw new Error('未取得网页预览，请刷新列表核对版本');
        setWebPreview({ ...result, doc: urlForm.doc, base: selectedBase });
        return;
      }
      if (urlForm.doc) throw new Error('服务端没有返回预览，请刷新列表核对版本');
      setWebNotice(`已导入文档 #${result.docId}`);
      setUrlForm({ url: '', title: '' });
      setHits(null);
      setOffset(0);
      await load();
    } catch (err) {
      setError(errorCopy('URL 导入失败', '请确认地址可公开访问后重试', err));
    } finally {
      setBusy('');
    }
  };

  const saveWebPreview = async () => {
    if (!webPreview || busy) return;
    const { doc, base, content, title, url } = webPreview;
    setBusy('save-url');
    try {
      const result = await extApi<{ ok: boolean; revision: number; reusedCount: number; chunkCount: number; removedCount: number }>(pluginName, 'POST', 'upload', {
        baseId: base.id, scopeKey: base.scopeKey, docId: doc.id, expectedRevision: doc.revision,
        title, sourceUrl: url, content, format: 'txt',
      });
      if (!result.ok) throw new Error('未确认写入');
      setWebNotice(`文档 #${doc.id} · 本地 v${result.revision} · 共 ${result.chunkCount} 块，复用 ${result.reusedCount} 块，移除 ${result.removedCount} 块`);
      setUrlForm({ url: '', title: '' });
      setHits(null);
      await load();
    } catch (err) {
      setError(errorCopy('更新失败', '请刷新列表并重新核对来源和版本', err));
    } finally {
      setWebPreview(undefined);
      setBusy('');
    }
  };

  const search = async () => {
    if (!query.trim()) {
      setError('请输入检索关键词');
      return;
    }
    const scopeKey = scopeOf(selectedBase);
    if (!scopeKey) {
      setError('请先选择一个带作用域的知识库');
      return;
    }
    setBusy('search');
    setError('');
    setHits(null);
    try {
      const result = await extApi<{ hits?: KbHit[]; usedVector?: boolean; reranked?: boolean }>(
        pluginName,
        'POST',
        'search',
        {
          scopeKey,
          ...preview,
          query: query.trim(),
          topK: Number(topK) || 4,
          ...(selectedBase ? { baseId: selectedBase.id } : {}),
        },
      );
      setHits(Array.isArray(result.hits) ? result.hits : []);
      const rank = (result.hits ?? []).findIndex(hit => hit.docId === Number(expectedDoc)) + 1;
      const quality = expectedDoc ? ` · 目标 #${expectedDoc} ${rank ? `首命中第 ${rank} 位` : '未命中'}` : '';
      setSearchMeta(`${result.usedVector ? '混合召回' : '关键词召回'}${result.reranked ? ' · 已重排' : ''}${quality}`);
    } catch (err) {
      setError(errorCopy('检索失败', '请稍后重试或检查嵌入模型', err));
    } finally {
      setBusy('');
    }
  };

  const removeBase = async () => {
    if (!deletingBase) return;
    setBusy('delete-base');
    try {
      await extApi(pluginName, 'DELETE', `bases/${deletingBase.id}?scopeKey=${encodeURIComponent(deletingBase.scopeKey)}`);
      if (deletingBase.id === selectedBaseId) setUrlForm({ url: '', title: '' });
      setDeletingBase(null);
      await load();
    } catch (err) {
      setError(errorCopy('删除知识库失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const removeDoc = async () => {
    if (!deletingDoc) return;
    setBusy('delete-doc');
    try {
      await extApi(pluginName, 'DELETE', `docs/${deletingDoc.id}?scopeKey=${encodeURIComponent(scopeOf(selectedBase))}`);
      setHits(null);
      if (urlForm.doc?.id === deletingDoc.id) setUrlForm({ url: '', title: '' });
      setDeletingDoc(null);
      await load();
    } catch (err) {
      setError(errorCopy('删除文档失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const reindex = async (doc: KbDoc) => {
    setBusy(`reindex-${doc.id}`);
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', `docs/${doc.id}/reindex`, { scopeKey: scopeOf(selectedBase) });
      if (result.ok === false) setError(result.error || '重建索引失败');
      await load();
    } catch (err) {
      setError(errorCopy('重建索引失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const openEditBase = (base: KbBase) => {
    setEditingBase(base);
    setEditBaseForm({
      name: base.name,
      botId: base.botId ?? '', personaId: base.personaId ?? '',
      description: base.description ?? '',
      chunkSize: base.params?.chunkSize !== undefined ? String(base.params.chunkSize) : '',
      chunkOverlap: base.params?.chunkOverlap !== undefined ? String(base.params.chunkOverlap) : '',
      topK: base.params?.topK !== undefined ? String(base.params.topK) : '',
    });
  };

  const saveEditBase = async () => {
    if (!editingBase || !editBaseForm.name.trim()) {
      setError('知识库名称不能为空');
      return;
    }
    setBusy('edit-base');
    try {
      const params: Record<string, number> = {};
      if (editBaseForm.chunkSize.trim()) params.chunkSize = Number(editBaseForm.chunkSize);
      if (editBaseForm.chunkOverlap.trim()) params.chunkOverlap = Number(editBaseForm.chunkOverlap);
      if (editBaseForm.topK.trim()) params.topK = Number(editBaseForm.topK);
      const res = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'PATCH', `kbs/${editingBase.id}`, {
        name: editBaseForm.name.trim(),
        botId: editBaseForm.botId, personaId: editBaseForm.personaId,
        scopeKey: editingBase.scopeKey,
        description: editBaseForm.description.trim(),
        ...(Object.keys(params).length > 0 ? { params } : {}),
      });
      if (res.ok === false) {
        setError(res.error || '更新知识库失败');
        return;
      }
      setEditingBase(null);
      await load();
    } catch (err) {
      setError(errorCopy('更新知识库失败', '请检查分块大小(100-2000)、重叠(0-400)与召回条数(1-12)后重试', err));
    } finally {
      setBusy('');
    }
  };

  const removeChunk = async (chunk: KbChunk) => {
    if (!chunkDoc) return;
    setBusy(`del-chunk:${chunk.id}`);
    try {
      const res = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'DELETE', `kbs/${chunkDoc.base_id}/chunks/${chunk.id}?scopeKey=${encodeURIComponent(scopeOf(selectedBase))}`);
      if (res.ok === false) {
        setError(res.error || '删除分块失败');
        return;
      }
      setChunks((current) => current.filter((item) => item.id !== chunk.id));
      setHits(null);
      await load();
    } catch (err) {
      setError(errorCopy('删除分块失败', '请稍后重试', err));
    } finally {
      setBusy('');
    }
  };

  const openChunks = async (doc: KbDoc) => {
    const base = bases.find((item) => item.id === doc.base_id);
    const scopeKey = scopeOf(base);
    if (!base || !scopeKey) { setError('无法确认知识库作用域，请刷新后重试。'); return; }
    const viewer = new URLSearchParams({ scopeKey, botId: base.botId ?? '', personaId: base.personaId ?? '' });
    setChunkDoc(doc);
    setChunks([]);
    setChunksLoading(true);
    try {
      const result = await extApi<{ chunks?: KbChunk[]; error?: string }>(
        pluginName,
        'GET',
        `docs/${doc.id}/chunks?${viewer}`,
      );
      setChunks(Array.isArray(result.chunks) ? result.chunks : []);
    } catch (err) {
      setError(errorCopy('分块读取失败', '请检查作用域权限后重试', err));
    } finally {
      setChunksLoading(false);
    }
  };

  const visibleDocs = docs.filter((doc) => doc.base_id === selectedBase?.id);
  const totalDocs = selectedBase?.docCount ?? 0;

  return (
    <>
      <ExtPageHeader
        icon={<BookOpen className="size-4.5" />}
        title="知识库"
        description={`${stats.docs ?? 0} 篇文档 · ${stats.chunks ?? 0} 个分块 · 中文递归分块 + 混合召回`}
        actions={
          <>
            <Button variant="outline" size="sm" loading={loading} disabled={Boolean(busy)} onClick={refresh}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="outline" size="sm" onClick={() => selectedBase && setUploadTarget({ base: selectedBase })} disabled={!selectedBase}>
              <Upload className="size-3.5" />
              导入文档
            </Button>
            <Button variant="brand" size="sm" onClick={() => setShowBaseForm(true)}>
              <Plus className="size-3.5" />
              新建知识库
            </Button>
          </>
        }
      />

      <ExtError message={error} onRetry={refresh} />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <ExtKpi label="知识库" value={bases.length} detail={`${scopes.length} 个可授权作用域`} tone="info" />
        <ExtKpi label="文档" value={stats.docs ?? 0} detail="支持 Office / EPUB 沙箱解析" />
        <ExtKpi label="分块" value={stats.chunks ?? 0} detail={rebuilding ? '向量索引回填中' : vectorReady ? '关键词与语义检索' : '当前仅关键词检索'} tone="success" />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[280px_1fr]">
        <ExtSection
          title="知识库"
          description="选择后查看文档、检索与导入。"
          actions={<Badge variant="outline">{bases.length}</Badge>}
        >
          {loading && bases.length === 0 ? (
            <ExtLoading />
          ) : bases.length === 0 ? (
            <EmptyState
              icon={<Database className="size-4.5" />}
              title="还没有知识库"
              description="先创建一个公共库或群聊/私聊作用域库。"
              action={<Button variant="brand" size="sm" onClick={() => setShowBaseForm(true)}>新建</Button>}
            />
          ) : (
            <div className="space-y-1.5">
              {bases.map((base) => {
                const active = base.id === selectedBase?.id;
                return (
                  <div
                    key={base.id}
                    className={`group flex items-start justify-between gap-2 rounded-xl border px-3 py-2.5 transition-colors ${
                      active
                        ? 'border-teal-300/80 bg-teal-50/70 dark:border-teal-800/70 dark:bg-teal-950/30'
                        : 'border-black/[0.06] hover:bg-black/[0.025] dark:border-white/[0.07] dark:hover:bg-white/[0.03]'
                    }`}
                  >
                    <button type="button" disabled={busy === 'search' || busy === 'url'} className="min-w-0 flex-1 text-left" onClick={() => { setOffset(0); setSelectedBaseId(base.id); setUrlForm({ url: '', title: '' }); setWebNotice(''); }}>
                      <div className="truncate text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{base.name}</div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">{scopeOf(base) || '—'}</div>
                      <div className="mt-1 flex flex-wrap gap-1">
                        <Badge variant={base.visibility === 'public' ? 'info' : 'secondary'} size="xs">{base.visibility}</Badge>
                        <Badge variant="outline" size="xs">{base.docCount ?? 0} 篇</Badge>
                        <Badge variant="outline" size="xs">{base.chunkCount ?? 0} 块</Badge>
                        {base.botId && <Badge variant="outline" size="xs">机器人 {base.botId}</Badge>}
                        {base.personaId && <Badge variant="outline" size="xs">人格 {base.personaId}</Badge>}
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button variant="ghost" size="icon" onClick={() => openEditBase(base)} aria-label="编辑知识库">
                        <Pencil className="size-3.5 text-zinc-500" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => setDeletingBase(base)} aria-label="删除知识库">
                        <Trash2 className="size-3.5 text-red-500" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </ExtSection>

        <div className="space-y-4">
          <ExtSection
            title={selectedBase ? `${selectedBase.name} · 文档` : '文档'}
            description={selectedBase ? `#${selectedBase.id} · ${selectedBase.scopeKey} · ${selectedBase.pendingCount ?? 0} 块待向量化` : '选择知识库后导入资料。'}
            actions={<Badge variant="outline">{totalDocs} 篇</Badge>}
          >
            {visibleDocs.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">该知识库还没有文档。</p>
            ) : (
              <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                {visibleDocs.map((doc) => (
                  <div key={doc.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <div className="min-w-0 max-w-full">
                      <div className="truncate text-[13px] font-medium text-zinc-800 dark:text-zinc-100">{doc.title}</div>
                      <div className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">{doc.source || '—'}</div>
                      <div className="text-[11.5px] text-zinc-500 dark:text-zinc-400">
                        #{doc.id} · v{doc.revision} · {doc.chunkCount ?? 0} 块 · 向量 {Number(doc.chunkCount) - Number(doc.pendingCount)}/{doc.chunkCount}
                        {` · 本地${doc.revision > 1 ? '修订' : '入库'} ${doc.localRecordedAt ? fmtTime(doc.localRecordedAt) : '时间未知'}`}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button variant="ghost" size="xs" onClick={() => selectedBase && setUploadTarget({ base: selectedBase, doc })}>更新</Button>
                      <Button variant="ghost" size="xs" onClick={() => void openChunks(doc)}>
                        <FileText className="size-3.5" />
                        分块
                      </Button>
                      <Button variant="ghost" size="xs" loading={busy === `reindex-${doc.id}`} onClick={() => void reindex(doc)}>
                        <RefreshCw className="size-3.5" />
                        重建
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => setDeletingDoc(doc)} aria-label="删除文档">
                        <Trash2 className="size-3.5 text-red-500" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {totalDocs > pageSize && <div className="flex items-center justify-end gap-2 text-xs">
              <Button variant="outline" size="xs" disabled={!offset} onClick={() => setOffset(offset - pageSize)}>上一页</Button>
              {offset / pageSize + 1} / {Math.ceil(totalDocs / pageSize)}
              <Button variant="outline" size="xs" disabled={offset + pageSize >= totalDocs} onClick={() => setOffset(offset + pageSize)}>下一页</Button>
            </div>}
          </ExtSection>

          <ExtSection title="网页导入" description="仅在点击时访问公开 HTTP(S) 网页。选择原文档可先核对网页正文，再确认更新。">
            <Select aria-label="网页导入目标" value={urlForm.doc?.id ?? ''} onValueChange={id => {
              const doc = visibleDocs.find(item => item.id === Number(id));
              setWebNotice('');
              setUrlForm({ doc, url: doc?.source ?? '', title: doc?.title ?? '' });
            }}>
              <option value="">新增网页文档</option>
              {visibleDocs.filter(doc => /^https?:\/\//i.test(doc.source)).map(doc => <option value={doc.id} key={doc.id}>更新 #{doc.id} · {doc.title}</option>)}
            </Select>
            <div className="flex flex-wrap items-end gap-2">
              <Input className="min-w-[200px] flex-1" aria-label="公开网页地址" readOnly={!!urlForm.doc} value={urlForm.url} onChange={(event) => setUrlForm({ ...urlForm, url: event.target.value })} placeholder="https://example.com/docs" />
              <Input className="w-48" value={urlForm.title} onChange={(event) => setUrlForm({ ...urlForm, title: event.target.value })} placeholder="标题（可选）" />
              <Button variant="outline" size="sm" loading={busy === 'url'} disabled={!selectedBase || !urlForm.url.trim()} onClick={() => void importUrl()}>
                {urlForm.doc ? `核对原链接 #${urlForm.doc.id}` : '抓取入库'}
              </Button>
            </div>
            {webNotice && <p role="status" className="text-xs text-teal-600">{webNotice}</p>}
          </ExtSection>

          <ExtSection title="召回测试" description="只检索当前库的本地快照，不访问原网页。入库和修订时间不是来源发布时间，不能据此判断是否最新。">
            <IdentityFields bots={bots} personas={personas} preview value={preview} baseId={selectedBase?.id} change={next => { setHits(null); setPreview(next); }} />
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-[220px] flex-1 space-y-1 text-[12px] font-medium">
                <span>关键词 / 问题</span>
                <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="例如：群规里的禁言规则" />
              </label>
              <label className="w-28 space-y-1 text-[12px] font-medium">
                <span>预期文档 #</span>
                <Input type="number" min={1} placeholder="可选" value={expectedDoc} onChange={event => setExpectedDoc(event.target.value)} />
              </label>
              <label className="w-28 space-y-1 text-[12px] font-medium">
                <span>Top K</span>
                <Input type="number" min={1} max={20} value={topK} onChange={(event) => setTopK(event.target.value)} />
              </label>
              <Button variant="brand" size="sm" loading={busy === 'search'} onClick={() => void search()}>
                <Search className="size-3.5" />
                检索
              </Button>
            </div>
            {hits && (
              <div className="space-y-2">
                <div className="text-[12px] text-zinc-500 dark:text-zinc-400">
                  命中 {hits.length} 条{searchMeta ? ` · ${searchMeta}` : ''}
                </div>
                {hits.length === 0 ? (
                  <p className="py-4 text-center text-[13px] text-zinc-500 dark:text-zinc-400">没有命中可引用的分块。请检查关键词、可见范围或补充资料。</p>
                ) : (
                  hits.map((hit) => (
                    <article key={hit.id} className="rounded-xl border border-black/[0.06] bg-zinc-50/60 px-3.5 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.025]">
                      <div className="flex flex-wrap items-center gap-1.5">
                         <Badge variant="info" size="xs" className="min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere]">{hit.docTitle || `#${hit.id}`}</Badge>
                         <Badge variant="outline" size="xs" className="min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere]">{hit.baseName || '-'}</Badge>
                        <span className="text-xs">文档 #{hit.docId} v{hit.revision} · 分块 {hit.chunkIndex} (#{hit.id}){hit.page ? ` · 第 ${hit.page} 页` : ''}</span>
                        <span className="text-xs">本地{hit.localRecordKind === 'revision' ? '修订' : '入库'} {hit.localRecordedAt ? fmtTime(hit.localRecordedAt) : '时间未知'}</span>
                        <span className="font-mono text-[11px] text-zinc-500">score={hit.score.toFixed(4)}</span>
                      </div>
                      {hit.source && hit.source !== 'upload' && <p className="mt-1 break-all text-xs text-zinc-500">来源：{hit.source}</p>}
                      <p className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-zinc-700 [overflow-wrap:anywhere] dark:text-zinc-300">
                        {hit.content || '（无内容）'}
                      </p>
                    </article>
                  ))
                )}
              </div>
            )}
          </ExtSection>
        </div>
      </div>

      <Modal
        open={showBaseForm}
        onOpenChange={setShowBaseForm}
        title="新建知识库"
        description="公共库默认对所有会话可见；机器人和人格限制只会缩小可见范围。"
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setShowBaseForm(false)}>取消</Button>
            <Button variant="brand" size="sm" loading={busy === 'create-base'} onClick={() => void createBase()}>创建</Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="space-y-1 text-[12px] font-medium">
            <span>名称</span>
            <Input value={baseForm.name} onChange={(event) => setBaseForm({ ...baseForm, name: event.target.value })} placeholder="群规手册" />
          </label>
          <label className="space-y-1 text-[12px] font-medium">
            <span>可见性</span>
            <Select
              value={baseForm.visibility}
              onChange={(event) => setBaseForm({ ...baseForm, visibility: event.target.value })}
            >
              <option value="public">public · 公共</option>
              <option value="group_shared">group_shared · 群共享</option>
              <option value="private">private · 私聊</option>
            </Select>
          </label>
          <IdentityFields bots={bots} personas={personas} value={baseForm} change={next => setBaseForm({ ...baseForm, ...next })} />
          {baseForm.visibility !== 'public' && (
            <label className="space-y-1 text-[12px] font-medium">
              <span>作用域</span>
              <Input className="font-mono" value={baseForm.scopeKey} onChange={(event) => setBaseForm({ ...baseForm, scopeKey: event.target.value })} placeholder="qq:group:123456" />
              {scopes.length > 0 && (
                <Select value="" onChange={(event) => setBaseForm({ ...baseForm, scopeKey: event.target.value })} selectSize="sm">
                  <option value="">从已授权作用域选择</option>
                  {scopes.map((scope) => <option key={scope.scopeKey} value={scope.scopeKey}>{scope.scopeKey}</option>)}
                </Select>
              )}
            </label>
          )}
        </div>
      </Modal>

      {uploadTarget && <KnowledgeImport pluginName={pluginName} {...uploadTarget} close={() => setUploadTarget(undefined)}
        refresh={async () => { setHits(null); if (!uploadTarget.doc) setOffset(0); await load(); }} />}

      {webPreview && <Modal open size="lg" preventClose={busy === 'save-url'} onClose={() => setWebPreview(undefined)}
        title={`核对原链接 · #${webPreview.doc.id} v${webPreview.doc.revision}`}
        description={`${webPreview.base.name} · ${webPreview.base.scopeKey} · 尚未写入`}
        footer={<>
          <Button variant="outline" size="sm" disabled={!!busy} onClick={() => setWebPreview(undefined)}>关闭</Button>
          <Button variant="brand" size="sm" loading={busy === 'save-url'} disabled={webPreview.sameContent && webPreview.title === webPreview.doc.title}
            onClick={() => void saveWebPreview()}>确认替换并增量索引</Button>
        </>}>
        <div className="space-y-2 break-all text-xs">
          <p className="[overflow-wrap:anywhere]">{webPreview.title} · {webPreview.url}</p>
          <p>{webPreview.sameContent ? '本次提取的正文与入库时相同。' : '正文有变化或原文不完整。确认后将用下方正文替换原文，复用未变分块。'}</p>
          <Textarea readOnly rows={12} aria-label="本次抓取的网页正文" value={webPreview.content} />
        </div>
      </Modal>}

      <Modal
        open={Boolean(chunkDoc)}
        onOpenChange={(open) => { if (!open) setChunkDoc(null); }}
        title={chunkDoc ? `分块预览 · ${chunkDoc.title}` : '分块预览'}
        description={`${chunks.length} 个分块`}
        size="lg"
        footer={<Button variant="outline" size="sm" onClick={() => setChunkDoc(null)}>关闭</Button>}
      >
        {chunksLoading ? (
          <ExtLoading label="正在读取分块…" />
        ) : chunks.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">没有可见分块。</p>
        ) : (
          <div className="max-h-[60vh] space-y-2 overflow-y-auto pr-1">
            {chunks.map((chunk) => (
              <article key={chunk.id} className="rounded-xl border border-black/[0.06] px-3 py-2 dark:border-white/[0.08]">
                <div className="mb-1 flex items-center justify-between gap-2 text-[12px] text-zinc-500 dark:text-zinc-400">
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" size="xs">分块 {chunk.index} (#{chunk.id})</Badge>
                    {chunk.page && <span>第 {chunk.page} 页</span>}
                    <span className="font-mono">{chunk.vecStatus}</span>
                    <span className="tabular-nums">{chunk.content.length} 字</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="xs"
                    loading={busy === `del-chunk:${chunk.id}`}
                    onClick={() => void removeChunk(chunk)}
                    aria-label={`删除分块 #${chunk.index}`}
                  >
                    <Trash2 className="size-3.5 text-red-500" />
                    删除
                  </Button>
                </div>
                <Textarea readOnly rows={4} value={chunk.content} className="font-mono text-[12px]" />
              </article>
            ))}
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(editingBase)}
        onOpenChange={(open) => { if (!open && busy !== 'edit-base') setEditingBase(null); }}
        title="编辑知识库"
        description={editingBase ? `ID ${editingBase.id} · 修改分块与召回参数` : undefined}
        size="md"
        footer={
          <>
            <Button variant="outline" size="sm" disabled={busy === 'edit-base'} onClick={() => setEditingBase(null)}>取消</Button>
            <Button variant="brand" size="sm" loading={busy === 'edit-base'} onClick={() => void saveEditBase()}>保存</Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="space-y-1 text-[12px] font-medium">
            <span>名称</span>
            <Input value={editBaseForm.name} onChange={(event) => setEditBaseForm({ ...editBaseForm, name: event.target.value })} />
          </label>
          <label className="space-y-1 text-[12px] font-medium">
            <span>描述（可选）</span>
            <Input value={editBaseForm.description} onChange={(event) => setEditBaseForm({ ...editBaseForm, description: event.target.value })} placeholder="知识库用途说明" />
          </label>
          <IdentityFields bots={bots} personas={personas} value={editBaseForm} baseId={editingBase?.id} change={next => setEditBaseForm({ ...editBaseForm, ...next })} />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-[12px] font-medium">
              <span>分块字数</span>
              <Input type="number" min={100} max={2000} value={editBaseForm.chunkSize} onChange={(event) => setEditBaseForm({ ...editBaseForm, chunkSize: event.target.value })} placeholder="默认" />
            </label>
            <label className="space-y-1 text-[12px] font-medium">
              <span>分块重叠</span>
              <Input type="number" min={0} max={400} value={editBaseForm.chunkOverlap} onChange={(event) => setEditBaseForm({ ...editBaseForm, chunkOverlap: event.target.value })} placeholder="默认" />
            </label>
            <label className="space-y-1 text-[12px] font-medium">
              <span>召回条数</span>
              <Input type="number" min={1} max={12} value={editBaseForm.topK} onChange={(event) => setEditBaseForm({ ...editBaseForm, topK: event.target.value })} placeholder="默认" />
            </label>
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(deletingBase)}
        onOpenChange={(open) => { if (!open) setDeletingBase(null); }}
        title="删除知识库？"
        description={deletingBase ? `「${deletingBase.name}」及其全部文档/分块会被删除。` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeletingBase(null)}>取消</Button>
            <Button variant="destructive" size="sm" loading={busy === 'delete-base'} onClick={() => void removeBase()}>删除</Button>
          </>
        }
      >
        <p className="text-[13px] text-zinc-600 dark:text-zinc-300">此操作不可撤销。</p>
      </Modal>

      <Modal
        open={Boolean(deletingDoc)}
        onOpenChange={(open) => { if (!open) setDeletingDoc(null); }}
        title="删除文档？"
        description={deletingDoc ? `「${deletingDoc.title}」会从知识库中移除。` : undefined}
        size="sm"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setDeletingDoc(null)}>取消</Button>
            <Button variant="destructive" size="sm" loading={busy === 'delete-doc'} onClick={() => void removeDoc()}>删除</Button>
          </>
        }
      >
        <p className="text-[13px] text-zinc-600 dark:text-zinc-300">此操作不可撤销。</p>
      </Modal>
    </>
  );
}
