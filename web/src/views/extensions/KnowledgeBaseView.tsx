import * as React from 'react';
import { BookOpen, Database, FileText, Pencil, Plus, RefreshCw, Search, Trash2, Upload } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Modal, Select, Textarea } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { api, errorCopy } from '../../lib/utils';
import { ExtError, ExtKpi, ExtLoading, ExtPageHeader, ExtSection, fmtTime } from './shared';

interface KbBase {
  id: number;
  name: string;
  description?: string;
  scopeKey: string;
  visibility: string;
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
  chunkCount?: number;
  created_at?: number;
}

interface KbStats {
  docs?: number;
  chunks?: number;
}

interface KbResponse {
  bases?: KbBase[];
  docs?: KbDoc[];
  stats?: KbStats;
  vecAvailable?: boolean;
  rebuilding?: boolean;
  config?: { chunkSize?: number; chunkOverlap?: number; topK?: number; injectMode?: string };
}

interface KbHit {
  id: number;
  score: number;
  content?: string;
  baseName?: string;
  docTitle?: string;
  source?: string;
}

interface KbChunk {
  id: number;
  index: number;
  content: string;
  vecStatus: string;
}

interface ScopeRow {
  scopeKey: string;
  atoms?: number;
}

const TEXT_EXTS = new Set(['md', 'txt', 'json', 'csv', 'html', 'htm']);
const BINARY_EXTS = new Set(['pdf', 'docx', 'xlsx', 'epub']);

function extOf(name: string): string {
  const match = name.toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return match?.[1] ?? '';
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? '');
      resolve(raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw);
    };
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

export function KnowledgeBaseView({ pluginName }: { pluginName: string }) {
  const [bases, setBases] = React.useState<KbBase[]>([]);
  const [docs, setDocs] = React.useState<KbDoc[]>([]);
  const [stats, setStats] = React.useState<KbStats>({});
  const [scopes, setScopes] = React.useState<ScopeRow[]>([]);
  const [selectedBaseId, setSelectedBaseId] = React.useState(0);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [topK, setTopK] = React.useState('4');
  const [hits, setHits] = React.useState<KbHit[] | null>(null);
  const [searchMeta, setSearchMeta] = React.useState('');
  const [showBaseForm, setShowBaseForm] = React.useState(false);
  const [baseForm, setBaseForm] = React.useState({ name: '', visibility: 'public', scopeKey: '' });
  const [editingBase, setEditingBase] = React.useState<KbBase | null>(null);
  const [editBaseForm, setEditBaseForm] = React.useState({ name: '', description: '', chunkSize: '', chunkOverlap: '', topK: '' });
  const [showUpload, setShowUpload] = React.useState(false);
  const [uploadFile, setUploadFile] = React.useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = React.useState('');
  const [urlForm, setUrlForm] = React.useState({ url: '', title: '' });
  const [deletingBase, setDeletingBase] = React.useState<KbBase | null>(null);
  const [deletingDoc, setDeletingDoc] = React.useState<KbDoc | null>(null);
  const [chunkDoc, setChunkDoc] = React.useState<KbDoc | null>(null);
  const [chunks, setChunks] = React.useState<KbChunk[]>([]);
  const [chunksLoading, setChunksLoading] = React.useState(false);

  const selectedBase = bases.find((base) => base.id === selectedBaseId) ?? bases[0];

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const [data, scopeData] = await Promise.all([
        extApi<KbResponse>(pluginName, 'GET', 'bases'),
        api<{ scopes?: ScopeRow[] }>('GET', '/api/cognitive/scopes').catch(() => ({ scopes: [] as ScopeRow[] })),
      ]);
      const nextBases = Array.isArray(data.bases) ? data.bases : [];
      setBases(nextBases);
      setDocs(Array.isArray(data.docs) ? data.docs : []);
      setStats(data.stats ?? {});
      setScopes(Array.isArray(scopeData.scopes) ? scopeData.scopes : []);
      setSelectedBaseId((current) => (nextBases.some((base) => base.id === current) ? current : nextBases[0]?.id ?? 0));
      setError('');
    } catch (err) {
      setError(errorCopy('知识库加载失败', '请刷新后重试', err));
    } finally {
      setLoading(false);
    }
  }, [pluginName]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const scopeOf = (base: KbBase | undefined): string =>
    base?.scopeKey || (base?.visibility === 'public' ? 'global' : '');

  const createBase = async () => {
    if (!baseForm.name.trim()) {
      setError('知识库名称不能为空');
      return;
    }
    setBusy('create-base');
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'bases', {
        name: baseForm.name.trim(),
        visibility: baseForm.visibility,
        ...(baseForm.visibility === 'public' ? {} : { scopeKey: baseForm.scopeKey.trim() }),
      });
      if (result.ok === false) {
        setError(result.error || '创建知识库失败');
        return;
      }
      setShowBaseForm(false);
      setBaseForm({ name: '', visibility: 'public', scopeKey: '' });
      await load();
    } catch (err) {
      setError(errorCopy('创建知识库失败', '请检查作用域后重试', err));
    } finally {
      setBusy('');
    }
  };

  const upload = async () => {
    if (!uploadFile || !selectedBase) {
      setError('请先选择知识库和文件');
      return;
    }
    if (uploadFile.size > 20 * 1024 * 1024) {
      setError('文件不能超过 20MB');
      return;
    }
    const ext = extOf(uploadFile.name);
    if (!TEXT_EXTS.has(ext) && !BINARY_EXTS.has(ext)) {
      setError('仅支持 md / txt / json / csv / html / pdf / docx / xlsx / epub');
      return;
    }
    setBusy('upload');
    try {
      const payload: Record<string, unknown> = {
        baseId: selectedBase.id,
        filename: uploadFile.name,
        title: uploadTitle.trim() || uploadFile.name,
        format: ext,
      };
      if (BINARY_EXTS.has(ext)) {
        payload.dataBase64 = await readAsBase64(uploadFile);
      } else {
        payload.content = await uploadFile.text();
      }
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'upload', payload);
      if (result.ok === false) {
        setError(result.error || '导入失败');
        return;
      }
      setShowUpload(false);
      setUploadFile(null);
      setUploadTitle('');
      await load();
    } catch (err) {
      setError(errorCopy('文档导入失败', '请换一个文件或检查解析配置', err));
    } finally {
      setBusy('');
    }
  };

  const importUrl = async () => {
    if (!selectedBase || !urlForm.url.trim()) {
      setError('请选择知识库并填写 URL');
      return;
    }
    setBusy('url');
    try {
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', 'import-url', {
        baseId: selectedBase.id,
        url: urlForm.url.trim(),
        ...(urlForm.title.trim() ? { title: urlForm.title.trim() } : {}),
      });
      if (result.ok === false) {
        setError(result.error || 'URL 导入失败');
        return;
      }
      setUrlForm({ url: '', title: '' });
      await load();
    } catch (err) {
      setError(errorCopy('URL 导入失败', '请确认地址可公开访问后重试', err));
    } finally {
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
    try {
      const result = await extApi<{ hits?: KbHit[]; usedVector?: boolean; reranked?: boolean }>(
        pluginName,
        'POST',
        'search',
        {
          scopeKey,
          query: query.trim(),
          topK: Number(topK) || 4,
          ...(selectedBase ? { baseId: selectedBase.id } : {}),
        },
      );
      setHits(Array.isArray(result.hits) ? result.hits : []);
      setSearchMeta(`${result.usedVector ? '向量召回' : '关键词召回'}${result.reranked ? ' · 已重排' : ''}`);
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
      await extApi(pluginName, 'DELETE', `bases/${deletingBase.id}`);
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
      await extApi(pluginName, 'DELETE', `docs/${deletingDoc.id}`);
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
      const result = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'POST', `docs/${doc.id}/reindex`, {});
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
      const res = await extApi<{ ok?: boolean; error?: string }>(pluginName, 'DELETE', `kbs/${chunkDoc.base_id}/chunks/${chunk.id}`);
      if (res.ok === false) {
        setError(res.error || '删除分块失败');
        return;
      }
      setChunks((current) => current.filter((item) => item.id !== chunk.id));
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
    setChunkDoc(doc);
    setChunks([]);
    setChunksLoading(true);
    try {
      const result = await extApi<{ chunks?: KbChunk[]; error?: string }>(
        pluginName,
        'GET',
        `docs/${doc.id}/chunks?scopeKey=${encodeURIComponent(scopeKey || 'global')}`,
      );
      setChunks(Array.isArray(result.chunks) ? result.chunks : []);
    } catch (err) {
      setError(errorCopy('分块读取失败', '请检查作用域权限后重试', err));
    } finally {
      setChunksLoading(false);
    }
  };

  const visibleDocs = selectedBase ? docs.filter((doc) => doc.base_id === selectedBase.id) : docs;

  return (
    <>
      <ExtPageHeader
        icon={<BookOpen className="size-4.5" />}
        title="知识库"
        description={`${stats.docs ?? 0} 篇文档 · ${stats.chunks ?? 0} 个分块 · 中文递归分块 + 混合召回`}
        actions={
          <>
            <Button variant="outline" size="sm" loading={loading} onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <Button variant="outline" size="sm" onClick={() => setShowUpload(true)} disabled={bases.length === 0}>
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

      <ExtError message={error} onRetry={() => void load()} />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <ExtKpi label="知识库" value={bases.length} detail={`${scopes.length} 个可授权作用域`} tone="info" />
        <ExtKpi label="文档" value={stats.docs ?? 0} detail="支持 Office / EPUB 沙箱解析" />
        <ExtKpi label="分块" value={stats.chunks ?? 0} detail="关键词与语义检索并行" tone="success" />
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
                    <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setSelectedBaseId(base.id)}>
                      <div className="truncate text-[13px] font-medium text-zinc-900 dark:text-zinc-100">{base.name}</div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">{scopeOf(base) || '—'}</div>
                      <div className="mt-1 flex flex-wrap gap-1">
                        <Badge variant={base.visibility === 'public' ? 'info' : 'secondary'} size="xs">{base.visibility}</Badge>
                        <Badge variant="outline" size="xs">{base.docCount ?? 0} 篇</Badge>
                        <Badge variant="outline" size="xs">{base.chunkCount ?? 0} 块</Badge>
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
            description="删除或重建单篇文档的向量索引。"
            actions={<Badge variant="outline">{visibleDocs.length} 篇</Badge>}
          >
            {visibleDocs.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-zinc-500 dark:text-zinc-400">该知识库还没有文档。</p>
            ) : (
              <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                {visibleDocs.map((doc) => (
                  <div key={doc.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-zinc-800 dark:text-zinc-100">{doc.title}</div>
                      <div className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">{doc.source || '—'}</div>
                      <div className="text-[11.5px] text-zinc-500 dark:text-zinc-400">
                        {doc.chunkCount ?? 0} 块{doc.created_at ? ` · ${fmtTime(doc.created_at)}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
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
          </ExtSection>

          <ExtSection title="召回测试" description="按作用域检索，验证分块与重排效果。">
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-[220px] flex-1 space-y-1 text-[12px] font-medium">
                <span>关键词 / 问题</span>
                <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="例如：群规里的禁言规则" />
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
                  <p className="py-4 text-center text-[13px] text-zinc-500 dark:text-zinc-400">没有命中分块。</p>
                ) : (
                  hits.map((hit) => (
                    <article key={hit.id} className="rounded-xl border border-black/[0.06] bg-zinc-50/60 px-3.5 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.025]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="info" size="xs">{hit.docTitle || `#${hit.id}`}</Badge>
                        <Badge variant="outline" size="xs">{hit.baseName || '-'}</Badge>
                        <span className="font-mono text-[11px] text-zinc-500">score={hit.score.toFixed(4)}</span>
                      </div>
                      <p className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                        {hit.content || '（无内容）'}
                      </p>
                    </article>
                  ))
                )}
              </div>
            )}
            <div className="rounded-xl border border-dashed border-black/[0.08] p-3 dark:border-white/[0.1]">
              <div className="mb-2 text-[12px] font-medium text-zinc-600 dark:text-zinc-300">从 URL 导入</div>
              <div className="flex flex-wrap items-end gap-2">
                <Input className="min-w-[240px] flex-1" value={urlForm.url} onChange={(event) => setUrlForm({ ...urlForm, url: event.target.value })} placeholder="https://example.com/docs" />
                <Input className="w-48" value={urlForm.title} onChange={(event) => setUrlForm({ ...urlForm, title: event.target.value })} placeholder="标题（可选）" />
                <Button variant="outline" size="sm" loading={busy === 'url'} disabled={!selectedBase} onClick={() => void importUrl()}>
                  抓取入库
                </Button>
              </div>
            </div>
          </ExtSection>
        </div>
      </div>

      <Modal
        open={showBaseForm}
        onOpenChange={setShowBaseForm}
        title="新建知识库"
        description="public 库对所有会话可见；群聊/私聊库必须绑定作用域。"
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

      <Modal
        open={showUpload}
        onOpenChange={setShowUpload}
        title="导入文档"
        description={selectedBase ? `目标知识库：${selectedBase.name}` : '请先选择知识库'}
        size="md"
        footer={
          <>
            <Button variant="outline" size="sm" onClick={() => setShowUpload(false)}>取消</Button>
            <Button variant="brand" size="sm" loading={busy === 'upload'} onClick={() => void upload()}>导入</Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="space-y-1 text-[12px] font-medium">
            <span>标题（可选）</span>
            <Input value={uploadTitle} onChange={(event) => setUploadTitle(event.target.value)} placeholder="默认使用文件名" />
          </label>
          <label className="space-y-1 text-[12px] font-medium">
            <span>文件</span>
            <Input
              type="file"
              accept=".md,.txt,.json,.csv,.html,.pdf,.docx,.xlsx,.epub"
              onChange={(event) => setUploadFile(event.target.files?.[0] ?? null)}
            />
          </label>
          <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            文本文件直接入库；PDF / DOCX / XLSX / EPUB 会送进断网沙箱解析，单篇上限 20MB。
          </p>
        </div>
      </Modal>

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
                    <Badge variant="outline" size="xs">#{chunk.index}</Badge>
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
