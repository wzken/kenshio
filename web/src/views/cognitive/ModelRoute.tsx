import * as React from 'react';

const sources = { session: '会话规则', persona: '人格偏好', rule: '回合规则', schedule: '定时任务', default: '默认路由' };
const personaSources = { rule: '回合规则', session: '会话绑定', bot: '机器人绑定', default: '默认人格' };
const failures = {
  RATE_LIMIT: '限流', SERVER: '上游异常', TIMEOUT: '超时', TRANSPORT: '连接失败', EMPTY_RESPONSE: '空响应',
  MALFORMED_RESPONSE: '响应格式错误', QUOTA: '额度不足', CONTENT_FILTER: '内容被拒绝', AUTH: '鉴权失败',
  CONTEXT_OVERFLOW: '上下文过长', INVALID_REQUEST: '请求参数错误', ABORTED: '已中止', UNKNOWN: '未成功',
};
function lookup(labels: Record<string, string>, key: unknown) {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? labels[key] : undefined;
}
function model(value: unknown) {
  return typeof value === 'string' && /^[\w.:#/-]{1,96}$/u.test(value) ? value : undefined;
}

/** Only show contemporaneous observations. Never apply today's configuration to an old trace. */
export function ModelRoute({ value }: { value: unknown }) {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const from = lookup(sources, row.modelSource);
  const persona = lookup(personaSources, row.personaSource);
  const requested = model(row.requested);
  const planned = model(row.planned);
  const actual = model(row.actual);
  if (!from || !Number.isSafeInteger(row.requests) || !Array.isArray(row.failures)) return null;
  const attempts = row.failures.slice(-3).flatMap(item => {
    const name = model(item?.model);
    const cause = lookup(failures, item?.cause);
    return name && cause ? [`${name}（${cause}）`] : [];
  });
  return <div className="dx-note [overflow-wrap:anywhere]">
    <p>{Number(row.requests) > 1 ? `最后一次模型请求（共 ${row.requests} 次）` : '模型请求'} · {from}{persona && ` · 人格来源：${persona}`}</p>
    <p>{requested && requested !== planned && `指定：${requested} · `}{planned && `首选：${planned} · `}
      {actual ? `${planned && planned !== actual ? '改用' : '实际使用'}：${actual}` : '未确认成功模型'}</p>
    {attempts.length > 0 && <p>最近未成功的尝试：{attempts.join('、')}</p>}
  </div>;
}
