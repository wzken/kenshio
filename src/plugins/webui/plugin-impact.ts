import { PluginState, type PluginScope } from '../../host/context.ts';

interface Consumer {
  name: string;
  services: string[];
  loading: boolean;
}

export interface PluginImpact {
  currentVersion?: string;
  addedPermissions: string[];
  removedPermissions: string[];
  provides: string[];
  requires: string[];
  consumers: Consumer[];
}

const live = (scope: PluginScope) => scope.state === PluginState.active || scope.state === PluginState.loading;

// An untyped extension can pass non-strings to the host. Never serialize them
// as labels (or call a user object's toString while preparing the summary).
function label(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('无法核对服务或插件名称，请检查运行状态');
  return value;
}

/** Mirror the host's release edges, not plugin source, optional lookups or
 * permission declarations. Never retain a context, service value or config. */
export function serviceReview(root?: PluginScope) {
  const own = new Set<PluginScope>();
  if (root && live(root)) own.add(root);
  for (const scope of own) for (const child of scope.children) if (live(child)) own.add(child);
  const provides = new Set<string>();
  const requires = new Set<string>();
  for (const scope of own) {
    for (const { name } of scope.provisions) provides.add(label(name));
    for (const name of scope.runtime?.required ?? []) requires.add(label(name));
  }

  const byService = new Map<string, PluginScope[]>();
  if (root && provides.size) {
    for (const scope of root.ctx.host.instances()) {
      if (own.has(scope) || !live(scope)) continue;
      for (const key of scope.runtime?.required ?? []) {
        const users = byService.get(key) ?? [];
        users.push(scope);
        byService.set(key, users);
      }
    }
  }

  // A consumer's children and their own consumers can also stop. Set traversal
  // visits newly discovered scopes once, even with shared or cyclic edges.
  const affected = new Set(own);
  const users = new Map<PluginScope, Set<string>>();
  for (const provider of affected) {
    for (const child of provider.children) if (live(child)) affected.add(child);
    for (const { name } of provider.provisions) {
      for (const user of byService.get(name) ?? []) {
        const lost = users.get(user) ?? new Set<string>();
        lost.add(label(name));
        users.set(user, lost);
        affected.add(user);
      }
    }
  }
  const consumers = [...users].map(([scope, lost]) => ({
    name: label(scope.name), services: [...lost].sort(), loading: scope.state === PluginState.loading,
  }));
  return {
    // Private compare-and-swap identity: a replacement may reuse the same name.
    scopeIds: [...affected].map(scope => scope.uid),
    summary: { provides: [...provides].sort(), requires: [...requires].filter(key => !provides.has(key)).sort(), consumers },
  };
}
