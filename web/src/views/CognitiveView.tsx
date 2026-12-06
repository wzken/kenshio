import * as React from 'react';
import { FlowLens } from './cognitive/FlowLens';
import { SpaceLens } from './cognitive/SpaceLens';
import { WorkingMemoryLens } from './cognitive/WorkingMemoryLens';
import { useScopeSelection } from '../lib/use-scope-selection';

const LENSES = [
  { id: 'space', label: '记忆星图' },
  { id: 'wm', label: '工作记忆' },
  { id: 'flow', label: '决策链路' },
] as const;

export type CognitiveLensId = (typeof LENSES)[number]['id'];

export interface CognitiveViewProps {
  theme: 'light' | 'dark';
  registeredViews?: readonly string[];
  /** 外部跨页跳转：目标透镜。 */
  initialLens?: CognitiveLensId;
  /** 外部跨页跳转：预填作用域（仍走 PrivacyWall 校验）。 */
  initialScopeKey?: string;
  /** 外部跨页跳转：在 Space Lens 自动居中聚光的目标原子。 */
  focusAtomId?: string;
  /** 每次外部跳转自增；相同 scopeKey 连续跳转也能重新生效。 */
  navigationSeq?: number;
  /** 由外壳二级 Tab 驱动的受控透镜。 */
  activeLens?: CognitiveLensId;
  onLensChange?: (lens: CognitiveLensId) => void;
}

export function CognitiveView({
  theme,
  registeredViews = [],
  initialLens,
  initialScopeKey,
  focusAtomId,
  navigationSeq = 0,
  activeLens,
  onLensChange,
}: CognitiveViewProps): React.JSX.Element {
  const [lens, setLens] = React.useState<CognitiveLensId>(activeLens ?? initialLens ?? 'space');
  const setLensWithNotify = React.useCallback(
    (next: CognitiveLensId) => {
      setLens(next);
      onLensChange?.(next);
    },
    [onLensChange],
  );

  React.useEffect(() => {
    if (activeLens && activeLens !== lens) setLens(activeLens);
    // 只跟随外壳受控值变化；内部点击由 setLensWithNotify 负责回传。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeLens]);

  // 作用域提升到三透镜顶层：切换透镜不再回到第一个会话。
  const scope = useScopeSelection();
  const [focus, setFocus] = React.useState<string | undefined>(focusAtomId);
  const appliedNavRef = React.useRef(0);

  React.useEffect(() => {
    if (initialScopeKey) scope.setScopeKey(initialScopeKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  React.useEffect(() => {
    if (navigationSeq <= 0 || navigationSeq === appliedNavRef.current) return;
    appliedNavRef.current = navigationSeq;
    if (initialLens) setLens(initialLens);
    if (initialScopeKey) scope.setScopeKey(initialScopeKey);
    setFocus(focusAtomId);
  }, [navigationSeq, initialLens, initialScopeKey, focusAtomId, scope.setScopeKey]);

  const openAtomInSpace = React.useCallback((atomId: string) => {
    setLensWithNotify('space');
    setFocus(atomId);
  }, [setLensWithNotify]);

  return (
    <section className={lens === 'space' ? 'space-y-3' : 'space-y-4'}>
      {/* 仅在独立渲染（未由外壳二级标签栏接管）时展示内联切换条，避免双层 Tab 重复 */}
      {!onLensChange && (
        <div className="flex flex-wrap items-center gap-1.5">
          {LENSES.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`rounded-full px-3.5 py-1.5 text-[13px] font-medium transition-colors ${
                lens === item.id
                  ? 'bg-teal-600 text-white shadow-sm'
                  : 'bg-zinc-100 text-zinc-600 hover:bg-zinc-200/70 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800'
              }`}
              onClick={() => setLensWithNotify(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      {lens === 'space' && (
        <SpaceLens
          theme={theme}
          distillAvailable={registeredViews.includes('memory-distill')}
          scope={scope}
          {...(focus ? { focusAtomId: focus } : {})}
          onFocusApplied={() => setFocus(undefined)}
        />
      )}
      {lens === 'wm' && <WorkingMemoryLens recallAvailable={registeredViews.includes('memory-recall')} scope={scope} onOpenAtomInSpace={openAtomInSpace} />}
      {lens === 'flow' && <FlowLens theme={theme} scope={scope} />}
    </section>
  );
}
