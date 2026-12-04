import { normalizeWakePrefixes } from '../../../src/engine/wake-prefix.ts';

export function wakePrefixExamples(config?: Record<string, unknown>) {
  const value = config?.wakePrefixes;
  const [commandPrefix] = normalizeWakePrefixes(
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined,
  );
  const chatWakeSuffix = typeof config?.chatWakePrefix === 'string' ? config.chatWakePrefix.trim() : '';
  return {
    commandPrefix,
    chatPrefix: `${commandPrefix}${chatWakeSuffix}`,
    groupWakePrefixRequired: chatWakeSuffix.length > 0,
    privateWakePrefixRequired: config?.privateWakePrefixRequired === true,
  };
}
