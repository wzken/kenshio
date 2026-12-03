import * as React from 'react';
import { CronView } from './CronView';
import { KnowledgeBaseView } from './KnowledgeBaseView';
import { PersonaCenterView } from './PersonaCenterView';
import { QqSocialView } from './QqSocialView';
import { ResearchView } from './ResearchView';
import { SubagentView } from './SubagentView';
import { TtsView } from './TtsView';
import type { BuiltinViewKey } from './view-keys';

const VIEWS: Record<BuiltinViewKey, React.ComponentType<{ pluginName: string }>> = {
  cron: CronView,
  'knowledge-base': KnowledgeBaseView,
  'persona-center': PersonaCenterView,
  'qq-social': QqSocialView,
  research: ResearchView,
  subagent: SubagentView,
  tts: TtsView,
};

export function BuiltinExtensionView({
  viewKey,
  pluginName,
}: {
  viewKey: BuiltinViewKey;
  pluginName: string;
}) {
  const View = VIEWS[viewKey];
  return (
    <div className="h-full overflow-y-auto px-4 py-5 sm:px-6 lg:px-8">
      <div className="mx-auto max-w-6xl space-y-5">
        <View pluginName={pluginName} />
      </div>
    </div>
  );
}
