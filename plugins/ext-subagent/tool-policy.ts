import type { WebuiResponse } from '#kenshio/sdk';

export const BACKGROUND_TOOL = 'dispatch_background_task';
const delegation = new Set(['spawn_subagent', BACKGROUND_TOOL, 'spawn_agent', 'send_input', 'wait_agent', 'list_agents', 'resume_agent', 'close_agent', 'bg_task_cancel', 'bg_tasks_list']);
export const isRecursiveTool = (name: string) => name.startsWith('delegate_') || delegation.has(name);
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
