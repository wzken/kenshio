import * as React from 'react';
import type { PluginImpact } from './installation';

export function ImpactSummary({ impact, action }: { impact: PluginImpact; action: 'update' | 'uninstall' | 'reset' }): React.ReactElement {
  const { addedPermissions, removedPermissions, provides, requires, consumers } = impact;
  return <div className="space-y-2 text-[13px] leading-5 [overflow-wrap:anywhere]">
    <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-2 [&>dt]:text-[var(--coss-muted)]">
      {action === 'uninstall' && <><dt>移除版本</dt><dd>{impact.currentVersion}</dd></>}
      {action === 'update' && <><dt>新增权限声明</dt><dd className={addedPermissions.length ? 'font-medium text-[var(--coss-warning-fg)]' : ''}>{addedPermissions.join('、') || '无'}</dd></>}
      {action !== 'reset' && <><dt>移除权限声明</dt><dd>{removedPermissions.join('、') || '无'}</dd></>}
      {requires.length > 0 && <><dt>当前依赖</dt><dd>{requires.join('、')}</dd></>}
      {provides.length > 0 && <><dt>当前提供</dt><dd>{provides.join('、')}</dd></>}
    </dl>
    {consumers.length ? <div className="rounded-xl bg-amber-50 p-3 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
      <p className="font-medium">以下插件或子模块可能随服务中断，依赖恢复后才会重新加载：</p>
      <ul className="mt-1 list-disc pl-5">{consumers.map((user, index) => <li key={index}>
        {user.name}{user.loading && '（加载中）'} · 依赖 {user.services.join('、')}
      </li>)}</ul>
    </div> : <p>未发现依赖这些服务的运行中或加载中模块。</p>}
    <p className="text-xs text-[var(--coss-muted)]">只核对宿主已登记的必需依赖，未跟踪动态调用。{action === 'update' && '预审不运行新代码，不能确认新版会继续提供哪些服务。'}</p>
  </div>;
}
