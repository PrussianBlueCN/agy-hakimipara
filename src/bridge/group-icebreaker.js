import { isInNightQuietHours } from '../group-enhancements.js';
import { classifyGroupInterests, pickGroupInspiration } from '../memory/group-inspiration.js';
import { SENSITIVE_RE, normalizeSensitiveText } from '../sensitive.js';

const MINUTE = 60_000;
const day = t => Math.floor((t + 8 * 3600_000) / 86400_000);
const qqId = key => typeof key === 'string' && /^(?:qq:)?group:([1-9]\d{0,23})$/.exec(key)?.[1];
const difficult = /吵架|争吵|吵起来|骂人|闭嘴|别说了|别聊了|不要再说|打住|别烦|烦死|别理我|散了|吵死|不想聊|先别|安静点|睡觉|晚安|睡了|下线了|保密|秘密|住院|病危|生病|医院|手术|去世|过世|葬礼|抑郁|自杀|分手|失恋|离婚|裁员|失业|难受|难过|伤心|报警|诈骗|借钱|欠钱|密码|验证码|隐私/;

export function usesGroupIcebreaker(cfg, key) {
  const id = qqId(key);
  return !!id && Array.isArray(cfg.heartIcebreakerGroupIds)
    && cfg.heartIcebreakerGroupIds.some(k => String(k) === id || k === 'qq:group:' + id);
}

function openAt(t, cfg) {
  const hour = new Date(t + 8 * 3600_000).getUTCHours();
  return hour >= 10 && hour < 22 && !isInNightQuietHours(t, cfg.socialV2?.smartChime);
}

function unsuitable(st, at) {
  // Only a local veto. No actual chat lines go into the auxiliary model.
  return (st.recentMessages || []).slice(-24).some(m => {
    if (!m || m.recalled || !(m.time >= at - 30 * MINUTE)) return false;
    if (m.isSelf) return m.time >= at;
    const line = normalizeSensitiveText(String(m.fullText || m.plain || m.text || '')).replace(/\s+/g, '');
    return difficult.test(line) || SENSITIVE_RE.test(line);
  });
}

function eligibleText(msg) {
  return msg?.directGrowthText === true && !msg.isSelf && !msg.kind && !msg.recalled
    && !msg.quotedMessageId && !msg.quoteTargetIsSelf && !msg.hasForward && !msg.hasMedia
    && !msg.fullText && /^[1-9]\d{0,23}$/.test(String(msg.userId))
    && typeof msg.plain === 'string' && msg.plain.trim()
    && !/^\s*[.!。/＃#>@\\]|https?:|www\.|\[CQ:|^转发|^引用|(?:系统|撤回)消息/i.test(msg.plain);
}

// The judge can veto, but never supply arbitrary text, issue commands, launch
// tools or see session / group identifiers. No chat history or shared memory.
async function shouldSpeak(deps, card, profile) {
  if (deps.cfg.semanticAux?.enabled !== true) return true;
  const aux = deps.semanticAux;
  if (!aux?.chatJson) return false;
  const verdict = await aux.chatJson({
    taskKind: 'silence_judge',
    timeoutMs: 6000,
    configOverride: { openaiFallbacks: [] },
    systemPrompt: '判断一条老朋友群的冷场开场白。自然独立、不催人、容易接话才选 send。生硬、打扰、像广告、盘问或拿不准选 skip。只输出 JSON {"choice":"send"} 或 {"choice":"skip"}。',
    userPrompt: JSON.stringify({ tone: profile.tone === '轻快' ? '轻快' : '平常', topic: card.topic, idea: card.idea }),
  });
  return verdict?.choice === 'send' && deps.cfg.semanticAux?.enabled === true;
}

export function createGroupIcebreaker(deps) {
  const { cfg, socialV2, sqliteMemory, getCurrentMode, getSocialV2State, proactiveTargetEnabled,
    isGroupMutedNow, isConversationBusyV2, ownerContext, log, botLoopGuard, sendToQQ,
    recordSentMessagesV2, captureSendGuard } = deps;
  const tickets = new WeakMap();
  const growth = sqliteMemory?.growth;
  const ice = growth?.ice;
  const selected = key => usesGroupIcebreaker(cfg, key);

  function cancel(st) {
    const ticket = st && tickets.get(st);
    if (!ticket) return;
    tickets.delete(st);
    if (st.proactiveTimer === ticket.handle) {
      clearTimeout(ticket.handle);
      st.proactiveTimer = null;
    }
  }

  function allowed(key, st) {
    return ice && selected(key) && cfg.socialV2?.proactive?.enabled === true
      && cfg.socialV2?.enabled !== false && cfg.socialV2?.memoryV2?.enabled !== false
      && getCurrentMode() === 'reserved2' && !socialV2.paused && !st.notInGroup
      && !ownerContext?.isTargetKey?.(key) && proactiveTargetEnabled(key)
      && !isGroupMutedNow(key) && !st.postMuteWaitExplicitAt;
  }

  function stillCurrent(key, st, ticket, now) {
    if (tickets.get(st) !== ticket || !allowed(key, st) || getSocialV2State(key) !== st) return false;
    const { at, seq, anchor } = ticket;
    return now >= at + 30 * MINUTE && now < at + 36 * MINUTE && openAt(now, cfg)
      && st.lastIncomingAt === at && st.lastUnreadSeq === seq && !anchor.recalled
      && !(st.lastAiReplyAt >= at) && !isConversationBusyV2(key, st)
      && st.recentMessages?.includes(anchor) && !unsuitable(st, at);
  }

  function currentCard(key, now) {
    const profile = growth.snapshot(key, now);
    if (!profile?.group || !profile.enabled || profile.quiet) return {};
    const { history, recentCategories } = ice.snapshot(key, now);
    const card = pickGroupInspiration({
      scope: key, nowMs: now, profile, history,
      recentCategories: recentCategories.filter(k => k === '游戏' || k === '动画'),
    });
    return { card, profile };
  }

  async function consider(key, st, ticket) {
    const nowMs = Date.now();
    const lastIncomingAt = ticket.at;
    if (!stillCurrent(key, st, ticket, nowMs)) return;
    ticket.guard();
    const { card, profile } = currentCard(key, nowMs);
    if (!card || !ice.claim(key, { nowMs, lastIncomingAt, topic: card.topic })) return;
    if (!await shouldSpeak(deps, card, profile)) return;
    // Run again inside the QQ send queue, after any intervening asynchronous work.
    const checkCurrentTarget = () => {
      const now = Date.now();
      if (!stillCurrent(key, st, ticket, now)) return false;
      ticket.guard();
      return ice.canSend(key, { nowMs: now, lastIncomingAt }) && currentCard(key, now).card?.id === card.id;
    };
    if (!checkCurrentTarget()) return;
    let receipt;
    const ok = await sendToQQ(key, card.idea, {
      ai: true, groupIcebreaker: true, checkCurrentTarget, forwardMode: 'never',
      onSentMessageId(id) { receipt = id; },
    });
    if (ok !== true) return;
    const sentAt = Date.now();
    const { id, source, topic } = card;
    if (!ice.markSent(key, { nowMs: sentAt, lastIncomingAt, id, source, topic })) {
      log?.('[破冰] 送达后限频记录已改变，请检查本群配置。');
    }
    if (getSocialV2State(key) !== st) return;
    st.lastAiReplyAt = sentAt;
    const sent = [card.idea];
    if (receipt != null) sent.messageIds = [receipt];
    recordSentMessagesV2(key, sent, { groupIcebreaker: true, skipTrpgLog: true });
  }

  function incoming(key, st, msg) {
    try {
      cancel(st);
      if (!allowed(key, st)) return;
      // A mode change must not leave the old polling timer alive.
      if (st.proactiveTimer) {
        clearTimeout(st.proactiveTimer);
        st.proactiveTimer = null;
      }
      const at = st.lastIncomingAt;
      const profile = growth.snapshot(key, at);
      if (!profile?.group || !profile.enabled || !msg?.receivedAt || !msg.messageId || msg.recalled
        || msg.receivedAt > at + MINUTE || at - msg.receivedAt > 2 * MINUTE
        || botLoopGuard?.isSuspectedBot?.({ userId: msg.userId, senderName: msg.sender })) return;
      if (msg.iceHumanReply && msg.quotedMessageId) {
        const ref = st.recentMessages.findLast(m => m.isSelf && m.groupIcebreaker);
        if (ref?.messageId && String(ref.messageId) === String(msg.quotedMessageId)) {
          ice.noteHuman(key, { nowMs: at, engaged: true });
        }
        return;
      }
      if (!eligibleText(msg)) return;
      const categories = classifyGroupInterests(msg.plain).filter(k => !profile.blocked?.includes(k));
      if (!ice.noteHuman(key, { nowMs: at, categories })) return;
      const delay = 30 * MINUTE + Math.floor(Math.random() * 5 * MINUTE);
      if (profile.quiet || !openAt(at, cfg) || !openAt(at + delay, cfg) || unsuitable(st, at)) return;
      const { lastSentAt, lastAttemptFor } = ice.snapshot(key, at);
      if ((lastSentAt && day(lastSentAt) === day(at)) || lastAttemptFor >= at) return;
      const ticket = { at, seq: st.lastUnreadSeq, anchor: msg, guard: captureSendGuard(key, { ai: true }) };
      ticket.handle = setTimeout(() => {
        if (tickets.get(st) !== ticket || st.proactiveTimer !== ticket.handle) return;
        st.proactiveTimer = null;
        return consider(key, st, ticket).catch(() => {
          log?.('[破冰] 本轮已跳过，不重试。');
        }).finally(() => {
          if (tickets.get(st) === ticket) tickets.delete(st);
        });
      }, delay);
      tickets.set(st, ticket);
      st.proactiveTimer = ticket.handle;
      ticket.handle.unref?.();
    } catch {
      cancel(st);
      log?.('[破冰] 当前素材或调度不可用，继续普通群聊。');
    }
  }
  return { selected, incoming, cancel };
}
