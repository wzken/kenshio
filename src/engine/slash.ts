import { matchCommandPrefix } from './wake-prefix.ts';

/**
 * 0-token 斜杠指令旁路：
 * - 直通执行，`skipMemory=true`，不写聊天 atoms、不调用 CompileWorkingMemory 与 LLM；
 * - 支持 `--key=value` / `--flag` / 位置参数与 `_raw`；
 * - 统一异常脱敏。
 */
export interface SlashCommand {
  name: string;
  args: Record<string, string | number | boolean>;
  _raw: string;
}

export interface SlashExecutionResult {
  command: SlashCommand;
  result: string;
  skipMemory: true;
  skipLlm: true;
}

export type SlashHandler = (command: SlashCommand) => string | Promise<string>;

const NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

function coerce(value: string): string | number | boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (NUMBER_RE.test(value)) return Number(value);
  return value;
}

function tokenize(raw: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

export function parseSlashCommand(input: string, prefixes?: readonly string[]): SlashCommand | undefined {
  const trimmed = String(input ?? '').trim();
  const match = matchCommandPrefix(trimmed, prefixes);
  if (!match) return undefined;
  const { rest } = match;
  const space = rest.search(/\s/);
  const name = (space === -1 ? rest : rest.slice(0, space)).trim();
  if (!name || name.includes('/')) return undefined;
  const raw = space === -1 ? '' : rest.slice(space + 1).trim();
  const args: Record<string, string | number | boolean> = {};
  const tokens = tokenize(raw);
  let positional = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2);
      const equals = body.indexOf('=');
      if (equals >= 0) {
        args[body.slice(0, equals)] = coerce(body.slice(equals + 1));
        continue;
      }
      const next = tokens[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[body] = coerce(next);
        index += 1;
      } else {
        args[body] = true;
      }
      continue;
    }
    args[`_${positional}`] = coerce(token);
    positional += 1;
  }
  return { name, args, _raw: raw };
}

export async function executeSlashCommand(
  input: string,
  handlers: Record<string, SlashHandler>,
  prefixes?: readonly string[],
): Promise<SlashExecutionResult> {
  const command = parseSlashCommand(input, prefixes);
  if (!command) throw new Error(sanitizeSlashError(new Error('not a slash command')));
  const handler = handlers[command.name];
  if (!handler) throw new Error(sanitizeSlashError(new Error('unknown slash command')));
  try {
    const result = await handler(command);
    return { command, result, skipMemory: true, skipLlm: true };
  } catch (error) {
    throw new Error(sanitizeSlashError(error));
  }
}

/** 统一异常脱敏：不泄露内部错误消息、路径或堆栈。 */
export function sanitizeSlashError(error: unknown): string {
  void error;
  return '命令执行失败，请稍后重试';
}
