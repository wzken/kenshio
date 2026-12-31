import * as React from 'react';
import { Button, Input, Modal } from '../../components/ui/coss';
import { extApi } from '../../lib/ext-api';
import { errorCopy } from '../../lib/utils';

interface ImportResult {
  ok: boolean; error?: string; chunkCount: number; pendingCount: number; reusedCount: number;
}

interface ImportProps {
  pluginName: string;
  base: { id: number; name: string; scopeKey: string };
  doc?: { id: number; title: string; revision: number };
  close(): void;
  refresh(): Promise<void>;
}

const binary = new Set(['pdf', 'docx', 'xlsx', 'epub']);
const formats = ['md', 'txt', 'json', 'csv', 'html', 'htm', ...binary];

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

export function KnowledgeImport({ pluginName, base, doc, close, refresh }: ImportProps) {
  const [files, setFiles] = React.useState<File[]>([]);
  const [title, setTitle] = React.useState(doc?.title ?? '');
  const [running, setRunning] = React.useState(false);
  const [results, setResults] = React.useState<{ success: boolean; text: string }[]>([]);
  const stopped = React.useRef(false);
  React.useEffect(() => () => { stopped.current = true; }, []);
  const upload = async () => {
    if (running || !files.length) return;
    stopped.current = false;
    setRunning(true);
    setResults([]);
    for (const file of files) {
      if (stopped.current) break;
      try {
        const format = file.name.split('.').pop()?.toLowerCase() ?? '';
        if (!formats.includes(format)) throw new Error('不支持此文件类型');
        if (file.size > 2 * 1024 * 1024) throw new Error('单篇不能超过 2 MB');
        const data = binary.has(format) ? { dataBase64: await readAsBase64(file) } : { content: await file.text() };
        if (stopped.current) break;
        const result = await extApi<ImportResult>(pluginName, 'POST', 'upload', {
          baseId: base.id, scopeKey: base.scopeKey, filename: file.name, format, ...data,
          title: files.length === 1 && title.trim() ? title.trim() : file.name,
          ...(doc && { docId: doc.id, expectedRevision: doc.revision }),
        });
        if (!result.ok) throw new Error(result.error || '未确认入库');
        const detail = `${result.chunkCount} 块${doc ? ` · 复用 ${result.reusedCount} 块` : ''} · ${result.pendingCount ? `${result.pendingCount} 块待向量化` : '索引完成'}`;
        setResults(prev => [...prev, { success: true, text: `${file.name}：${detail}` }]);
      } catch (error) {
        setResults(prev => [...prev, { success: false, text: `${file.name}：${errorCopy('导入失败', '请检查文件后重试', error)}` }]);
      }
    }
    await refresh();
    setRunning(false);
  };
  return <Modal open onOpenChange={open => { if (!open && !running) close(); }}
    title={doc ? `更新文档 #${doc.id} · v${doc.revision}` : '批量导入文档'} description={`目标：${base.name} · ${base.scopeKey}`}
    footer={<>
      {running && files.length > 1 && <Button variant="outline" size="sm" onClick={() => { stopped.current = true; }}>本篇结束后停止</Button>}
      <Button variant="outline" size="sm" disabled={running} onClick={close}>关闭</Button>
      <Button variant="brand" size="sm" loading={running} disabled={!files.length || !!results.length} onClick={() => void upload()}>{doc ? '替换并增量索引' : '开始导入'}</Button>
    </>}>
    <div className="space-y-3 text-xs">
      <p>{doc ? '用新文件替换正文与来源，未变化的分块保留原索引。' : '可多选文件，逐篇导入，失败不影响其余文件。'}每篇上限 2 MB，PDF / DOCX / XLSX / EPUB 需要隔离沙箱。</p>
      <Input type="file" aria-label="选择文档" multiple={!doc} disabled={running} accept={formats.map(ext => `.${ext}`).join(',')}
        onChange={event => { setFiles(Array.from(event.target.files ?? [])); setResults([]); }} />
      {files.length === 1 && <Input aria-label="文档标题" disabled={running} value={title} placeholder="标题（默认用文件名）" onChange={event => setTitle(event.target.value)} />}
      {files.length > 0 && <div aria-live="polite">
        <progress className="w-full accent-teal-600" max={files.length} value={results.length} />
        已处理 {results.length}/{files.length} · 成功 {results.filter(item => item.success).length} · 失败 {results.filter(item => !item.success).length}
        {running && files[results.length] && <p className="truncate">正在处理：{files[results.length].name}</p>}
      </div>}
      <ul className="max-h-52 space-y-1 overflow-auto break-all">{results.map((item, i) => <li key={i} className={item.success ? 'text-teal-600' : 'text-red-500'}>{item.text}</li>)}</ul>
    </div>
  </Modal>;
}
