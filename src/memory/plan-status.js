import { computeMemoryClarity, passesMemoryQueryGate } from '../bm25-search.js';
import { buildProactiveMemoryRecallHint, canDiscussOwnPlan, isPersonalPlanText } from './memory-v3-intelligence.js';
import { hasRelevantPendingClaim } from './pending-claim-hints.js';
import { DEFAULT_PLAN_AGE_DAYS, classifyPlanTimeline, isPlanClosed } from './plan-timeline.js';
import { preparePlanTopic } from './plan-topic.js';
import { HUMAN_GROUP_EVENT, PUBLIC_GROUP_FACT } from './plan-group-scope.js';

// 跨群候选不参与普通检索、预热、手账或画像，也不把原文写到召回追踪中。
function otherGroupPlanCandidates(db, scopes, uid, nowMs) {
  return db.prepareCached(`SELECT id, scope, owner_uid, visibility, content, quote, fact_key,
      created_at, updated_at, importance, hits, first_era
    FROM memory_facts INDEXED BY idx_plan_group_facts
    WHERE ${PUBLIC_GROUP_FACT} AND owner_uid=? AND updated_at<=?
      AND scope NOT IN (?,?) AND topic_blocked=0 AND created_at>0 AND created_at<=updated_at
      AND fact_key NOT LIKE 'habit-candidate.%' AND NOT (kind='habit' AND category='候选习惯')`)
    .iterate(uid, nowMs - DEFAULT_PLAN_AGE_DAYS * 86_400_000, ...scopes);
}

// 在发给模型之前独立查验。外群事实仅用来决定是否追加一句不含原文的提示。
export function resolveOwnPlanHint({
  db, currentScope, isPrivateSession, currentTurn, nowMs, expandQqCompatibleScopes, localFacts, precomputedFacts,
}) {
  const { userId: uid, text } = currentTurn;
  if (!canDiscussOwnPlan(text)) return '';
  const scopes = expandQqCompatibleScopes(currentScope);
  const clear = row => ['vivid', 'clear'].includes(computeMemoryClarity(row, nowMs).tier);
  const candidates = localFacts.filter(f => scopes.includes(f.scope) && f.owner_uid === uid
    && !f.archived && !f.no_inject && !f.superseded_by && !f.topic_blocked
    && !f.fact_key?.startsWith('habit-candidate.') && !(f.kind === 'habit' && f.category === '候选习惯')
    && clear(f));
  if (!isPrivateSession && passesMemoryQueryGate(text)) {
    // 预热后被移到另一个群的行，本轮不沿用其旧归属。正常预热仅含本群 ID。
    const warmScopes = new Map();
    if (Array.isArray(precomputedFacts)) {
      for (const f of precomputedFacts) if (f?.scope) warmScopes.set(f.id, f.scope);
    }
    for (const f of otherGroupPlanCandidates(db, scopes, uid, nowMs)) {
      if (warmScopes.has(f.id) && warmScopes.get(f.id) !== f.scope) continue;
      if (clear(f)) candidates.push(f);
    }
  }
  const followUp = buildProactiveMemoryRecallHint({
    facts: candidates.map(f => ({
      id: f.id, scope: f.scope, visibility: f.visibility, ownerUid: f.owner_uid,
      content: f.content, quote: f.quote, updatedAt: f.updated_at || f.created_at, createdAt: f.created_at,
    })),
    currentScope, isPrivateSession, currentTurn, nowMs,
  });
  if (!followUp) return '';
  const fact = candidates.find(f => f.id === followUp.factId);
  const sourceScopes = expandQqCompatibleScopes(fact.scope);
  if (!scopes.includes(fact.scope) && hasRelevantPendingClaim({
    db, scopes: sourceScopes, uid, isPrivate: false, text, nowMs,
  })) return '';
  return hasLaterPlanOutcome(db, sourceScopes, fact, nowMs) ? '' : followUp.hint;
}

// 同一人可能在一条消息里结束旧安排并提出另一个计划。按分句把结果绑到具体话题，
// 不能仅凭整句的最后一个动作判定所有行程的状态。
function closedFor(topic, text, sameKey = false) {
  if (!text || !isPersonalPlanText(text)) return false;
  if (isPlanClosed(text) && (sameKey || topic.matches(text))) return true;
  const pieces = text.split(/[，,；;。！!\n]/u);
  if (pieces.length === 1) return false;
  return pieces.some((part, i) => isPlanClosed(part) && (topic.matches(part)
    || (i > 0 && /^(?:已经|已|刚刚?)?(?:取消|放弃|结束|完成|不去)了?$/.test(part.trim())
      && topic.matches(pieces[i - 1]))));
}

const reschedule = /(?:改期|延期|推迟|延后)(?:了|到|至)|提前(?:到|至)/u;

// 只接受本人对同一件事的明确改期。它可以延后询问，不能解除更早的取消。
function isRescheduled(topic, text) {
  if (!reschedule.test(text) || !isPersonalPlanText(text)) return false;
  const line = text.normalize('NFKC').trim();
  return /^(?:我(?!们)|本人|俺)/u.test(line)
    && !/[,;、\n?]|[。!].|[吗嘛呢吧]|是否|能否|如果|假如|要是|假设|考虑|打算|准备|建议|觉得|想把|不|没|未/u.test(line)
    && topic.matches(line);
}

function isRestart(topic, text) {
  return /^(?:我|本人|俺).*(?:重新|恢复|重启|又准备|又打算)/u.test(text)
    && !reschedule.test(text)
    && isPersonalPlanText(text) && classifyPlanTimeline(text).phase === 'future_plan'
    && topic.matches(text);
}

// 只在有合格计划时检查本人的后续记录。群内结案在其他 QQ 群同样有效，私聊只查原会话。
// scopes 是计划来源的兼容键。fact_key 在不同群可能重名，跨群必须按实际话题核实。
export function hasLaterPlanOutcome(db, scopes, fact, nowMs) {
  const topic = preparePlanTopic(fact.content);
  const cutoff = nowMs - DEFAULT_PLAN_AGE_DAYS * 86_400_000;
  const marks = scopes.map(() => '?').join(',');
  const disputed = db.prepareCached(`SELECT 1 FROM memory_conflicts INDEXED BY idx_conflicts_pending_owner
    WHERE scope IN (${marks}) AND owner_uid=? AND status='pending'
      AND (left_fact_id=? OR right_fact_id=?) LIMIT 1`);
  if (disputed.get(...scopes, fact.owner_uid, fact.id, fact.id)) return true;
  const group = /^(?:qq:)?group:[1-9]\d*$/.test(fact.scope) && fact.visibility === 'public';
  // 显式按本人和时间走部分索引。否则 ANALYZE 后优化器有时会改为遍历两个群前缀。
  const events = group ? `INDEXED BY idx_plan_group_events WHERE ${HUMAN_GROUP_EVENT}`
    : `WHERE scope IN (${marks}) AND is_self=0`;
  const facts = group ? `INDEXED BY idx_plan_group_facts WHERE ${PUBLIC_GROUP_FACT}`
    : `WHERE scope IN (${marks}) AND visibility=? AND archived=0 AND no_inject=0 AND superseded_by=0`;
  // updated_at 也可能因检索而改变。只有本人明确重启计划才允许忽略更早的取消记录。
  let since = fact.created_at || fact.updated_at;
  const messages = db.prepareCached(`SELECT text, created_at FROM raw_events
    ${events} AND user_id=? AND created_at>=? AND created_at<=?
    ORDER BY created_at DESC, id DESC`);
  for (const row of messages.iterate(...(group ? [] : scopes), fact.owner_uid, since, nowMs)) {
    if (!topic.possible(row.text)) continue;
    const text = row.text.replace(/^[@＠][^\s]+\s+/u, '');
    if (row.created_at > cutoff && isRescheduled(topic, text)) return true;
    if (isRestart(topic, text)) {
      if (row.created_at > cutoff) return true;
      since = row.created_at;
      break;
    }
    if (closedFor(topic, text)) return true;
  }
  // 后来的结论即使不在普通检索前几名也有效。原始消息过期时，保留的重新安排也会阻止过早追问。
  const later = db.prepareCached(`SELECT scope, content, fact_key, quote, updated_at FROM memory_facts
    ${facts} AND owner_uid=? AND id<>? AND updated_at>=? AND updated_at<=?`);
  const args = group ? [] : [...scopes, fact.visibility];
  for (const row of later.iterate(...args, fact.owner_uid, fact.id, since, nowMs)) {
    const sameKey = scopes.includes(row.scope) && fact.fact_key && row.fact_key === fact.fact_key;
    if (!sameKey && !topic.possible(row.content) && !topic.possible(row.quote)) continue;
    if (row.quote && !isPersonalPlanText(row.quote)) continue;
    if (row.updated_at > cutoff && [row.content, row.quote].some(text =>
      isRestart(topic, text) || isRescheduled(topic, text))) return true;
    if (closedFor(topic, row.content, sameKey) || closedFor(topic, row.quote)) return true;
  }
  return false;
}
