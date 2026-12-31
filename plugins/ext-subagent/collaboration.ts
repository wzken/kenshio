import type { Context, ToolCallContext, ToolSpec, UnifiedMessageEvent } from '#kenshio/sdk';
import type { BackgroundTaskRecord } from './background.ts';

type Row = BackgroundTaskRecord;
type Args = Record<string, unknown>;
interface Team {
  start(args: Args, call: ToolCallContext, previous?: Row): Promise<string>;
  mine(event: UnifiedMessageEvent): Row[];
  stop(row: Row): boolean;
  steer(row: Row, message: string): boolean;
  describe(row: Row): { progress?: string; result?: string };
  available(event: UnifiedMessageEvent): string[];
  limit: number;
}
const triggers = ['子代理', '并行', '分工', '后台', '委派', '任务进度', '追加指令', '继续任务', '代理进度', 'agent'];
const jobId = { type: 'string', description: 'spawn_agent 返回的任务编号' };
const message = { type: 'string', maxLength: 1600, description: '对该任务的补充要求' };
const active = (row: Row) => row.status === 'queued' || row.status === 'running';

/** One level of isolated workers. Every continuation goes through normal admission
 * again. No replay of a previous tool request, even after a crash. */
export function registerCollaboration(ctx: Context, team: Team) {
  const listeners = new Set<() => void>();
  let disposed = false;
  const notify = () => { for (const signal of [...listeners]) signal(); };
  ctx.effect(() => () => { disposed = true; notify(); });
  const tool = (name: string, description: string, properties: Args, required: string[],
    execute: (args: Args, call: ToolCallContext, mine: () => Row[]) => Promise<unknown>) => {
    const spec: ToolSpec = { name, description, triggers: [...triggers], scope: 'all', resident: false, timeoutMs: 15_000,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      async execute(args, call) {
        const event = call.event;
        if (!event || disposed) throw new Error('缺少有效会话');
        call.signal.throwIfAborted();
        const mine = () => team.mine(event);
        return JSON.stringify(await execute(args, call, mine));
      } };
    ctx.pipeline.registerTool(spec);
  };
  const describe = (row: Row) => ({ jobId: row.jobId, agentId: row.agentId, label: row.label,
    status: row.status, delivery: row.delivery, parentJobId: row.parentJobId, turns: row.turnsUsed, ...team.describe(row) });
  const pick = (rows: Row[], id: unknown) => {
    const row = rows.find(r => r.jobId === id);
    if (!row) throw new Error('任务不存在或不属于当前发起人、人格和会话');
    return row;
  };
  const input = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 1600) throw new Error('补充要求须为 1–1600 字');
    return value.trim();
  };
  tool('list_agents', '列出当前可用的代理 ID 与本人近期任务，可用于查看进度。', {}, [], async (_, call, mine) => ({
    agents: team.available(call.event!), limit: team.limit,
    jobs: mine().slice(0, 20).map(row => ({ jobId: row.jobId, agentId: row.agentId, label: row.label,
      status: row.status, delivery: row.delivery, progress: team.describe(row).progress })),
  }));
  tool('spawn_agent', '并行启动一个或多个独立子代理，立即返回编号。先用 list_agents 查看可用角色。默认由主代理 wait_agent 取回并汇总，push=true 才单独回推。', {
    tasks: { type: 'array', minItems: 1, maxItems: team.limit, items: { type: 'object', required: ['task'], properties: {
      task: { type: 'string', maxLength: 4000 }, agentId: { type: 'string', description: '配置的代理 ID；留空仅在允许临时代理时可用' },
      label: { type: 'string', maxLength: 80 }, rolePrompt: { type: 'string' }, allowedTools: { type: 'array', items: { type: 'string' } },
    } } }, push: { type: 'boolean' },
  }, ['tasks'], async (args, call) => {
    if (!Array.isArray(args.tasks) || !args.tasks.length || args.tasks.length > team.limit) throw new Error(`请一次提供 1–${team.limit} 个任务`);
    const jobs = [];
    for (const task of args.tasks) {
      call.signal.throwIfAborted();
      if (!task || typeof task !== 'object' || Array.isArray(task)) { jobs.push({ error: '任务格式无效' }); continue; }
      try {
        const id = await team.start({ ...task, push: args.push === true }, call);
        jobs.push({ jobId: id });
      } catch { jobs.push({ error: '未启动，请核对任务字段、角色权限和并发配额' }); }
    }
    return { jobs };
  });
  tool('wait_agent', '等待这些子代理全部结束或超时，返回当前进度和已完成的结果。超时不会取消任务。', {
    jobIds: { type: 'array', items: jobId, minItems: 1, maxItems: 5 }, timeoutMs: { type: 'integer', minimum: 0, maximum: 10000 },
  }, ['jobIds'], async (args, call, mine) => {
    const ids = args.jobIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 5) throw new Error('请指定 1–5 个任务编号');
    const get = () => { const rows = mine(); return ids.map(id => pick(rows, id)); };
    const ms = args.timeoutMs ?? 5000;
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0 || ms > 10000) throw new Error('等待时间范围为 0–10000 毫秒');
    const tasks = get();
    if (ms && tasks.some(active)) await new Promise<void>(resolve => {
      const end = () => { clearTimeout(timer); call.signal.removeEventListener('abort', end); listeners.delete(check); resolve(); };
      const check = () => { if (disposed || !tasks.some(active)) end(); };
      const timer = setTimeout(end, ms);
      listeners.add(check);
      call.signal.addEventListener('abort', end, { once: true });
      if (call.signal.aborted || disposed) end();
    });
    call.signal.throwIfAborted();
    const rows = get();
    return { pending: rows.some(active), jobs: rows.map(describe) };
  });
  tool('send_input', '向尚未收尾的子代理追加要求，在下一次模型调用时读取。', { jobId, message }, ['jobId', 'message'], async (args, _, mine) => {
    const row = pick(mine(), args.jobId);
    return team.steer(row, input(args.message)) ? { accepted: true } : { accepted: false, reason: '队列已满或正在收尾，请结束后用 resume_agent 续问' };
  });
  tool('resume_agent', '根据原任务摘要和已有结果继续分析。新任务不重放工具，不自动重复发送。', { jobId, message, push: { type: 'boolean' } }, ['jobId', 'message'], async (args, call, mine) => {
    const prior = pick(mine(), args.jobId);
    if (active(prior)) throw new Error('请对运行中的任务使用 send_input');
    const task = JSON.stringify({ previousTask: prior.taskPreview, status: prior.status, previousResult: team.describe(prior).result?.slice(0, 1500),
      instruction: input(args.message) });
    return { jobId: await team.start({ task, label: `续问 · ${prior.label}`.slice(0, 78),
      ...(prior.dynamic ? {} : { agentId: prior.agentId }), allowedTools: [], push: args.push === true }, call, prior) };
  });
  tool('close_agent', '取消本人当前会话中的子代理任务；已发出的外部动作不能撤回。', { jobId }, ['jobId'], async (args, _, mine) => {
    const row = pick(mine(), args.jobId);
    return { cancelled: active(row) && team.stop(row), status: row.status };
  });
  return notify;
}
