import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  pluginLogger,
  sandboxSidecarEndpoint,
  SAFE_SCOPE_KEY_RE,
  selectSandboxDriver,
  type PluginConfigSchema,
  type LocalSandboxRequest,
  type ReplyContent,
  type SandboxResponse,
  type UnifiedMessageEvent,
  type WebuiService,
} from '#kenshio/sdk';
import {
  resolveLimits,
  resolveWorkspacePath,
  scopeHashOf,
  scopeKeyOfEvent,
  workspaceDirOf,
  type WorkspaceLimits,
} from './ext-workspace.ts';

/**
 * `sandbox_exec` 按需执行，产物经当前工作区的路径校验后投递。
 */

export const { name, inject, apply, packageId } = definePlugin('ext-sandbox', { required: ['pipeline'], optional: ['webui', 'localSandbox'] }, setup);

export const schema: PluginConfigSchema = {
  title: '隔离沙箱（Python/Bash）',
  fields: {
    enabled: { type: 'boolean', label: '启用沙箱执行工具', default: true },
    driverMode: {
      type: 'select', label: '执行模式', options: ['auto', 'local', 'sidecar'],
      labels: ['自动选择', '单容器内置沙盒', '独立 Sidecar 容器'], default: 'auto',
    },
    allowGroupUsers: {
      type: 'boolean',
      label: '允许群聊普通成员调用（关闭时仅管理员可用）',
      default: false,
    },
    allowPrivateUsers: {
      type: 'boolean',
      label: '允许非管理员私聊调用',
      default: false,
    },
    allowMemberGroup: {
      type: 'boolean',
      label: '普通成员群聊覆盖（留空沿用 allowGroupUsers）',
    },
    allowMemberPrivate: {
      type: 'boolean',
      label: '普通成员私聊覆盖（留空沿用 allowPrivateUsers）',
    },
    allowAdminGroup: {
      type: 'boolean',
      label: '允许管理员在群聊执行',
      default: true,
    },
    allowAdminPrivate: {
      type: 'boolean',
      label: '允许管理员私聊执行',
      default: true,
    },
    defaultTimeoutSec: {
      type: 'number',
      label: '默认执行超时（秒）',
      default: 30,
      slider: { min: 5, max: 60, step: 1 },
    },
    maxFileSizeMb: {
      type: 'number',
      label: '单文件投递上限（MB）',
      default: 20,
      slider: { min: 1, max: 100, step: 1 },
    },
  },
};

const MAX_TIMEOUT_SEC = 60;
const MIN_DEFAULT_TIMEOUT_SEC = 5;
const MAX_CODE_CHARS = 64 * 1024;
const MAX_SEND_FILES = 8;
const MAX_INLINE_IMAGE_BYTES = 3 * 1024 * 1024;
const OUTPUT_CHARS = 4000;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
const TRIGGERS = ['画图', '图表', 'python', '运行代码', '分析表格', '生成pdf', '生成excel', '沙箱', '脚本'];

export interface SandboxPermissionMatrix {
  admin: { group: boolean; private: boolean };
  member: { group: boolean; private: boolean };
}

export interface SandboxDriverRequest {
  endpoint: string;
  token: string;
  scopeHash: string;
  language: 'python' | 'bash';
  code: string;
  timeoutSec: number;
  signal: AbortSignal;
}

export interface SandboxDriverResult {
  ok: boolean;
  status: number;
  payload: unknown;
}

/** HTTP 驱动接口，也供传输测试注入。 */
export interface SandboxDriver {
  readonly id: string;
  execute(request: SandboxDriverRequest): Promise<SandboxDriverResult>;
}

export const sidecarSandboxDriver: SandboxDriver = {
  id: 'sidecar-http',
  async execute(request) {
    const response = await fetch(request.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${request.token}` },
      body: JSON.stringify({
        scopeHash: request.scopeHash,
        language: request.language,
        code: request.code,
        timeoutSec: request.timeoutSec,
      }),
      signal: request.signal,
      redirect: 'error',
    });
    const payload = await response.json().catch(() => undefined);
    return { ok: response.ok, status: response.status, payload };
  },
};

export function resolveSandboxPermissions(config: Record<string, unknown>): SandboxPermissionMatrix {
  const memberGroup = typeof config.allowMemberGroup === 'boolean'
    ? config.allowMemberGroup
    : config.allowGroupUsers === true;
  const memberPrivate = typeof config.allowMemberPrivate === 'boolean'
    ? config.allowMemberPrivate
    : config.allowPrivateUsers === true;
  return {
    admin: {
      group: config.allowAdminGroup !== false,
      private: config.allowAdminPrivate !== false,
    },
    member: { group: memberGroup, private: memberPrivate },
  };
}

function safeDriverId(driver: SandboxDriver): string {
  const raw = String(driver.id ?? '').trim();
  return /^[a-zA-Z0-9._-]{1,64}$/.test(raw) ? raw : 'custom';
}

function resolveDriver(config: Record<string, unknown>): SandboxDriver {
  const candidate = config.driver;
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as { id?: unknown }).id === 'string' &&
    typeof (candidate as { execute?: unknown }).execute === 'function'
  ) {
    return candidate as SandboxDriver;
  }
  return sidecarSandboxDriver;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const value = Number(raw);
  return Math.max(min, Math.min(max, Number.isFinite(value) ? Math.floor(value) : fallback));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function truncate(text: string, max = OUTPUT_CHARS): string {
  const value = text.trim();
  return value.length <= max ? value : `${value.slice(0, max)}…（输出已截断）`;
}

/** 防御式解析 Sidecar 响应：字段缺失/类型漂移视为失败，绝不把脏数据传给模型。 */
export function parseSandboxResponse(payload: unknown): SandboxResponse | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const raw = payload as Record<string, unknown>;
  const changedFiles = (Array.isArray(raw.changedFiles) ? raw.changedFiles : [])
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      path: typeof item.path === 'string' ? item.path : '',
      size: typeof item.size === 'number' && Number.isFinite(item.size) ? Math.max(0, item.size) : 0,
    }))
    .filter((item) => item.path && !item.path.startsWith('/') && !item.path.split('/').includes('..'))
    .slice(0, 200);
  return {
    ok: raw.ok === true,
    exitCode: typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode) ? Math.trunc(raw.exitCode) : -1,
    timedOut: raw.timedOut === true,
    stdout: typeof raw.stdout === 'string' ? raw.stdout : '',
    stderr: typeof raw.stderr === 'string' ? raw.stderr : '',
    changedFiles,
  };
}

/** WebChat 的 <img> 需要 data URL；OneBot 需要本地路径。超过内联上限时降级为附件。 */
function imagePayload(absPath: string, size: number, platform: string | undefined): string | undefined {
  if (platform !== 'webchat' && platform !== 'web') return absPath;
  if (size > MAX_INLINE_IMAGE_BYTES) return undefined;
  try {
    const mime = IMAGE_MIME_BY_EXTENSION[path.extname(absPath).toLowerCase()];
    if (!mime) return undefined;
    return `data:${mime};base64,${fs.readFileSync(absPath).toString('base64')}`;
  } catch {
    return undefined;
  }
}

function isAdminEvent(ctx: Context, event: UnifiedMessageEvent): boolean {
  try {
    const auth = ctx.get('auth') as { isAdmin?: (event: UnifiedMessageEvent) => boolean } | undefined;
    return auth?.isAdmin?.(event) === true;
  } catch {
    return false;
  }
}

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  const log = pluginLogger(ctx, name);
  const dataDir = typeof config.__dataDir === 'string' ? path.resolve(config.__dataDir) : (ctx.get('storage')?.dataDir ?? path.resolve('data'));
  const permissions = resolveSandboxPermissions(config);
  const driver = resolveDriver(config);
  const mode = selectSandboxDriver(config.driverMode);
  const local = ctx.get('localSandbox');
  const sidecar = sandboxSidecarEndpoint('exec');
  const enabled = config.enabled !== false;
  const webui = ctx.get('webui') as WebuiService | undefined;
  if (webui) {
    webui.registerRoute(name, 'GET', '/policy', () => {
      return {
        ok: true,
        enabled,
        policy: {
          admin: { group: permissions.admin.group, private: permissions.admin.private },
          member: { group: permissions.member.group, private: permissions.member.private },
        },
        sidecar: { configured: Boolean(sidecar) },
        driver: mode === 'local' ? 'local' : safeDriverId(driver),
        hostExecution: false,
      };
    });
  }
  if (!enabled) {
    log.info('沙箱执行工具已禁用（config.enabled=false）');
    return;
  }
  const defaultTimeoutSec = clampInt(config.defaultTimeoutSec, MIN_DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC, 30);
  const maxFileBytes = clampInt(config.maxFileSizeMb, 1, 100, 20) * 1024 * 1024;
  const workspaceLimits = resolveLimits(config);

  ctx.pipeline.registerTool({
    name: 'sandbox_exec',
    triggers: TRIGGERS,
    scope: 'all',
    resident: false,
    timeoutMs: 90_000,
    description:
      '在断网的隔离环境里执行 Python/Bash（可使用已安装的 pandas/matplotlib/openpyxl/pypdf），'
      + '生成图表/Excel/PDF 等文件，并在成功后把指定文件直接发回当前聊天窗口',
    parameters: {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['python', 'bash'], description: '执行语言' },
        code: { type: 'string', description: '完整脚本内容（无需自行保存文件）' },
        timeoutSec: { type: 'number', description: `执行超时秒数（1-${MAX_TIMEOUT_SEC}，默认 ${defaultTimeoutSec}）` },
        sendFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '执行成功后要直接发回聊天窗口的工作区相对路径（如 chart.png / out/report.xlsx）',
        },
      },
      required: ['language', 'code'],
    },
    async execute(
      args: Record<string, unknown>,
      { event, signal }: { event?: UnifiedMessageEvent; signal: AbortSignal },
    ) {
      if (!event) return '沙箱执行需要会话上下文（event），当前调用缺少 event。';
      if (signal.aborted) return '沙箱调用已取消，本次没有执行任何代码。';
      const admin = isAdminEvent(ctx, event);
      const allowed = admin ? permissions.admin[event.chatType] : permissions.member[event.chatType];
      if (!allowed) {
        if (admin) {
          return `已拒绝：管理员${event.chatType === 'group' ? '群聊' : '私聊'}代码执行已被权限矩阵关闭。`;
        }
        if (event.chatType === 'group') {
          return '已拒绝：群聊普通成员默认不能执行沙箱代码。请让 Bot 管理员在「隔离沙箱」配置中开启「允许群聊普通成员调用」。';
        }
        if (event.chatType === 'private') {
          return '已拒绝：非管理员私聊默认不能执行沙箱代码。请让 Bot 管理员在「隔离沙箱」配置中开启「允许非管理员私聊调用」。';
        }
      }
      const code = typeof args.code === 'string' ? args.code : '';
      if (!code.trim()) return '沙箱执行失败：code 不能为空。';
      if (code.length > MAX_CODE_CHARS) return `沙箱执行失败：脚本超过 ${formatBytes(MAX_CODE_CHARS)} 上限。`;
      const language = args.language;
      if (language !== 'bash' && language !== 'python') return '请选择 Python 或 Bash。';
      if (mode === 'local' && !local) return '内置沙箱不可用。请在支持隔离的 Linux 容器运行，或配置独立 Sidecar。';
      if (mode === 'sidecar-http' && !sidecar) return '请为独立沙箱配置有效的服务地址和访问令牌。';
      const timeoutSec = clampInt(args.timeoutSec, 1, MAX_TIMEOUT_SEC, defaultTimeoutSec);
      const scopeKey = scopeKeyOfEvent(event);
      if (!SAFE_SCOPE_KEY_RE.test(scopeKey)) return '沙箱执行需要有效的会话作用域。';
      const scopeHash = scopeHashOf(scopeKey);

      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(), timeoutSec * 1000 + 15_000);
      const requestSignal = AbortSignal.any([signal, timeoutController.signal]);
      let payload: unknown;
      try {
        const request: LocalSandboxRequest = { scopeHash, language, code, timeoutSec, signal: requestSignal };
        if (mode === 'local' && local) {
          payload = await local.execute(request);
        } else if (sidecar) {
          const response = await driver.execute({ ...request, ...sidecar });
          if (!response.ok) {
            return response.status === 401 ? '沙箱认证失败，请检查两端令牌是否一致。' : '独立沙箱拒绝了本次请求。';
          }
          payload = response.payload;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const lowered = message.toLowerCase();
        log.warn(`沙箱调用失败（${mode}）：${message.slice(0, 160)}`);
        if (signal.aborted) return '沙箱调用已取消，本次没有产生任何文件。';
        if (timeoutController.signal.aborted) {
          return `沙箱调用等待超时（${timeoutSec + 15}s），本次未投递文件。`;
        }
        if (mode === 'local') {
          if (lowered.includes('busy')) return '内置沙箱正忙（已有脚本正在运行），请稍后重试。';
          if (lowered.includes('memory budget')) return '脚本超出内置沙箱内存上限（384 MB），已强制终止。';
          if (lowered.includes('workspace') || lowered.includes('link or special file')) {
            return '工作区超出容量/条目限额或包含不安全链接，已拒绝执行。';
          }
          const detail = local?.unavailableReason?.();
          return detail
            ? `内置沙箱不可用：${detail}。`
            : '内置沙箱不可用，请查看配置中心的隔离状态。';
        }
        return '独立沙箱暂时无法连接。';
      } finally {
        clearTimeout(timer);
      }

      const result = parseSandboxResponse(payload);
      if (!result) return '沙箱返回了无法识别的响应，本次没有产生任何文件。';

      const lines: string[] = [];
      if (result.timedOut) lines.push(`沙箱执行超时（${timeoutSec}s），已强制终止整个进程组。`);
      else if (result.ok) lines.push(`沙箱执行完成（${language} · exit ${result.exitCode}）。`);
      else lines.push(`沙箱执行失败（${language} · exit ${result.exitCode}）。可修正代码后重试。`);
      lines.push(result.stdout.trim() ? `stdout：\n${truncate(result.stdout)}` : 'stdout：（无输出）');
      if (result.stderr.trim()) lines.push(`stderr：\n${truncate(result.stderr)}`);
      if (result.changedFiles.length > 0) {
        lines.push(`生成/修改文件：${result.changedFiles.map((file) => `${file.path}（${formatBytes(file.size)}）`).join('、')}`);
      }
      log.info(`sandbox_exec ${language} scope=${scopeHash} exit=${result.exitCode} files=${result.changedFiles.length}`);

      // 只有真正成功（exit 0 且未超时）才投递文件；失败时让模型先修代码。
      if (!result.ok) return lines.join('\n');
      const requested = (Array.isArray(args.sendFiles) ? args.sendFiles : [])
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
        .slice(0, MAX_SEND_FILES);
      if (requested.length === 0) return lines.join('\n');

      return collectOutboundFiles({
        requested,
        root: workspaceDirOf(dataDir, scopeKey),
        platform: event.platform,
        maxFileBytes,
        limits: workspaceLimits,
        lines,
      });
    },
  });

  log.info(`已注册沙箱工具（${mode}，默认超时 ${defaultTimeoutSec}s）`);
}

/** 复用 ext-workspace 的路径安全校验，把合法产物转成本轮 `outboundFiles` / `outboundImages`。 */
export function collectOutboundFiles(input: {
  requested: string[];
  root: string;
  platform: string | undefined;
  maxFileBytes: number;
  limits: WorkspaceLimits;
  lines: string[];
}): string | ReplyContent {
  const { requested, root, platform, maxFileBytes, limits, lines } = input;
  const images: string[] = [];
  const files: Array<{ file: string; name: string }> = [];
  const sent: string[] = [];
  for (const relPath of requested) {
    const safe = resolveWorkspacePath(root, relPath, limits);
    if (!safe.ok) {
      lines.push(`已跳过 ${relPath}：${safe.error}`);
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(safe.absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        lines.push(`已跳过 ${relPath}：不是普通文件`);
        continue;
      }
      // 双保险：realpath 必须仍在工作区内（防符号链接祖先/竞态）。
      const realRoot = fs.realpathSync(root);
      const realFile = fs.realpathSync(safe.absPath);
      const rel = path.relative(realRoot, realFile);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('路径越出工作区');
    } catch {
      lines.push(`已跳过 ${relPath}：文件不存在或路径不安全`);
      continue;
    }
    if (stat.size > maxFileBytes) {
      lines.push(`已跳过 ${relPath}：${formatBytes(stat.size)} 超过单文件上限 ${formatBytes(maxFileBytes)}`);
      continue;
    }
    const fileName = path.posix.basename(safe.relPath);
    if (images.length < 1 && IMAGE_EXTENSIONS.has(path.extname(fileName).toLowerCase())) {
      const image = imagePayload(safe.absPath, stat.size, platform);
      if (image) {
        images.push(image);
        sent.push(fileName);
        continue;
      }
    }
    files.push({ file: safe.absPath, name: fileName });
    sent.push(fileName);
  }
  if (files.length > 3) {
    lines.push(`一次最多投递 3 个文件，已省略 ${files.length - 3} 个。`);
    files.length = 3;
    sent.length = Math.min(sent.length, images.length + files.length);
  }
  lines.push(sent.length > 0 ? `已发送文件：${sent.join('、')}` : '已发送文件：（无）');
  const text = lines.join('\n');
  if (images.length === 0 && files.length === 0) return text;
  return { text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}
