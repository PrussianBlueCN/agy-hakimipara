// 查询与部分索引用同一条件。只接受规范 QQ 群号和旧版裸群键，不靠 group_id、
// 昵称或跨平台身份联动推断来源。完整键回比排除前导零、尾缀和嵌入的空字符。
const group = '(' + ['group:', 'qq:group:'].map(prefix => {
  const id = `CAST(substr(scope,${prefix.length + 1}) AS INTEGER)`;
  return `(scope COLLATE BINARY = '${prefix}' || ${id} AND ${id} BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER})`;
}).join(' OR ') + ')';

export const PUBLIC_GROUP_FACT = `${group} AND visibility='public'
  AND archived=0 AND no_inject=0 AND superseded_by=0`;
export const HUMAN_GROUP_EVENT = `${group} AND is_self=0`;
