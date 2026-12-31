/**
 * 只读/停用期间的会话仍有原话与隐私分区，但不是长期记忆来源。
 * 逐原子记录而非跳动蒸馏游标，避免丢掉切换前尚未处理的分区积压。
 * 所有使用处使用 atoms a；无标记的 v2 历史沿用原策略，损坏的元数据拒绝学习。
 */
export const LONG_TERM_SOURCE_SQL = `(CASE WHEN json_valid(a.meta) THEN
  json_type(a.meta) = 'object' AND COALESCE(json_type(a.meta, '$.sessionOnly'), 'false') = 'false'
  ELSE 0 END)`;
