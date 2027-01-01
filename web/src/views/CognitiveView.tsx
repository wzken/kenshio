import * as React from 'react';
import type { OutsideMemory } from './cognitive/SpaceLens';
import { useScopeSelection } from '../lib/use-scope-selection';
import type { MemoryTool } from '../navigation';

const SpaceLens = React.lazy(() => import('./cognitive/SpaceLens').then(m => ({ default: m.SpaceLens })));
const FlowLens = React.lazy(() => import('./cognitive/FlowLens').then(m => ({ default: m.FlowLens })));
const WorkingMemoryLens = React.lazy(() => import('./cognitive/WorkingMemoryLens').then(m => ({ default: m.WorkingMemoryLens })));

export type CognitiveLensId = 'space' | 'wm' | 'flow';

export interface CognitiveViewProps {
  theme: 'light' | 'dark';
  memoryAvailable: boolean;
  memoryManagement: boolean;
  longTermMode: 'off' | 'readonly' | 'full';
  proactiveAvailable: boolean;
  initialScopeKey?: string;
  focusAtomId?: string;
  navigationSeq?: number;
  activeLens: CognitiveLensId;
  memoryTool?: MemoryTool;
  onToolChange: (tool?: MemoryTool) => void;
  onNavigate: (target: OutsideMemory) => void;
  onBackup?: () => void;
  onSaved: () => void;
  webchatAvailable: boolean;
}

export function CognitiveView({
  theme,
  memoryAvailable,
  memoryManagement,
  longTermMode,
  proactiveAvailable,
  initialScopeKey,
  focusAtomId,
  navigationSeq = 0,
  activeLens,
  memoryTool,
  onToolChange,
  onNavigate,
  onBackup,
  onSaved,
  webchatAvailable,
}: CognitiveViewProps): React.JSX.Element {
  const scope = useScopeSelection(memoryAvailable);
  const { setScopeKey } = scope;
  const [focus, setFocus] = React.useState<{ atomId: string; scopeKey: string }>();
  const appliedNavRef = React.useRef(0);

  React.useEffect(() => {
    if (memoryTool !== 'graph') setFocus(undefined);
    if (navigationSeq <= 0 || navigationSeq === appliedNavRef.current) return;
    appliedNavRef.current = navigationSeq;
    if (initialScopeKey) setScopeKey(initialScopeKey);
    setFocus(focusAtomId ? { atomId: focusAtomId, scopeKey: initialScopeKey ?? scope.scopeKey } : undefined);
  }, [navigationSeq, initialScopeKey, focusAtomId, scope.scopeKey, setScopeKey, memoryTool]);

  const openAtomInSpace = React.useCallback((atomId: string) => {
    setFocus({ atomId, scopeKey: scope.scopeKey });
    onToolChange('graph');
  }, [onToolChange, scope.scopeKey]);
  const clearFocus = React.useCallback(() => setFocus(undefined), []);

  return (
    <section className={activeLens === 'space' ? 'space-y-3' : 'space-y-4'}>
      {activeLens === 'space' && (
        <SpaceLens
          tool={memoryTool}
          onToolChange={onToolChange}
          onNavigate={onNavigate}
          onBackup={onBackup}
          onSaved={onSaved}
          webchatAvailable={webchatAvailable}
          proactiveAvailable={proactiveAvailable}
          recallAvailable={longTermMode !== 'off'}
          onOpenAtom={openAtomInSpace}
          theme={theme}
          distillAvailable={longTermMode === 'full'}
          managementAvailable={memoryManagement}
          scope={scope}
          focusAtomId={focus && (!focus.scopeKey || focus.scopeKey === scope.scopeKey) ? focus.atomId : undefined}
          onFocusApplied={clearFocus}
        />
      )}
      {activeLens === 'wm' && <WorkingMemoryLens recallAvailable={longTermMode !== 'off'} proactiveAvailable={proactiveAvailable}
        managementAvailable={memoryManagement} writable={longTermMode === 'full'}
        scope={scope} onOpenLab={() => onToolChange('lab')} onProactive={() => onToolChange('proactive')} />}
      {activeLens === 'flow' && <FlowLens theme={theme} scope={scope} />}
    </section>
  );
}
