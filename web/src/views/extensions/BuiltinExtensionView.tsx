import * as React from 'react';
import { CronView } from './CronView';
import { KnowledgeBaseView } from './KnowledgeBaseView';
import { PersonaEvolutionView } from './PersonaEvolutionView';
import { QqSocialView } from './QqSocialView';
import { ResearchView } from './ResearchView';
import { SubagentView } from './SubagentView';
import { TtsView } from './TtsView';
import { WorkspaceView } from './WorkspaceView';
import type { BuiltinViewKey } from './view-keys';

const VIEWS: Record<BuiltinViewKey, React.ComponentType<{ pluginName: string; routeOwners: string[] }>> = {
  cron: CronView,
  'knowledge-base': KnowledgeBaseView,
  'persona-center': PersonaEvolutionView,
  'qq-social': QqSocialView,
  research: ResearchView,
  subagent: SubagentView,
  tts: TtsView,
  workspace: WorkspaceView,
};

export function BuiltinExtensionView({
  viewKey,
  pluginName,
  routeOwners,
}: {
  viewKey: BuiltinViewKey;
  pluginName: string;
  routeOwners: string[];
}) {
  const View = VIEWS[viewKey];
  return (
    <div className="h-full overflow-y-auto px-4 py-5 sm:px-6 lg:px-8">
      <div className="mx-auto max-w-6xl space-y-5">
        <View pluginName={pluginName} routeOwners={routeOwners} />
      </div>
    </div>
  );
}
