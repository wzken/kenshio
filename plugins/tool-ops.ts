import { definePlugin } from '#kenshio/sdk';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context, pluginLogger, type PluginConfigSchema, type UnifiedMessageEvent } from '#kenshio/sdk';

export const { name, inject, apply, packageId } = definePlugin('tool-ops', { required: ['pipeline'], optional: ['pluginManager', 'lifecycle'] }, setup);

export const schema: PluginConfigSchema = {
  title: '运维指令（/reload 与 /reboot）',
  fields: {},
};

const AUDIT_MAX_LINES = 200;
const REBOOT_CODE_TTL_MS = 60_000;
const REBOOT_COOLDOWN_MS = 30_000;

function trimAudit(file: string): void {
  try {
    if (!fs.existsSync(file)) return;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length <= AUDIT_MAX_LINES) return;
    const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(temp, `${lines.slice(-AUDIT_MAX_LINES).join('\n')}\n`, 'utf8');
    fs.renameSync(temp, file);
  } catch {
    // 审计裁剪是旁路，不能阻断运维指令
  }
}

function setup(ctx: Context) {
  const log = pluginLogger(ctx, name);
  const dataDir = ctx.get('storage')?.dataDir ?? path.resolve('data');
  const auditDir = path.join(dataDir, 'plugin-data', 'tool-ops');
  const auditPath = path.join(auditDir, 'audit.jsonl');
  let reloading = false;
  let rebootPending: { code: string; expiresAt: number; reason: string } | undefined;
  let lastRebootAt = 0;

  const appendAudit = (entry: {
    actorId: string; action: string; target?: string; result: string;
  }): void => {
    try {
      fs.mkdirSync(auditDir, { recursive: true });
      fs.appendFileSync(auditPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8');
      trimAudit(auditPath);
    } catch (error) {
      log.error('写运维审计失败', error);
    }
  };

  const auditTail = (limit = 10): string[] => {
    try {
      if (!fs.existsSync(auditPath)) return [];
      return fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).slice(-Math.max(1, Math.min(50, limit))).reverse()
        .map((line) => {
          try {
            const row = JSON.parse(line) as Record<string, unknown>;
            return `${String(row.ts ?? '')} [${String(row.result ?? '')}] ${String(row.action ?? '')} ${String(row.target ?? '')} by=${String(row.actorId ?? '')}`;
          } catch {
            return line.slice(0, 200);
          }
        });
    } catch {
      return [];
    }
  };

  ctx.pipeline.registerTool({
    name: 'ops_reload_plugin',
    slashCommand: 'reload',
    adminOnly: true,
    description: '热重载指定业务插件（/reload audit 查看最近运维审计），不带参数时列出全部业务插件状态',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '插件文件名/插件名，或 audit' },
      },
    },
    async execute(args: { target?: string }, call: { event?: UnifiedMessageEvent }) {
      const pm = ctx.get('pluginManager');
      if (!pm) return '插件管理服务（pluginManager）未就绪；请检查核心管理服务后重试。';

      const target = String(args?.target ?? '').trim();
      if (!target) {
        const list = pm.list();
        if (list.length === 0) return '当前 plugins/ 目录暂无业务插件。';
        return [
          '业务插件状态：',
          ...list.map((item) => `- ${item.file} [${item.status}${item.enabled ? '' : ', disabled'}]`),
          '用法：/reload <插件文件名> | /reload audit',
        ].join('\n');
      }
      if (target.toLowerCase() === 'audit') {
        const rows = auditTail(10);
        return rows.length ? `最近运维审计：\n${rows.join('\n')}` : '暂无运维审计记录。';
      }
      if (reloading) return '已有插件重载正在进行，请稍后重试。';

      const known = pm.list();
      const match = known.find((item) => item.file === target || item.file.replace(/\.ts$/, '') === target || item.file.startsWith(`${target}/`));
      if (!match) {
        return `未找到业务插件：${target}。可先发送 /reload 查看当前插件列表。`;
      }

      reloading = true;
      const actorId = call.event?.senderId ?? 'system';
      try {
        await pm.reload(match.file);
        appendAudit({ actorId, action: 'reload', target: match.file, result: 'ok' });
        return `已热重载插件：${match.file}`;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error('插件热重载失败', message);
        appendAudit({ actorId, action: 'reload', target: match.file, result: 'failed' });
        return `热重载 ${match.file} 失败，请检查插件文件或服务端日志后重试。`;
      } finally {
        reloading = false;
      }
    },
  });

  ctx.pipeline.registerTool({
    name: 'ops_reboot_bot',
    slashCommand: 'reboot',
    adminOnly: true,
    description: '两步确认触发整机优雅重启（先发 /reboot，再发 /reboot confirm <code>）',
    timeoutMs: 15_000,
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '可选重启原因，或 confirm <code>' },
      },
    },
    async execute(args: { reason?: string }, call: { event?: UnifiedMessageEvent }) {
      const lifecycle = ctx.get('lifecycle');
      if (!lifecycle) return '生命周期服务（lifecycle）未就绪；请检查核心生命周期服务后重试。';
      const raw = String(args?.reason ?? '').trim();
      const actorId = call.event?.senderId ?? 'system';
      const now = Date.now();

      if (now - lastRebootAt < REBOOT_COOLDOWN_MS) {
        return `重启冷却中，请 ${Math.ceil((REBOOT_COOLDOWN_MS - (now - lastRebootAt)) / 1000)} 秒后再试。`;
      }

      const confirmMatch = /^confirm\s+([A-Za-z0-9]{4,16})$/i.exec(raw);
      if (confirmMatch) {
        const code = confirmMatch[1]!.toUpperCase();
        if (!rebootPending || rebootPending.expiresAt < now || rebootPending.code !== code) {
          return '重启确认码无效或已过期；请重新发送 /reboot 获取新确认码。';
        }
        const reason = rebootPending.reason;
        rebootPending = undefined;
        lastRebootAt = now;
        const replyTo = call.event ? { platform: call.event.platform, sessionId: call.event.sessionId } : undefined;
        appendAudit({ actorId, action: 'reboot', target: reason, result: 'scheduled' });
        if (call.event) await call.event.reply('确认码通过，正在执行优雅重启，启动完成后将自动报平安...');
        setTimeout(() => {
          void lifecycle.restartBot({ exitCode: 42, reason, replyTo }).catch((error) => {
            log.error('整机重启失败', error);
            appendAudit({ actorId, action: 'reboot', target: reason, result: 'failed' });
          });
        }, 80);
        return '';
      }

      const reason = raw || 'command:/reboot';
      const code = crypto.randomBytes(4).toString('hex').toUpperCase();
      rebootPending = { code, expiresAt: now + REBOOT_CODE_TTL_MS, reason };
      return `重启需要二次确认：请在 60 秒内发送「/reboot confirm ${code}」。原因：${reason}`;
    },
  });
}
