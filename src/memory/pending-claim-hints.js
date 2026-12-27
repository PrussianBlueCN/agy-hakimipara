import { computeMemoryClarity, passesMemoryQueryGate, tokenizeDetailed } from '../bm25-search.js';
import { classifyMemoryConfidence } from './memory-v3-intelligence.js';
import { PENDING_CLAIM_TTL_MS } from './pending-claims.js';

// 只用完整实词匹配。拼接的近期群聊、同一个单字、时间词或“喜欢”不能成为追问依据。
const generic = new Set((
  '自己 本人 主人 对方 群友 大家 最近 之前 以前 以后 昨天 明天 今年 去年 明年 这次 那个 这个 ' +
  '下周 本周 上周 下月 上月 每天 每次 明晚 偶尔 常常 一直 平时 平常 刚才 已经 还是 好像 听说 可能 ' +
  '只喝 只吃 喜欢 爱好 偏爱 觉得 计划 打算 准备 事情 情况 工作 多少 这样 现在 然后 需要 一起 ' +
  'really like likes love about some only just have this now'
).split(' '));

function topicWords(text) {
  return [...tokenizeDetailed(text).wordTokens].filter(w =>
    !generic.has(w) && !/^[你我他她它]/.test(w)
    && (/^[\p{Script=Han}]{2,}$/u.test(w) || /^[a-z][a-z0-9_-]{2,}$/.test(w)));
}

// 此函数只返回布尔值。待核实的内容、归属、来源、指令都不能拼进模型输入。
export function hasRelevantPendingClaim({ db, scopes, uid, isPrivate, text, nowMs }) {
  if (typeof text !== 'string' || !passesMemoryQueryGate(text)
    || classifyMemoryConfidence(text).level !== 'confirmed'
    || /^\s*[/!.。]|\[CQ:|https?:\/\/|转发|引用|别人|人家|朋友说|[他她](?:们|说|想|在|正|喜欢|爱|会|要)/i.test(text)) return false;
  const words = new Set(topicWords(text));
  if (!words.size) return false;
  const matches = value => topicWords(value).some(w => words.has(w));
  const marks = scopes.map(() => '?').join(',');
  const visibility = isPrivate ? 'dm' : 'public';
  const claims = db.prepareCached(`
    SELECT fact_key, content FROM memory_pending_claims
    WHERE scope IN (${marks}) AND owner_uid=? AND visibility=?
      AND created_at>? AND created_at<=? AND updated_at<=?
    ORDER BY updated_at DESC, id DESC LIMIT 12
  `).all(...scopes, uid, visibility, nowMs - PENDING_CLAIM_TTL_MS, nowMs, nowMs);
  for (const claim of claims) {
    if (!claim.content || classifyMemoryConfidence(claim.content).level === 'joke') continue;
    const claimMatch = matches(claim.content);
    if (!claim.fact_key) {
      if (claimMatch) return true;
      continue;
    }
    // 归档、禁止注入等操作可能发生在候选入库之后。这里不能借助跨群或跨端召回。
    const rows = db.prepareCached(`
      SELECT * FROM memory_facts WHERE scope IN (${marks}) AND owner_uid=? AND fact_key=?
      ORDER BY no_inject DESC, archived ASC, updated_at DESC LIMIT 8
    `).all(...scopes, uid, claim.fact_key);
    if (!rows.length) {
      if (claimMatch) return true;
      continue;
    }
    if (rows.some(r => r.no_inject || r.visibility !== visibility)) continue;
    if (rows.some(r => !r.archived && !r.superseded_by && !r.fact_key.startsWith('habit-candidate.')
      && !(r.kind === 'habit' && r.category === '候选习惯')
      && classifyMemoryConfidence(r.content, r.quote).level === 'confirmed'
      && ['clear', 'vivid'].includes(computeMemoryClarity(r, nowMs).tier)
      && (claimMatch || matches(r.content)))) return true;
  }
  return false;
}
