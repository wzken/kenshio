import type { ApiError } from './utils.ts';

const STATUS_COPY: Record<number, string> = {
  400: '请求参数有误，请检查后重试。',
  401: '登录已过期，请重新登录后重试。',
  403: '没有权限执行此操作，请联系管理员。',
  404: '目标不存在或已被删除，请刷新后重试。',
  409: '数据已被其他人更新，请刷新后重试。',
  413: '文件过大，超出服务端允许的上限。',
  415: '不支持的文件格式，请检查后重试。',
  500: '服务暂时异常，请稍后重试；若持续失败请查看实时日志。',
};

export function isApiStatus(error: unknown, status: number): boolean {
  return Boolean(error && typeof error === 'object' && (error as ApiError).status === status);
}

/** 将 API/网络异常统一成用户能理解的中文，不透传原始堆栈或英文错误。 */
export function friendlyError(error: unknown): string {
  if (error && typeof error === 'object') {
    const status = Number((error as ApiError).status);
    if (Number.isFinite(status) && STATUS_COPY[status]) return STATUS_COPY[status]!;
  }
  if (error instanceof TypeError && /fetch|network/i.test(error.message)) {
    return '网络连接失败，请检查网络或服务是否在线后重试。';
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (!message || /^HTTP \d+$/.test(message) || /Failed to fetch/i.test(message)) {
      return '操作未完成，请稍后重试。';
    }
    // 后端已有的中文校验提示可以保留；纯英文/内部异常统一隐藏。
    return /[\u4e00-\u9fa5]/.test(message) ? message : '操作未完成，请稍后重试。';
  }
  return '操作未完成，请稍后重试。';
}
