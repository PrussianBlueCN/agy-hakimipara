/**
 * 长期记忆提示词注入拼装与召回轨迹落盘模块 (src/memory/prompt-injection.js)
 *
 * 从 src/memory-sqlite.js 解耦出的提示词渲染与召回审计层：
 * - renderProfileHint / buildPromptInjection：聚合 L1 事实、联动群记忆、猫猫自述、未了约定、重要日子、多维好感画像与角色手账；
 * - recheckFacts：预热到正式发送之间的二次可见性与归档状态核验；
 * - enqueueTrace / flushTraces / listRecentRecalls：异步微批落盘最近 300 条召回追踪记录。
 */
import { createRecallTraces } from './recall-traces.js';
import { computeMemoryClarity, computeMemoryDecayFactor, isShortTermStateFact, formatFactByClarity, tokenizeMultilingual } from '../bm25-search.js';
import { parsePlatformKey } from '../platform-key.js';
import { buildConflictConfirmationHint, classifyMemoryConfidence } from './memory-v3-intelligence.js';
import { hasRelevantPendingClaim } from './pending-claim-hints.js';
import { resolveOwnPlanHint } from './plan-status.js';
import { resolvePeerPlanHint } from './plan-peer.js';
import {
  formatMultiDimAffectionPrompt,
  resolveRelationshipToneContext,
  roundAffectionScore,
  roundDimensionScore,
} from '../affection-system.js';
import {
  formatSelfFactLine,
  isAskingAboutCatSelf,
  needsContextCorefExpansion,
} from '../cat-memory-v20.js';
import {
  computeMetMilestoneLine,
  getUpcomingMajorFestival,
} from '../lunar-days.js';
import { appendLinkedGroupInjections } from './linked-groups.js';
import { safeParseJsonArray, safeParseJsonObj } from './profile-json.js';
import { sanitizeDisplayName } from './text-and-member-heuristics.js';

function exactSpeakerId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  return /^[1-9]\d{0,23}$/.test(String(value)) ? String(value) : '';
}

export function createPromptInjectionMethods({
  db,
  isClosed = () => false,
  getAffectionConfig,
  isMergedUser = () => false,
  resolveQualityRow = () => null,
  getQuerySlangFn = () => null,
  resolveOwnerQq,
  resolveFirstOwnerAt,
  findIdentityLink,
  getIdentityCluster,
  buildClusterWhereSql,
  buildOwnerInteropPlan,
  prepareRecallStmt,
  recall,
  trackingScope,
  recentInjectionTracker,
  peerInjectionCooldown,
  expandQqCompatibleScopes,
  listSelfFacts,
  listPromises,
  listUpcomingSpecialDays,
  buildRoleBondPromptLines,
  profileHints,
  metrics,
  resolveWechatUid = null,
  getIdentityLinks = null,
  lookupFriendRemark = null,
  lookupGroupCard = null,
} = {}) {
  function renderProfileHint(prof, isPrivate, uid, scores = prof, qualityInfo) {
    const affCfg = getAffectionConfig();
    const quality = affCfg.relationshipMode === 'quality';
    const context = quality ? (qualityInfo ?? resolveRelationshipToneContext(scores)) : {};
    const aliases = safeParseJsonArray(prof.aliases_json, 6);
    const tags = safeParseJsonArray(prof.tags_json, 8);
    const jokes = safeParseJsonArray(prof.jokes_json, 4);
    const affScore = roundAffectionScore(scores.affinity);
    const affTrust = roundDimensionScore(scores.trust);
    const affIntimacy = roundDimensionScore(scores.intimacy);
    const affLine = affCfg.enabled
      ? formatMultiDimAffectionPrompt({
        affinity: affScore,
        trust: affTrust,
        intimacy: affIntimacy,
        ...context,
        locked: Boolean(scores.affinity_locked),
        imprint: quality ? null : safeParseJsonObj(prof.emotion_imprint_json),
        milestones: quality ? [] : safeParseJsonArray(prof.milestones_json, 12),
        streakDays: Number(scores.streak_days) || 0,
        includeHint: affCfg.injectPromptStyle,
      })
      : (quality ? '' : `互动好感=${affScore}`);
    const hasMeaningfulAffection = Boolean(affLine) && (
      affScore < 0 || affScore >= 10 || affTrust >= 15 || affIntimacy >= 15 || Boolean(scores.affinity_locked)
      || (quality && (context.familiarity >= 20 || context.recentHurt || context.recentRepair))
    );
    if (isPrivate) {
      const nick = prof.dm_nickname || prof.nickname || uid;
      const rel = prof.dm_relation || prof.relation;
      const sum = prof.dm_summary || prof.summary;
      if (sum || rel || hasMeaningfulAffection || tags.length || aliases.length) {
        const desc = [
          nick,
          aliases.length ? `称呼:${aliases.slice(0, 4).join('/')}` : '',
          rel ? `关系:${rel}` : '',
          affLine,
          tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
          sum || '',
        ].filter(Boolean).join(' · ');
        return (`- [私聊画像] ${desc}`);
      }
    } else if (prof.summary || prof.relation || hasMeaningfulAffection || tags.length || jokes.length || aliases.length) {
      const desc = [
        prof.nickname || uid,
        aliases.length ? `称呼:${aliases.slice(0, 4).join('/')}` : '',
        prof.relation ? `关系:${prof.relation}` : '',
        affLine,
        tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
        prof.summary || '',
        jokes.length ? `梗:${jokes.slice(0, 2).join('/')}` : '',
      ].filter(Boolean).join(' · ');
      return (`- [画像] ${desc}`);
    }
    return '';
  }

  function recheckFacts(candidates, scope, isPrivate, owner, isWechat, interop, nowMs) {
    if (!candidates.length) return [];
    const plan = buildOwnerInteropPlan(scope, isPrivate, owner, isWechat, interop);
    const ids = candidates.filter((f) => f && !f.no_inject && !f.noInject).map((f) => f.id);
    const placeholders = plan.scopes.map(() => '?').join(',');
    const visibility = isPrivate ? '1=1' : `COALESCE(f.visibility,'public') <> 'dm'
      AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet'`;
    return prepareRecallStmt(`SELECT f.* FROM json_each(?) ids JOIN memory_facts f ON f.id=ids.value
      WHERE f.archived=0 AND COALESCE(f.no_inject,0)=0 AND ${visibility}
      AND NOT (f.kind='habit' AND f.category='候选习惯') AND COALESCE(f.superseded_by,0)=0
      AND (f.scope IN (${placeholders})${plan.crossScopeOwnerFts}) ORDER BY ids.key`)
      .all(JSON.stringify(ids), ...plan.scopes, ...plan.crossOwnerArgs)
      .filter(row => computeMemoryDecayFactor(row.updated_at || row.created_at, nowMs, {
        isTransient: isShortTermStateFact(row.content), importance: row.importance,
      }) > 0);
  }

  const { enqueueTrace, flushTraces, listRecentRecalls } = createRecallTraces({ db, metrics, isClosed });
  const proactiveRecallCooldowns = new Map();
  const conflictHintCooldowns = new Map();

  function visibleConflictHint({
    sc, speakerId, roleBondSpeakerId, isPrivate, isWechatScope, ownerInterop, suppressRecentRepeats, nowMs,
  }) {
    // 核实只问当事人。群内最后到达的消息可能与本轮触发消息不同，不能据昵称或兜底账号猜身份。
    const uid = exactSpeakerId(speakerId);
    if (!uid || exactSpeakerId(roleBondSpeakerId) !== uid) return '';
    const session = parsePlatformKey(sc);
    if (!session && !(sc === 'desktop:pet' && uid === resolveOwnerQq())) return '';
    if (session?.kind === 'private' && session.id !== uid) return '';

    // 冲突记录只提供候选 ID。即使启用了跨端互通或群联动，也只在原会话核实两条本人事实。
    const scopes = expandQqCompatibleScopes(sc);
    const pending = db.prepareCached(`
      SELECT left_fact_id, right_fact_id FROM memory_conflicts
      WHERE scope IN (${scopes.map(() => '?').join(',')}) AND owner_uid = ? AND status = 'pending'
      ORDER BY created_at DESC, id DESC LIMIT 8
    `).all(...scopes, uid);
    if (!pending.length) return '';
    const ids = new Set(pending.flatMap(c => [c.left_fact_id, c.right_fact_id]));
    const checked = recheckFacts(Array.from(ids, id => ({ id })), sc, isPrivate, uid, isWechatScope, ownerInterop, nowMs);
    const visible = new Map();
    for (const f of checked) {
      if (f.owner_uid !== uid || !scopes.includes(f.scope)) continue;
      if (f.visibility !== 'public' && !(isPrivate && f.visibility === 'dm')) continue;
      if (f.fact_key?.startsWith('habit-candidate.')) continue;
      // 自动入库按 ID 排列左右两侧，后补的旧事实可能排在右边。
      if (classifyMemoryConfidence(f.content, f.quote).level !== 'confirmed') continue;
      if (suppressRecentRepeats && recentInjectionTracker.isRecentlyInjected(trackingScope(sc), f, nowMs)) continue;
      // 普通召回只显示模糊印象时，核实提示也不能还原原文。
      if (['vivid', 'clear'].includes(computeMemoryClarity(f, nowMs).tier)) visible.set(f.id, f);
    }
    for (const pair of pending) {
      const left = visible.get(pair.left_fact_id);
      const right = visible.get(pair.right_fact_id);
      if (!left || !right || left.visibility !== right.visibility) continue;
      const hint = buildConflictConfirmationHint({
        oldContent: left.content, newContent: right.content, newQuote: right.quote,
      });
      if (hint) return hint;
    }
    return '';
  }

  function markHintDelivered(cache, key, nowMs) {
    nowMs = Math.max(nowMs, cache.get(key) ?? -Infinity);
    cache.delete(key);
    if (cache.size >= 2048) cache.delete(cache.keys().next().value);
    cache.set(key, nowMs);
  }
  function buildPromptInjection({
    scope = '',
    query = '',
    speakerId = '',
    roleBondSpeakerId: triggerSpeaker,
    claimTurn = null,
    ownerInterop = null,
    maxChars = 640,
    recordTrace = false,
    precomputedFacts = null,
    recentContext = null,
    suppressRecentRepeats = false,
    delivery = null,
    roleName = '',
    promptProfile = 'standard',
    linkedGroups = null,
    nowMs = Date.now(),
  } = {}) {
    if (isClosed()) return '';
    const roleBondSpeakerId = triggerSpeaker === undefined ? speakerId : triggerSpeaker;
    const affCfg = getAffectionConfig();
    const sc = String(scope || '');
    const gm = /^(?:(?:qq|wechat):)?(group|private):(\d+)$/i.exec(sc);
    const isDesktopPet = /^desktop:pet$/i.test(sc.trim());
    const isWechatScope = !isDesktopPet && /^wechat:/i.test(sc);
    const wcFlag = isWechatScope ? 1 : 0;
    const isPrivate = isDesktopPet || Boolean(gm && gm[1].toLowerCase() === 'private');
    const cleanSpeaker = String(speakerId || '').replace(/\D/g, '');
    const resolvedOwnerUid = cleanSpeaker || (gm && gm[1].toLowerCase() === 'private' ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
    let effRecentContext = Array.isArray(recentContext) && recentContext.length > 0 ? recentContext : null;
    if (!effRecentContext && !Array.isArray(precomputedFacts) && sc && needsContextCorefExpansion(query)) {
      try {
        const compat = expandQqCompatibleScopes(sc);
        const holders = compat.map(() => '?').join(', ');
        const recentEvs = db.prepareCached(`
          SELECT text FROM raw_events
          WHERE scope IN (${holders}) AND is_self = 0 AND created_at >= ?
          ORDER BY id DESC LIMIT 4
        `).all(...compat, (Number(nowMs) || Date.now()) - 30 * 60_000);
        if (recentEvs.length > 0) {
          effRecentContext = recentEvs.reverse().map((r) => r.text);
        }
      } catch {}
    }
    // 同一轮预热和发送之间可能发生归档、改写或关闭注入。
    const rawFacts = Array.isArray(precomputedFacts)
      ? recheckFacts(precomputedFacts, sc, isPrivate, resolvedOwnerUid, isWechatScope, ownerInterop, nowMs)
      : recall({
        scope: sc,
        query,
        limit: 4,
        includeDm: isPrivate,
        includeNoInject: false,
        ownerUid: resolvedOwnerUid,
        ownerInterop,
        recentContext: effRecentContext,
        nowMs,
      });
    const canonTrackScope = trackingScope(sc);
    const facts = suppressRecentRepeats
      ? rawFacts.filter((f) => !recentInjectionTracker.isRecentlyInjected(canonTrackScope, f, nowMs))
      : rawFacts;
    const renderedFacts = [];
    metrics.suppressed += rawFacts.length - facts.length;
    const speakerLink = resolvedOwnerUid ? findIdentityLink(resolvedOwnerUid, isWechatScope) : null;
    const speakerPeerUid = speakerLink ? (isWechatScope ? speakerLink.qq : speakerLink.wechat) : '';
    const ownerNickCache = new Map();
    const resolveFactOwnerLabel = (fOwnerUid, factScope = '') => {
      const u = String(fOwnerUid || '').trim();
      if (!u) return '';
      const factIsWc = /^wechat:/i.test(String(factScope || ''));
      const cacheKey = `${factIsWc ? 'wc' : 'qq'}:${u}`;
      if (ownerNickCache.has(cacheKey)) return ownerNickCache.get(cacheKey);
      const profGid = gm && factIsWc === isWechatScope
        ? (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]))
        : '';
      let row = profGid
        ? db.prepareCached(`SELECT nickname, dm_nickname FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, u)
        : null;
      if (!row || !row.nickname) {
        const cw = buildClusterWhereSql(getIdentityCluster(u, factIsWc).members, 'user_id', 'group_id');
        row = db.prepareCached(`
          SELECT nickname, dm_nickname FROM member_profiles
          WHERE ${cw.sql} AND (nickname <> '' OR dm_nickname <> '')
          ORDER BY updated_at DESC, rowid ASC LIMIT 1
        `).get(...cw.args) || row;
      }
      const linkFallback = findIdentityLink(u, factIsWc)?.label || '';
      const nick = sanitizeDisplayName((isPrivate ? (row?.dm_nickname || row?.nickname) : row?.nickname) || linkFallback || '', 30) || u;
      ownerNickCache.set(cacheKey, nick);
      return nick;
    };
    const lines = [];
    for (const f of facts) {
      const fOwner = String(f.owner_uid || '').trim();
      const dmTag = f.visibility === 'dm' ? '[私聊] ' : '';
      let ownerTag = '';
      if (fOwner) {
        const nick = resolveFactOwnerLabel(fOwner, f.scope);
        const isCurrentSpeaker = fOwner === cleanSpeaker || Boolean(speakerPeerUid && fOwner === speakerPeerUid);
        ownerTag = (!isPrivate && cleanSpeaker && !isCurrentSpeaker)
          ? `[群友 ${nick}] `
          : `[${nick}] `;
      }
      const renderedLine = formatFactByClarity(f, nowMs, { dmTag, ownerTag });
      if (renderedLine) {
        lines.push(renderedLine);
        renderedFacts.push({ line: renderedLine, id: f.id, updated_at: f.updated_at, quoted: !!f.quote });
      }
    }
    if (!isPrivate && sc && Array.isArray(linkedGroups) && linkedGroups.length > 0) {
      appendLinkedGroupInjections({
        sc, query, maxChars, lines, renderedFacts, canonTrackScope, linkedGroups, nowMs,
      }, {
        db, recall, peerInjectionCooldown, expandQqCompatibleScopes,
        resolveFactOwnerLabel, formatFactByClarity, sanitizeDisplayName,
        querySlangFn: getQuerySlangFn(),
        resolveWechatUid,
        getIdentityLinks,
        lookupFriendRemark,
        lookupGroupCard,
      });
    }
    const qTrim = String(query || '').trim();
    if (qTrim) {
      const selfRows = listSelfFacts({ scope: sc || 'global', limit: 24 });
      if (selfRows.length > 0) {
        const askingSelf = isAskingAboutCatSelf(qTrim);
        const qLow = qTrim.toLowerCase();
        const matchedSelf = selfRows.filter((sr) => {
          if (askingSelf) return true;
          const valLow = String(sr.value || '').toLowerCase();
          const subLow = String(sr.subject_key || '').toLowerCase();
          return (valLow.length >= 2 && qLow.includes(valLow)) || (subLow.length >= 2 && subLow !== 'origin:single' && qLow.includes(subLow));
        }).slice(0, askingSelf ? 3 : 2);
        for (const sr of matchedSelf) {
          const sfLine = formatSelfFactLine(sr);
          if (sfLine) lines.push(sfLine);
        }
      }
    }
    if (sc) {
      const openPromises = listPromises({ scope: sc, ownerUid: isPrivate ? resolvedOwnerUid : cleanSpeaker, status: 'open', limit: 8 });
      if (openPromises.length > 0) {
        const qToks = qTrim ? new Set(tokenizeMultilingual(qTrim).filter((t) => t.length >= 2)) : new Set();
        let shownPromises = 0;
        for (const p of openPromises) {
          const dueAt = Number(p.due_at) || 0;
          const isDueSoon = dueAt > 0 && dueAt <= (Number(nowMs) || Date.now()) + 12 * 3600_000;
          const hasLexOverlap = qToks.size > 0 && tokenizeMultilingual(p.content).some((t) => t.length >= 2 && qToks.has(t));
          if (!isDueSoon && !hasLexOverlap) continue;
          const actorLabel = p.actor === 'bot' ? '你答应过'
            : /^(?:我)?(?:答应|承诺|保证|发誓)/.test(p.source_quote || '') ? '对方明确答应过' : '对方提过的待办';
          const dueNote = dueAt > 0
            ? (dueAt <= (Number(nowMs) || Date.now()) ? '·已到点' : '·即将到期')
            : '';
          lines.push(`- [未了约定${dueNote}] ${actorLabel}：${p.content}`);
          shownPromises += 1;
          if (shownPromises >= 2) break;
        }
      }
    }
    if (sc) {
      const upcomingSpecial = listUpcomingSpecialDays({
        scope: sc,
        ownerUid: isPrivate ? resolvedOwnerUid : cleanSpeaker,
        withinDays: 3,
        nowMs,
      });
      for (const sd of upcomingSpecial.slice(0, 2)) {
        lines.push(`- [重要日子] ${sd.description}`);
      }
      const fest = getUpcomingMajorFestival(nowMs, isPrivate ? 1 : 0);
      if (fest && fest.label) {
        lines.push(`- [节令时节] ${fest.label}`);
      }
    }
    if ((gm || isDesktopPet) && (speakerId || isPrivate)) {
      const profGid = isDesktopPet
        ? 'private'
        : (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]));
      const uid = cleanSpeaker || (isPrivate && gm ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
      let prof = (uid && profGid)
        ? db.prepareCached(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, uid)
        : null;
      // 称呼等资料可以按原规则补齐，关系分只取本会话或明确允许合并的同一份快照。
      const quality = affCfg.relationshipMode === 'quality';
      const localScores = prof;
      if (isPrivate && uid && (!prof || (!prof.dm_nickname && !prof.dm_relation && !prof.dm_summary))) {
        const crossProf = db.prepareCached(`
          SELECT * FROM member_profiles WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN dm_summary <> '' OR dm_nickname <> '' OR dm_relation <> '' THEN 0 ELSE 1 END), updated_at DESC, rowid ASC
          LIMIT 1
        `).get(uid, wcFlag, wcFlag);
        if (crossProf) {
          prof = prof
            ? {
                ...prof,
                dm_nickname: prof.dm_nickname || crossProf.dm_nickname || '',
                dm_relation: prof.dm_relation || crossProf.dm_relation || '',
                dm_summary: prof.dm_summary || crossProf.dm_summary || '',
                summary: prof.summary || crossProf.summary || '',
                relation: prof.relation || crossProf.relation || '',
                tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(crossProf.tags_json, 8)])].slice(0, 8)),
                aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(crossProf.aliases_json, 8)])].slice(0, 8)),
              }
            : crossProf;
        }
      }
      const profLink = uid ? findIdentityLink(uid, isWechatScope) : null;
      const peerUid = profLink ? (isWechatScope ? profLink.qq : profLink.wechat) : '';
      if (peerUid) {
        const peerWcFlag = isWechatScope ? 0 : 1;
        const peerProf = db.prepareCached(`
          SELECT * FROM member_profiles
          WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN group_id IN ('private', 'wechat:private') THEN 0 ELSE 1 END), affinity DESC, updated_at DESC, rowid ASC
          LIMIT 1
        `).get(peerUid, peerWcFlag, peerWcFlag);
        if (peerProf) {
          if (!prof) {
            prof = {
              ...peerProf,
              nickname: peerProf.nickname || profLink.label || uid,
              dm_nickname: isPrivate ? (peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (peerProf.dm_summary || '') : '',
            };
          } else {
            const useLocked = prof.affinity_locked ? prof : (peerProf.affinity_locked ? peerProf : null);
            prof = {
              ...prof,
              nickname: prof.nickname || peerProf.nickname || profLink.label || uid,
              summary: prof.summary || peerProf.summary || '',
              relation: prof.relation || peerProf.relation || '',
              dm_nickname: isPrivate ? (prof.dm_nickname || peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (prof.dm_relation || peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (prof.dm_summary || peerProf.dm_summary || '') : '',
              ...(!quality && {
                affinity: useLocked ? useLocked.affinity : Math.max(Number(prof.affinity) || 0, Number(peerProf.affinity) || 0),
                trust: Math.max(Number(prof.trust) || 0, Number(peerProf.trust) || 0),
                intimacy: Math.max(Number(prof.intimacy) || 0, Number(peerProf.intimacy) || 0),
                affinity_locked: Boolean(prof.affinity_locked || peerProf.affinity_locked),
                streak_days: Math.max(Number(prof.streak_days) || 0, Number(peerProf.streak_days) || 0),
                milestones_json: (!prof.milestones_json || prof.milestones_json === '[]') ? (peerProf.milestones_json || '[]') : prof.milestones_json,
                emotion_imprint_json: (!prof.emotion_imprint_json || prof.emotion_imprint_json === '{}') ? (peerProf.emotion_imprint_json || '{}') : prof.emotion_imprint_json,
              }),
              tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(peerProf.tags_json, 8)])].slice(0, 8)),
              aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(peerProf.aliases_json, 8)])].slice(0, 8)),
              jokes_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.jokes_json, 8), ...safeParseJsonArray(peerProf.jokes_json, 8)])].slice(0, 8)),
            };
          }
        }
      }
      const scores = quality && affCfg.enabled && uid && isMergedUser(uid, isWechatScope)
        ? resolveQualityRow(uid, profGid) || localScores
        : localScores;
      if (!prof && quality && scores) prof = { nickname: uid };
      if (prof) {
        // Re-read the profile before reuse, including external edits and DM overrides.
        const effectiveScores = quality ? scores || {} : prof;
        const context = quality ? resolveRelationshipToneContext(effectiveScores, nowMs) : null;
        // 到期或有效道歉后刷新分寸。缓存不需要保存事件指纹和计分流水。
        const hintKey = JSON.stringify([sc, uid, isPrivate, affCfg.enabled, affCfg.injectPromptStyle, quality ? [
          prof.nickname, prof.aliases_json, prof.tags_json, prof.jokes_json, prof.relation, prof.summary,
          ...(isPrivate ? [prof.dm_nickname, prof.dm_relation, prof.dm_summary] : []),
          context, effectiveScores.affinity, effectiveScores.trust, effectiveScores.intimacy, effectiveScores.affinity_locked,
        ] : prof]);
        let hint = profileHints.get(hintKey);
        if (hint === undefined) {
          hint = renderProfileHint(prof, isPrivate, uid, effectiveScores, context);
          if (hintKey.length < 16384) {
            profileHints.set(hintKey, hint);
            if (profileHints.size > 64) profileHints.delete(profileHints.keys().next().value);
          }
        }
        if (hint) lines.push(hint);
        const metBaseTs = (isPrivate && uid && uid === resolveOwnerQq())
          ? (resolveFirstOwnerAt(uid) || Number(prof.first_met_at) || 0)
          : (Number(prof.first_met_at) || 0);
        if (metBaseTs > 0) {
          // 群画像也缓存 dm_nickname，纪念日提醒只在私聊使用私称。
          const whoLabel = sanitizeDisplayName((isPrivate && prof.dm_nickname) || prof.nickname, 20) || (isPrivate ? '对方' : uid);
          const metLine = computeMetMilestoneLine(metBaseTs, nowMs, whoLabel);
          if (metLine) lines.push(`- [相识纪念] ${metLine}`);
        }
      }
    }
    const onlyRelBond = promptProfile === 'on_demand' || promptProfile === 'thin_shell';
    let diaryReminderLine = '';
    // 使用本轮明确的原始 ID，不能把人名里的数字当成群成员，也不能给空值补上其他发言人。
    for (const bl of buildRoleBondPromptLines({ roleName, scope: sc, userId: roleBondSpeakerId, ownerInterop, query, onlyRelevant: onlyRelBond, thinShell: promptProfile === 'thin_shell' })) {
      if (bl.startsWith('- [手账小提醒]')) diaryReminderLine = bl;
      else lines.push(bl);
    }
    const cooldown = 12 * 3600_000;
    const conflictKey = JSON.stringify([canonTrackScope, exactSpeakerId(speakerId)]);
    const canVerify = sc && (nowMs - (conflictHintCooldowns.get(conflictKey) ?? -Infinity)) >= cooldown;
    const canFollowUp = nowMs - (proactiveRecallCooldowns.get(canonTrackScope) ?? -Infinity) >= cooldown;
    // query 含昵称和前文。两类追问都只能使用当前快照中核实过的本人原话。
    const session = claimTurn && parsePlatformKey(sc);
    const uid = exactSpeakerId(claimTurn?.userId);
    const personalTurn = uid && session && (!session.platform || session.platform === 'qq')
      && uid === exactSpeakerId(speakerId) && uid === exactSpeakerId(roleBondSpeakerId)
      && (session.kind === 'private' ? session.id === uid : triggerSpeaker !== undefined)
      ? { userId: uid, text: claimTurn.text } : null;
    let pendingHint = '', conflictHint = '', planHint = '', peerOwner = '';
    let needsVerification = false;
    if (personalTurn && (canVerify || canFollowUp)) {
      try {
        needsVerification = hasRelevantPendingClaim({
          db, scopes: expandQqCompatibleScopes(sc), uid, isPrivate, text: personalTurn.text, nowMs,
        });
        if (canVerify && needsVerification) {
          pendingHint = '- [待核实提示] 只接着对方刚聊的主题，若近况尚未说清，可自然问本人一句。不要暗示已有结论或转述猜测。';
          lines.unshift(pendingHint);
        }
      } catch { needsVerification = true; }
    }
    if (canVerify && !pendingHint) {
      try {
        conflictHint = visibleConflictHint({
          sc, speakerId, roleBondSpeakerId, isPrivate, isWechatScope, ownerInterop, suppressRecentRepeats, nowMs,
        });
        if (conflictHint) {
          conflictHint = '- ' + conflictHint;
          lines.push(conflictHint);
        }
      } catch {}
    }
    const header = isPrivate ? '【L1/L2 私聊与跨场景记忆召回】' : '【L1/L2 分层长期记忆召回】';
    let rawBody = lines.length ? `${header}\n${lines.join('\n')}` : header;
    const cap = Math.max(150, Math.min(1200, Number(maxChars) || 640));
    if (personalTurn && canFollowUp && !needsVerification && !conflictHint && rawBody.length < cap) {
      try {
        const visible = new Set(renderedFacts.map(f => f.id));
        const input = {
          db, currentScope: sc, isPrivateSession: isPrivate, currentTurn: personalTurn, nowMs,
          expandQqCompatibleScopes, localFacts: facts.filter(f => visible.has(f.id)), precomputedFacts,
          onPeerPlan(uid) { peerOwner = exactSpeakerId(uid); },
        };
        // 先核对原群的公开计划。未点名也可匹配，但归属有歧义时不能改问发言人自己的同名计划。
        const peerHint = isPrivate ? null : resolvePeerPlanHint(input);
        const hint = peerHint ?? resolveOwnPlanHint(input);
        if (hint && rawBody.length + 3 + hint.length <= cap) {
          planHint = '- ' + hint;
          lines.push(planHint);
          rawBody += '\n' + planHint;
        }
      } catch { /* 查不到来源或后续状态时跳过回访，普通记忆仍可用。 */ }
    }
    if (!lines.length && !diaryReminderLine) return '';
    const trimmedBody = lines.length ? (rawBody.length <= cap ? rawBody : `${rawBody.slice(0, cap - 1)}…`) : header;
    const finalText = diaryReminderLine ? `${trimmedBody}\n${diaryReminderLine}` : trimmedBody;
    let confirmed = false;
    const confirm = (prompt) => {
      if (isClosed() || confirmed || !prompt?.includes(finalText)) return;
      confirmed = true;
      const verification = pendingHint || conflictHint;
      if (verification && finalText.includes(verification)) markHintDelivered(conflictHintCooldowns, conflictKey, nowMs);
      if (planHint && finalText.includes(planHint)) markHintDelivered(proactiveRecallCooldowns, canonTrackScope, nowMs);
      const shown = renderedFacts.filter((row) => finalText.includes(row.line));
      metrics.delivered += shown.length;
      metrics.quoted += shown.filter((row) => row.quoted).length;
      if (suppressRecentRepeats) recentInjectionTracker.markInjected(canonTrackScope, shown, nowMs);
      if (recordTrace) enqueueTrace([sc.slice(0, 64), String(speakerId || '').slice(0, 48),
        String(query || '').slice(0, 120), lines.filter((line) => finalText.includes(line)).length,
        finalText.slice(0, 240), nowMs]);
    };
    if (delivery) {
      // 仅给同一轮的发送逻辑使用。预热或裁剪掉提示时不限制点名，查询本身不消耗回访冷却。
      confirm.peerForPrompt = prompt => peerOwner && planHint && !isClosed()
        && finalText.includes(planHint) && typeof prompt === 'string' && prompt.includes(finalText)
        ? peerOwner : '';
      delivery.confirmMemory = confirm;
    } else confirm(finalText);
    return finalText;
  }

  return {
    renderProfileHint,
    recheckFacts,
    buildPromptInjection,
    enqueueTrace,
    flushTraces,
    listRecentRecalls,
  };
}
