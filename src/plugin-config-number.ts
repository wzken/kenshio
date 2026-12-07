interface NumberConstraints {
  min?: number;
  max?: number;
  integer?: boolean;
}

export function pluginConfigNumberError({ min, max, integer }: NumberConstraints, value: unknown): string | null {
  const valid = typeof value === 'number' && Number.isFinite(value)
    && (!integer || Number.isInteger(value))
    && (min === undefined || value >= min)
    && (max === undefined || value <= max);
  if (valid) return null;

  const kind = integer ? '整数' : '有限数字';
  if (min !== undefined && max !== undefined) return `必须为 ${min} 至 ${max} 之间的${kind}`;
  if (min !== undefined) return `必须为不小于 ${min} 的${kind}`;
  if (max !== undefined) return `必须为不大于 ${max} 的${kind}`;
  return `必须为${kind}`;
}
