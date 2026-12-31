#!/usr/bin/env node
/**
 * 生成 `docs/PLUGIN-CONTRACT.md` —— 面向**大模型/新接手者**的契约速查。
 *
 * 为什么用脚本生成而不是手写：手写会腐烂。这里直接从 `src/sdk.ts`
 * 的 AST 抽取 service / event / type 名单与成员签名，再拼上人工维护的
 * 规则清单与骨架。`tests/plugin-contract-doc.test.ts` 会校验文档与源码头一致。
 *
 *   node scripts/gen-plugin-contract.mjs            # 覆盖写入
 *   node scripts/gen-plugin-contract.mjs --check    # 只比较（CI 用）
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SDK = path.join(ROOT, 'src', 'sdk.ts');
const TARGET = path.join(ROOT, 'docs', 'PLUGIN-CONTRACT.md');
const checkOnly = process.argv.includes('--check');

const program = ts.createProgram([SDK], {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  allowImportingTsExtensions: true,
  noEmit: true,
});
const checker = program.getTypeChecker();
const sdk = program.getSourceFile(SDK);
const sdkSymbol = checker.getSymbolAtLocation(sdk);

const services = [];
const events = [];
const types = [];
const escapeCell = (v) => v.replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
const snippet = (node) => escapeCell(node.getText(node.getSourceFile()).replace(/\s+/g, ' ').slice(0, 160));

for (const exported of checker.getExportsOfModule(sdkSymbol)) {
  const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
  const stmt = symbol.declarations?.find((node) =>
    ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node));
  if (!stmt || !path.resolve(stmt.getSourceFile().fileName).startsWith(path.join(ROOT, 'src') + path.sep)) continue;
  if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) continue;
  const name = stmt.name.text;
  const isService = /Service$/.test(name);
  if (ts.isInterfaceDeclaration(stmt) && isService) {
    for (const member of stmt.members) {
      if (!member.name) continue;
      const memberName = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : '?';
      services.push({ service: name, member: memberName, kind: 'prop/method', signature: snippet(member) });
    }
  } else if (ts.isTypeAliasDeclaration(stmt) && /('bot\/|\|)/.test(stmt.getText()) && /'[a-z]+\/[a-z-]+'/.test(stmt.getText())) {
    events.push({ name, signature: snippet(stmt) });
  } else {
    types.push({ name, kind: ts.isInterfaceDeclaration(stmt) ? 'interface' : 'type', signature: snippet(stmt) });
  }
}

/** 事件名从 `interface Events` 的成员里抽（契约里事件是方法签名）。 */
const eventMembers = [];
/** Events 接口声明在 declare module 里，需要递归找。 */
const findEvents = (nodes) => {
  for (const node of nodes) {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'Events') {
      for (const m of node.members) {
        if (m.name && ts.isStringLiteral(m.name)) eventMembers.push({ event: m.name.text, signature: snippet(m) });
      }
    } else if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
      findEvents(node.body.statements);
    }
  }
};
for (const sourceFile of program.getSourceFiles()) {
  if (path.resolve(sourceFile.fileName).startsWith(path.join(ROOT, 'src') + path.sep)) {
    findEvents(sourceFile.statements);
  }
}

const rows = (list, cols, header) =>
  [`| ${header.join(' | ')} |`, `| ${header.map(() => ':---').join(' | ')} |`, ...list.map((r) => `| ${cols.map((c) => r[c]).join(' | ')} |`)].join('\n');

const doc = `# 插件契约速查（面向大模型 / 新接手者）

> 本文件由 \`scripts/gen-plugin-contract.mjs\` 从 \`src/sdk.ts\` 的显式导出及其领域声明 **自动生成 + 人工模板**拼装。
> 修改契约后跑 \`npm run docs:contract\` 更新；\`npm run check\` 会校验本文件与源码是否同步（不会悄悄腐烂）。

## 0. 一分钟上手

\`\`\`ts
import { definePlugin, type Context, type PluginConfigSchema } from '#kenshio/sdk';

export const { name, inject, apply } = definePlugin('ext-example', ['pipeline'], setup);
export const schema: PluginConfigSchema = {
  title: '示例插件',
  fields: { enabled: { type: 'boolean', label: '启用', default: true } },
};

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  if (config.enabled === false) return;
  ctx.pipeline.registerTool({ /* 见 §3 */ });
}
\`\`\`

**五条铁律**（违反会被 \`npm run check\` 拦下）：

1. 业务插件**不设单文件行数硬上限**（按职责拆分即可；核心模块同样不设行数硬限）；
2. 核心契约只能从 \`#kenshio/sdk\` 导入，**禁止**深引 \`src/**\` 或引入其他宿主容器；
3. 所有副作用必须可逆（\`ctx.on\` / \`ctx.effect\` / \`registerXxx\` 返回的 disposer）；
4. 禁止 \`child_process\` / \`worker_threads\` / \`process.exit\` / \`createRequire\` / \`fs.rm*\`；
5. 不给插件加运行时依赖（devDependencies 可加）。

## 1. 服务（\`ctx.<service>\`）

${rows(services, ['service', 'member', 'signature'], ['服务', '成员', '签名'])}
## 2. 事件（\`ctx.on('<name>', handler)\`）

${rows(eventMembers, ['event', 'signature'], ['事件', '签名'])}
## 3. 工具三合一

\`registerTool\` 同时承担三种入口，按需要填：

| 入口 | 字段 | 触发方式 |
| :--- | :--- | :--- |
| 斜杠指令 | \`slashCommand\` | 用户发 \`/xxx\`，0-Token 直通 |
| 启发式唤醒 | \`triggers\` | 消息命中关键词时才注入 schema 给模型 |
| 模型工具 | \`description\` + \`parameters\` | 模型自主调用 |

\`\`\`ts
ctx.pipeline.registerTool({
  name: 'example_action', slashCommand: 'example', triggers: ['示例'],
  scope: 'all', adminOnly: false, timeoutMs: 15_000,
  description: '一句话说明用途',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  async execute({ query }, { event, signal }) { /* 把 signal 透传给 fetch/llm */ },
});
\`\`\`

## 4. 常见坑（都踩过，按次数排序）

| 坑 | 症状 | 正确做法 |
| :--- | :--- | :--- |
| \`ctx.logs\` 直接取 | \`cannot get property "logs" without inject\` | 用 \`ctx.get('logs')\` 或 \`pluginLogger(ctx, name)\` |
| \`inject\` 写成对象 | 插件不报错但 \`apply\` 不执行 | 写成数组 \`['pipeline']\` |
| 目录形态子模块导入 | 相对路径随目录深度变化而失效 | 统一从 \`#kenshio/sdk\` 导入插件契约 |
| 扩展页用 \`confirm()\` | 沙箱里静默失效 | 用两次点击确认 + 行内状态文本 |
| 扩展页直接 \`fetch('/api/...')\` | 跨源被拒 | 只用 \`window.KenshioBridge\` |
| 工具里同步等长任务 | 超时后仍产生副作用 | \`ctx.jobs.start()\` 后立即返回 |
| 定时器里 \`void async()\` | 未捕获异常 → 进程退出 | \`void fn().catch(log)\` |
| 业务 JSON 用 \`writeFileSync\` | 半截文件被当空数据 | 用 \`writeJsonAtomic\` |

## 5. 高频方法语义（该用 / 不该用）

发行包的 minCoreVersion 必须等于当前 SDK 契约版本 3。存储仅支持 ensureSchema(owner, version, tables, ddl) 首次建表或校验；不要用默认值覆盖无法解析的私有状态。详见[当前格式边界](changes/strict-2.4.md)。

> **v2 优先**：新代码先看 v2 核心服务 —— \`ctx.cognitive\`（认知账本）、\`ctx.platform\`（统一接入）、\`ctx.media\`（多模态资产库）、\`ctx.actor\`（按 \`scopeKey\` 串行调度）、\`ctx.graph\`（8 节点状态图）。\`ctx.pipeline\` 是正式流水线服务（\`src/engine/pipeline.ts\`）：工具注册/权限链、守卫与**显式回合规则**（\`registerTurnRule\`）在这里；v1 的 \`filter\` / \`decide\` 优先级链与 \`bot/reply-committed\` 已在 2.1.11 删除。\`bot/prepare-context\`、\`bot/after-llm\` 分别用于上下文注入和回复处理。

| 方法 / 服务 | 该用 | 不该用 | 错误示例后果 |
| :--- | :--- | :--- | :--- |
| \`ctx.cognitive\` | 读写认知原子/核心块/人格、\`SUPERSEDES\` 更替与召回 | 自己拼 SQL 访问 \`atoms\` / \`links\` | 绕过隐私墙与更替一致性（\`ISOL-01\` 禁止），旧事实复活或跨群串台 |
| \`ctx.platform\` | 发消息、\`endpoint\` ↔ \`scopeKey\` 映射、适配器动作 | 写死 \`platform: 'onebot'\` 或用 sessionId 猜作用域 | 换协议丢记忆、把消息投到错误会话 |
| \`ctx.media\` | 媒体入库/富化复用/角色（\`ephemeral\`/\`meme\`/\`pinned\`）/GC | 自己往 \`data/media\` 或临时目录写文件 | 绕过内容寻址去重、角色权限与免 GC 规则 |
| \`ctx.actor\` / \`ctx.graph\` | 需要按 \`scopeKey\` 串行、读取状态图轨迹或 \`Replay/Fork\` | 自建并发队列、改写图节点顺序 | 与状态图竞争，破坏 0-token 重演与串行互斥 |
| \`ctx.pipeline.registerTool\` | 需要模型或用户触发的**动作**（发消息、查数据、改状态） | 只是想拦截/改写一条已有消息时 | 用工具做门控会把逻辑塞进模型回路，token 翻倍 |
| \`ctx.pipeline.registerGuard\` | 前置拦截：按**注册顺序**执行，返回 \`false\` 即终止 | 在 guard 里做副作用（发送/写库） | \`SafetyGate\` 先于所有 guard 且不可绕过；guard 内发送会重复回复 |
| \`ctx.pipeline.registerTurnRule\` | 需要按会话规则设置模型/人格并收紧工具白名单（\`id\` + \`resolve(req)\`） | 注册多条规则抢优先级或改写不属于自己的字段 | \`allowedTools\` 取集合交集，其余字段「首个写入者锁定」；安全拦截请用 guard |
| \`ctx.pipeline.registerGuard\` | 前置拦截：按**注册顺序**执行，返回 \`false\` 即终止 | 在 guard 里做副作用（发送/写库） | \`SafetyGate\` 先于所有 guard 且不可绕过；guard 内发送会重复回复 |
| \`ctx.jobs.start\` | 任何**可能超过 120s** 的工作（CLI 演进、批量抓取、外部轮询） | 几秒内能完成的查询（直接 await 更快，省调度开销） | 在工具里同步等长任务 → 120s 超时，副作用还在跑 |

### 生命周期

- \`bot/message-observe\`：只读观察（记录活跃、统计），**不许**回复；
- \`bot/prepare-context\`：在 Node 5 的 \`selectTools\` 之后触发，可读取本轮真实 \`req.tools\`；只写 \`req.contextSlots[<插件名>]\`，不要改 \`history\`；
- \`bot/after-llm\`：返回 \`null\` 可取消发送/回写（慎用）；新插件由状态图 \`decorate_effects\` 统一处理；
- \`ctx.effect(fn)\`：注册卸载回调，定时器/监听器必须在这里清理。

> 硬边界：\`src/engine/pipeline.ts\` 中 \`SafetyGate\` 先于所有 guard 执行，\`registerGuard\` 按注册顺序串行且不恢复优先级竞争，任何插件都**不能**绕过 \`SafetyGate\`；同步消息守卫（\`registerGuard\`）由 TurnRunner 在 8 节点内执行，\`handleControl\` 的 0-token 控制面同样先过 \`SafetyGate\`。

## 6. 类型索引（供检索，不含实现细节）

${rows(types, ['name', 'kind', 'signature'], ['类型', '种类', '签名'])}
---

**维护约定**：手改本文件的下次生成会被覆盖；要补说明请改 \`scripts/gen-plugin-contract.mjs\` 的模板段。
`;

if (checkOnly) {
  const current = fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : '';
  if (current !== doc) {
    console.error('[plugin-contract] 文档与 sdk.ts 不同步：请运行 npm run docs:contract');
    process.exit(1);
  }
  console.log('[plugin-contract] 已同步');
} else {
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  fs.writeFileSync(TARGET, doc, 'utf8');
  console.log(`[plugin-contract] 已生成 ${path.relative(ROOT, TARGET)}（services ${services.length} / events ${eventMembers.length} / types ${types.length}）`);
}
