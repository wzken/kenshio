import * as React from 'react';
import { Button, Modal, Textarea } from '../../components/ui/coss';
import { fetchModelsConfig, saveModelsConfig } from './api';
import { validateModelsConfigDraft } from './config-validation';
import { backendErrorDetail } from './format';

type ConfigLoad = { state: 'loading' } | { state: 'failed'; error: string } | { state: 'ready'; original: string };

export function ModelsConfigDialog({ onClose, onSaved, showToast }: {
  onClose: () => void;
  onSaved: () => Promise<void>;
  showToast: (text: string, type?: 'info' | 'error' | 'success') => void;
}) {
  const [load, setLoad] = React.useState<ConfigLoad>({ state: 'loading' });
  const [attempt, setAttempt] = React.useState(0);
  const [text, setText] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState('');

  React.useEffect(() => {
    let active = true;
    void fetchModelsConfig().then((data) => {
      if (!active) return;
      const original = JSON.stringify(data, null, 2);
      setText(original);
      setLoad({ state: 'ready', original });
    }).catch((error: unknown) => {
      if (active) setLoad({ state: 'failed', error: backendErrorDetail(error) });
    });
    return () => { active = false; };
  }, [attempt]);

  const draft = React.useMemo((): { data: unknown; error: string | null } => {
    if (load.state !== 'ready') return { data: undefined, error: null };
    try {
      const data: unknown = JSON.parse(text);
      return { data, error: validateModelsConfigDraft(data) };
    } catch {
      return { data: undefined, error: 'JSON 语法有误，请检查括号、逗号和引号。' };
    }
  }, [load.state, text]);

  const dirty = load.state === 'ready' && text !== load.original;
  const canSave = dirty && !draft.error && !saving;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setSaveError('');
    try {
      const result = await saveModelsConfig(draft.data);
      const original = JSON.stringify(result, null, 2);
      setText(original);
      setLoad({ state: 'ready', original });
    } catch (error) {
      setSaveError(`保存模型配置失败（${backendErrorDetail(error) || '请稍后重试'}）`);
      setSaving(false);
      return;
    }
    try {
      await onSaved();
      showToast('模型配置已保存', 'success');
    } catch {
      showToast('模型配置已保存，请手动刷新模型列表', 'info');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      preventClose={dirty || saving}
      size="xl"
      title="模型配置 JSON"
      description="保存会替换整个 endpoints.json。保留脱敏占位符可沿用已存储的凭据。"
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose} disabled={saving}>
            {dirty ? '放弃更改' : '关闭'}
          </Button>
          <Button size="sm" loading={saving} disabled={!canSave} onClick={() => void save()}>
            保存配置
          </Button>
        </>
      }
    >
      {load.state === 'loading' ? (
        <p role="status" className="text-sm text-[var(--coss-muted)]">正在读取模型配置…</p>
      ) : load.state === 'failed' ? (
        <div className="space-y-3">
          <p role="alert" className="break-all text-sm text-red-600 dark:text-red-300">
            读取模型配置失败{load.error ? `（${load.error}）` : '，请稍后重试。'}
          </p>
          <Button variant="outline" size="sm" onClick={() => {
            setLoad({ state: 'loading' });
            setAttempt((previous) => previous + 1);
          }}>
            重试读取
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          <Textarea
            aria-label="模型配置 JSON 源码"
            aria-invalid={Boolean(draft.error)}
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            readOnly={saving}
            rows={18}
            className="w-full font-mono"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setSaveError('');
            }}
          />
          {(draft.error || saveError) && (
            <p role="alert" className="break-all text-sm text-red-600 dark:text-red-300">{draft.error || saveError}</p>
          )}
        </div>
      )}
    </Modal>
  );
}
