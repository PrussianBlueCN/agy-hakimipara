import { computeMemoryClarity } from '../bm25-search.js';
import { parsePlatformKey } from '../platform-key.js';
import { canDiscussOwnPlan, isPersonalPlanText } from './memory-v3-intelligence.js';
import { hasRelevantPendingClaim } from './pending-claim-hints.js';
import { hasLaterPlanOutcome, resolveOwnPlanHint } from './plan-status.js';
import { classifyPlanTimeline, DEFAULT_PLAN_AGE_DAYS } from './plan-timeline.js';
import { matchesPlanTopic } from './plan-topic.js';

const peerHint = '[主动回忆提示] 本轮明确提到的是本群另一位群友的公开计划。别把计划算到当前发言人身上。若进展还不清楚，可顺口问一句，不要主动点名、@ 或复述旧消息。';
const unnamedHint = '[主动回忆提示] 本群另一位群友曾提到这个计划。若合适，可以不点名地顺口关心一句进展。不要透露当事人、旧细节或来源，不要 @，不要把这件事算到当前发言人身上。';
const possessive = /^(?:话说|请问|想问下|想问一下|说到|说起)?\s*([\p{L}\p{N}_-]{1,30}?)\s*(?:(?:上次|之前|先前|以前)?(?:说过?|提过|提到)?的|那(?:次|趟)|(?=去)|(\s+))\s*(.+)$/u;
const selfOrTime = /^(?:我|俺|本人|自己|咱|我们|这次|那次|上次|这趟|之前|最近|今年|明年|下周|下个?月|周末|明天|今天|这周|计划|准备|打算|决定|想|还|要不要|什么时间|什么时候|哪天|何时|怎么|几时|啥时候|建议|合适|最好|比较|适合|应该|可以)+$/u;
const trip = /旅行|旅游|行程|自驾|度假|出游|之旅|之行/u;
const genericName = /^(?:[你您他她它谁]们?|群友|朋友|主人|大家|有人|别人|他人|对方|同学|同事|同伴|人家|某人|群里|群主|管理员|\d+)$/u;
const unsuitable = /[，,。；;：:、]|(?:假如|假设|如果|要是|不想|改期|取消|结束|完成|不去了|回来|不谈|别问|已经|说笑|取笑|开玩笑|玩梗)|(?:定了|确定了|订好了|定好了|安排好了)(?:啊|呀|哦|啦)?[!！.。]*$/u;
const disputed = /真假|真是?假|是(?:不是)?[真假]的|属实|造谣|谣言|有这回事|泡汤|(?:去|成|办|走|赶|做)不了|不成行/u;
const reported = /^(?!请问|话说|来聊|继续聊|再聊)([\p{L}\p{N}_-]{1,30}?)(?:在聊|聊|说|问(?!题)|提起|提到|谈起)/u;
const activity = /旅行(?![社箱包装者])|旅游(?![局业])|行程(?!码)|自驾游?|度假|出游|之旅|之行|考研|搬家|跳槽|换工作|面试|考试|比赛|大会|演唱会|音乐会|展览|马拉松|出差|开学|入职|手术|培训|发布会|展会|签售会|见面会/u;
const qualifier = /^(?:话说|请问|说到|聊聊|还记得|说起|说的|提到的|提过的|聊过的|那个|这个|那次|这次|那趟|这趟|原来|之前|最近|关于|上回|上次|去|到|前往|在|赴|下个?月|上个?月|下周|上周|明年|今年|的)/u;
const progressGiven = /已(?:订|定|买|敲定|出发|安排|成行|出结果)|(?:订完|订好|安排好|定好|搞定|敲定|确定)了(?!吗|没|[?])/u;

function normalizeTrip(text) {
  // 只给常见的“杭州行定了吗”补全旅行词，不把“杭州行业”之类当作行程。
  return text.replace(/(?<![旅出之])行(?=定|确|订|进展|安排|还|怎么样|如何|何时|什么时间|什么时候|呢|[?！!]|$)/u, '旅行');
}

// 无点名时，活动和限定它的地点、学校、公司或项目等必须成对出现。
// 单独“杭州”“考研”“搬家”都不够，时间词也不能充当具体限定。
function detailIn(topic) {
  const action = activity.exec(topic);
  if (!action) return '';
  let detail = topic.slice(0, action.index).trim().replace(/的$/, '');
  while (qualifier.test(detail)) detail = detail.replace(qualifier, '').trim();
  if (selfOrTime.test(detail) || genericName.test(detail)
    || /^(?:[本上下这每今明昨后前周第\d一二三四五六七八九十几两半]+个?(?:年|月份?|星期|周|天|日|号|次|点|小时)|那场|这场|开始|想去|准备|计划|安排|报名|参加|学校|公司|大学|工作)$/u.test(detail)) return '';
  return /^[\p{L}\p{N}_-]{2,30}$/u.test(detail) ? detail : '';
}

function reference(clause) {
  const match = possessive.exec(clause.trim());
  if (!match) return null;
  const [, name, space, body] = match;
  // “什么时候去杭州旅行”“杭州旅行的景点”都不是点名。
  if (selfOrTime.test(name) || trip.test(name)) return null;
  return { name, body, space };
}

function canAsk(fact, topic, nowMs) {
  if (fact.visibility !== 'public' || fact.archived || fact.no_inject || fact.superseded_by || fact.topic_blocked
    || fact.fact_key?.startsWith('habit-candidate.') || (fact.kind === 'habit' && fact.category === '候选习惯')) return false;
  const updated = fact.updated_at || fact.created_at;
  if (!Number.isFinite(updated) || !Number.isFinite(fact.created_at)
    || fact.created_at <= 0 || fact.created_at > updated || nowMs - updated < DEFAULT_PLAN_AGE_DAYS * 86_400_000) return false;
  return ['vivid', 'clear'].includes(computeMemoryClarity(fact, nowMs).tier)
    && isPersonalPlanText(fact.content)
    && (!fact.quote || (isPersonalPlanText(fact.quote) && matchesPlanTopic(fact.content, fact.quote)))
    && classifyPlanTimeline(fact.content, fact.quote).phase === 'future_plan'
    && matchesPlanTopic(fact.content, topic);
}

// 只有本轮已展示的本群公开计划才可触发。额外查询仅用于否决，不把被截掉的
// 同一目的地计划、同名档案、本人在他群的计划拿来补全本轮或告知模型。
function ambiguous(db, group, scopes, fact, detail, topic) {
  const duplicate = db.prepareCached(`SELECT 1 FROM member_profiles a JOIN member_profiles b ON a.group_id=b.group_id
    WHERE a.group_id=? AND a.user_id=? AND b.user_id<>a.user_id AND trim(a.nickname)<>''
      AND trim(a.nickname)=trim(b.nickname) COLLATE NOCASE LIMIT 1`).get(group.id, fact.owner_uid);
  if (duplicate) return true;
  const other = db.prepareCached(`SELECT content,quote FROM memory_facts INDEXED BY idx_facts_active_vis
    WHERE archived=0 AND scope IN (?,?) AND visibility='public' AND id<>?
      AND no_inject=0 AND superseded_by=0 AND topic_blocked=0 AND instr(lower(content),lower(?))>0 LIMIT 33`);
  let checked = 0;
  for (const row of other.iterate(...scopes, fact.id, detail)) {
    if (++checked > 32 || (classifyPlanTimeline(row.content, row.quote).phase === 'future_plan'
      && matchesPlanTopic(row.content, topic))) return true;
  }
  return false;
}

function unnamedPlan(input, group, line, clauses) {
  const { db, currentScope, expandQqCompatibleScopes, currentTurn, localFacts, nowMs } = input;
  if (!localFacts.length || clauses.length !== 1 || unsuitable.test(line) || disputed.test(line) || progressGiven.test(line)
    || /[我俺咱你您他她]|本人|自己|亲戚|打听|转述/u.test(line) || !canDiscussOwnPlan(line)) return null;
  // “准备参加比赛”可能是发言人的新安排。“比赛准备得怎么样”是问已有计划。
  if (classifyPlanTimeline(line).phase === 'future_plan'
    && !/准备(?:得|的)?(?:如何|怎样|怎么样|咋样)/u.test(line)) return null;
  const topic = normalizeTrip(line);
  const detail = detailIn(topic);
  if (!detail) return null;
  const scopes = expandQqCompatibleScopes(currentScope);
  const candidates = localFacts.filter(f => scopes.includes(f.scope) && f.owner_uid !== currentTurn.userId
    && /^[1-9]\d{0,23}$/.test(f.owner_uid) && f.content.toLowerCase().includes(detail.toLowerCase())
    && canAsk(f, topic, nowMs));
  if (!candidates.length) return null;
  const [fact] = candidates;
  if (candidates.length > 1 || ambiguous(db, group, scopes, fact, detail, topic)
    || resolveOwnPlanHint(input)
    || hasRelevantPendingClaim({ db, scopes, uid: fact.owner_uid, isPrivate: false, text: topic, nowMs })
    || hasLaterPlanOutcome(db, scopes, fact, nowMs)) return '';
  return unnamedHint;
}

// null 才允许继续检查发言人本人的计划。提到了别人但无法核准时返回空串，
// 避免两人都有同一目的地时将甲的行程张冠李戴到乙身上。
export function resolvePeerPlanHint(input) {
  const { db, currentScope, isPrivateSession, currentTurn, nowMs, expandQqCompatibleScopes, localFacts, precomputedFacts } = input;
  if (isPrivateSession) return null;
  const group = parsePlatformKey(currentScope);
  if (!group || group.key !== currentScope || group.kind !== 'group'
    || (group.platform && group.platform !== 'qq')) return '';
  const { userId, text } = currentTurn || {};
  if (typeof text !== 'string' || text.length > 600 || /[\r\n]/.test(text)
    || typeof userId !== 'string' || !/^[1-9]\d{0,23}$/.test(userId) || !Number.isFinite(nowMs)) return '';
  const line = text.normalize('NFKC').trim();
  if (Array.isArray(precomputedFacts) && precomputedFacts.some(row => {
    const shown = localFacts.find(f => f.id === row?.id);
    return shown && ((row.scope && row.scope !== shown.scope)
      || (row.owner_uid != null && row.owner_uid !== shown.owner_uid));
  })) return '';
  const clauses = line.split(/[,。;:、!?]/u).filter(s => s.trim());
  const mention = clauses.map(reference).find(Boolean);
  if (!mention) {
    // “甲聊杭州旅行吗”只是提及甲。不能替甲确认，也不能追问同样要去杭州的乙。
    const speaker = reported.exec(line)?.[1];
    if (speaker && !selfOrTime.test(speaker) && !trip.test(speaker)) return '';
    // 省掉“的”时，只核对本次已显示的本群档案，按主键查昵称，不遍历成员表。
    for (const f of localFacts) {
      if ((f.scope !== group.bareKey && f.scope !== 'qq:' + group.bareKey)
        || f.visibility !== 'public' || !f.owner_uid || f.owner_uid === userId) continue;
      const nick = db.prepareCached('SELECT nickname FROM member_profiles WHERE group_id=? AND user_id=?')
        .get(group.id, f.owner_uid)?.nickname?.trim();
      if (nick && !selfOrTime.test(nick) && line.startsWith(nick)) return '';
    }
    return unnamedPlan(input, group, line, clauses);
  }
  const { name, body, space } = mention;
  if (space || clauses.length !== 1 || genericName.test(name) || unsuitable.test(line) || disputed.test(line) || progressGiven.test(line)
    || /[你我他她]|说过|打听|告诉|转述|父亲|母亲|哥哥|弟弟|姐姐|妹妹|爸|妈|对象|家人|妻子|丈夫/u.test(body)
    || !canDiscussOwnPlan(body)) return '';
  // 只依据此群的昵称。普通召回展示用的跨群回退、私聊备注和别名不能确定计划归属。
  const members = () => db.prepareCached('SELECT user_id FROM member_profiles WHERE group_id=? AND trim(nickname)=? COLLATE NOCASE LIMIT 2')
    .all(group.id, name);
  // “小林的行程”没有提到具体行程。“杭州的行程”仍交给本人计划检查。
  if (trip.exec(body)?.index === 0) return members().length ? '' : unnamedPlan(input, group, line, clauses);
  const topic = normalizeTrip(body);
  const scopes = expandQqCompatibleScopes(currentScope);
  const candidates = localFacts.filter(f => scopes.includes(f.scope) && f.owner_uid !== userId
    && /^[1-9]\d{0,23}$/.test(f.owner_uid) && canAsk(f, topic, nowMs));
  if (!candidates.length) return '';
  const rows = members();
  if (rows.length !== 1) return '';
  const matches = candidates.filter(f => f.owner_uid === rows[0].user_id);
  if (matches.length !== 1) return '';
  const [fact] = matches;
  if (hasRelevantPendingClaim({ db, scopes, uid: fact.owner_uid, isPrivate: false, text: topic, nowMs })
    || hasLaterPlanOutcome(db, scopes, fact, nowMs)) return '';
  return peerHint;
}
