import type { WebuiResponse } from '#kenshio/sdk';

export const BACKGROUND_TOOL = 'dispatch_background_task';
export const isRecursiveTool = (name: string) => name.startsWith('delegate_') || name === 'spawn_subagent' || name === BACKGROUND_TOOL;
const PRIVILEGED_TOOL_RE = /^(?:evolve_plugin|rollback_plugin|ops_|config_|lifecycle_)|_(?:config|lifecycle)$/;
export const isPrivilegedTool = (name: string) => PRIVILEGED_TOOL_RE.test(name);

export function sendRouteError(res: WebuiResponse | undefined, status: number, error: string): unknown {
  if (res?.writeHead) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end?.(JSON.stringify({ ok: false, error }));
    return undefined;
  }
  return { ok: false, status, error };
}
