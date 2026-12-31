import { definePlugin } from '#kenshio/sdk';
import { Context, type PluginConfigSchema, type ReplyContent, type UnifiedMessageEvent } from '#kenshio/sdk';

export const { name, inject, apply, packageId } = definePlugin('tool-help', ['pipeline'], setup);

/**
 * 插件 id → 用户看得懂的「能力名」。
 * 用户不该在 /help 里看到内部插件 id；未登记的统一去掉 `ext-` / `tool-` 前缀，
 * 新增插件时把中文名补进这张表即可（不需要改渲染逻辑）。
 */
const ABILITY_NAMES: Record<string, string> = {
  'ext-command-mgr': '指令管理',
  'ext-cron': '定时任务',
  'ext-knowledge-base': '知识库',
  'ext-maintenance': '维护工具',
  'ext-mcp-skills': 'MCP 技能',
  'ext-observability': '运行观测',
  'ext-persona-evolve': '人格演进',
  'ext-persona-learn': '人格学习',
  'ext-qq-actions': '群管理',
  'ext-research': '联网研究',
  'ext-qq-notify': '群通知',
  'ext-qq-sense': '群聊感知',
  'ext-sandbox': '沙箱执行',
  'ext-session-rules': '会话规则',
  'ext-subagent': '子代理',
  'ext-workspace': '会话工作区',
  'ext-webchat': '网页聊天',
  governance: '频率限制',
  'adapter-onebot': 'OneBot 连接',
  'auth': '鉴权',
  'storage-sqlite': '本地存储',
  'llm-router': '模型路由',
  'webui': '控制台',
  'approval': '审批',
  'jobs': '后台任务',
  'embed-builtin': '向量引擎',
  'logging': '日志',
  pipeline: '对话控制',
  'tool-help': '帮助',
  'tool-ops': '运维工具',
};

function abilityName(pluginId: string): string {
  return ABILITY_NAMES[pluginId] ?? (pluginId.replace(/^(?:ext|tool)-/, '') || pluginId);
}

export const schema: PluginConfigSchema = {
  title: '帮助与能力目录',
  fields: {
    maxPerGroup: { type: 'number', label: '每组最多列出的条目', default: 12, slider: { min: 3, max: 30, step: 1 } },
    showAdminOnly: { type: 'boolean', label: '展示仅管理员可用的条目', default: true },
  },
};

/**
 * 人机友好性入口：一条 `/help` 把"能做什么、怎么做"说清楚。
 *
 * 设计参考 AstrBot / iris_memory 的 `/iris_mem help`：
 * - 不列全部工具参数（那是给模型的），只列**斜杠指令 + 触发词 + 一句话用途**；
 * - 按插件分组，避免一次性刷屏；`/help 关键词` 支持检索；
 * - 管理员能额外看到 `adminOnly` 条目（普通成员看不到，也就不会被误导去用）。
 */
function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const maxPerGroup = Math.max(3, Math.min(30, Math.floor(Number(config.maxPerGroup) || 12)));
  const showAdminOnly = config.showAdminOnly !== false;

  const describe = () => {
    const tools = ctx.pipeline.listTools();
    const groups = new Map<string, typeof tools>();
    for (const tool of tools) {
      const key = tool.plugin;
      const list = groups.get(key) ?? [];
      list.push(tool);
      groups.set(key, list);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  };

  const effectiveOf = (tool: (ReturnType<typeof ctx.pipeline.listTools>[number])) => {
    return {
      enabled: tool.policy?.enabled !== false,
      slashCommand: (tool.policy?.slashAlias || tool.spec.slashCommand || '').replace(/^\/+/, ''),
      triggers: tool.policy?.triggers ?? tool.spec.triggers ?? [],
      scope: tool.policy?.scope ?? tool.spec.scope ?? 'all',
      adminOnly: tool.policy?.adminOnly ?? Boolean(tool.spec.adminOnly),
    };
  };

  const lineOf = (tool: (ReturnType<typeof ctx.pipeline.listTools>[number]), effective: ReturnType<typeof effectiveOf>) => {
    const spec = tool.spec;
    const how = effective.slashCommand ? `/${effective.slashCommand}` : `“${effective.triggers[0]}”`;
    const tag = effective.adminOnly ? ' 🔒' : '';
    return `- ${how}${tag} — ${spec.description ?? tool.name}`;
  };

  const renderAll = (isAdmin: boolean, chatType: 'group' | 'private' | undefined, keyword?: string): string => {
    const kw = String(keyword ?? '').trim().toLowerCase();
    const lines: string[] = ['可用能力（🔒 = 仅 Bot 管理员）', ''];
    let shown = 0;
    for (const [plugin, tools] of describe()) {
      const visible = tools.filter((tool) => {
        const effective = effectiveOf(tool);
        if (!effective.enabled) return false;
        if (chatType && effective.scope !== 'all' && effective.scope !== chatType) return false;
        if (effective.adminOnly && (!isAdmin || !showAdminOnly)) return false;
        // 纯内部桥接工具（无斜杠、无触发词）不进入用户目录。
        if (!effective.slashCommand && effective.triggers.length === 0) return false;
        return true;
      });
      const matched = kw
        ? visible.filter((t) => {
            const effective = effectiveOf(t);
            return `${t.name} ${t.spec.description ?? ''} ${effective.slashCommand} ${effective.triggers.join(' ')}`.toLowerCase().includes(kw);
          })
        : visible;
      if (matched.length === 0) continue;
      lines.push(`【${abilityName(plugin)}】`);
      const displayed = matched.slice(0, maxPerGroup);
      for (const tool of displayed) lines.push(lineOf(tool, effectiveOf(tool)));
      if (matched.length > maxPerGroup) lines.push(`- …还有 ${matched.length - maxPerGroup} 项（加关键词缩小范围）`);
      lines.push('');
      shown += displayed.length;
    }
    if (shown === 0) {
      return kw
        ? `没有匹配“${keyword}”的能力。试试 /help 看全部，或用更短的关键词。`
        : '当前没有可用能力（可能全部被策略禁用）。';
    }
    lines.push('小贴士：发送 /help 表情 可以按关键词过滤；完整斜杠表可发 /commands。');
    return lines.join('\n');
  };

  ctx.pipeline.registerTool({
    name: 'tool_help',
    slashCommand: 'help',
    triggers: ['帮助', '能做什么', '有哪些功能'],
    scope: 'all',
    timeoutMs: 8000,
    description: '列出当前可用的指令与能力（可带关键词过滤），给新用户看的第一条命令',
    parameters: {
      type: 'object',
      properties: { keyword: { type: 'string', description: '可选：按关键词过滤，如“表情”“群管”' } },
    },
    async execute({ keyword }: { keyword?: string }, { event }: { event?: UnifiedMessageEvent }): Promise<string | ReplyContent> {
      const auth = ctx.get('auth');
      const isAdmin = Boolean(event && auth?.isAdmin(event as never));
      return renderAll(isAdmin, event?.chatType, keyword);
    },
  });
}
