import { choosePokeReaction } from './qq-poke-reaction.js';
import { capturePokeTrigger, executeControlledPokeBackV2, recordCatchReplyParticipant } from './wake-scheduler-helpers.js';

// 只有带明确正文的批次才需要经过正常点名调度（可能合并、限频、排队）。
const pendingCallouts = new WeakMap();
const generations = new WeakMap();

export function cancelQqPokeDispatch(st) {
  pendingCallouts.delete(st);
  generations.delete(st);
}

function liveMessage(st, m) {
  return m && !m.recalled && !m.cancelled && st.recentMessages?.includes(m);
}

function validSession(deps, batch) {
  const { key, st, pokes } = batch;
  const current = deps.socialV2?.conversations;
  const self = String(deps.getSelfUserId?.() ?? '');
  return generations.get(st) === batch.generation && (!current?.has || current.get(key) === st)
    && deps.getSocialV2State(key) === st && deps.cfg.socialV2?.enabled !== false
    && !deps.socialV2?.paused && deps.getCurrentMode() === 'reserved2'
    && deps.isSessionAllowedInCurrentMode(key) && !deps.isGroupMutedNow(key)
    && deps.resolveSessionWakeOverrideV2?.(key)?.preset !== 'at_only'
    && st.wakeConfig?.triggers?.poke !== false && !st.postMuteWaitExplicitAt
    && (!self || pokes.every(p => String(p.poke.targetId) === self));
}

// 不通过 mark_read(throughSeq) 吞掉夹在几次拍之间的正常聊天。
export function consumeQqPokes(deps, batch) {
  const { key, st, pokes } = batch;
  if (!Array.isArray(st.unread)) return;
  const matches = new Set(pokes);
  const remaining = st.unread.filter(m => !matches.has(m));
  if (remaining.length === st.unread.length) return;
  st.unread = remaining;
  for (const m of pokes) st.modelSeenSeqs?.delete?.(m.seq);
  if (!remaining.length) st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, st.lastUnreadSeq || 0);
  if (deps.socialV2?.conversations?.get?.(key) === st || !deps.socialV2?.conversations) {
    deps.saveSocialV2State?.({ key });
  }
}

function retainedContexts(batch) {
  const { st, pokes, sources, contexts } = batch;
  return contexts.filter(context => context.seqs.every((seq, i) => {
    const row = sources.get(seq);
    return liveMessage(st, row) && row.seq === seq && String(row.userId) === context.senderId
      && String(row.videoRequestText ?? row.fullText ?? row.plain ?? '').trim() === context.texts[i];
  }) && pokes.some(p => String(p.userId) === context.senderId && liveMessage(st, p)));
}

export function validQqPokeBatch(deps, batch) {
  const { st, pokes, contexts } = batch;
  if (!validSession(deps, batch)) return false;
  if (!pokes.some(m => st.unread?.includes(m) && liveMessage(st, m))) return false;
  if (contexts.length) return retainedContexts(batch).length === contexts.length;
  return !st.recentMessages.slice(st.recentMessages.indexOf(pokes.at(-1)) + 1).some(m => m?.isSelf);
}

export function findQqPokeCallout(st, reason, triggerSeq) {
  const batch = pendingCallouts.get(st);
  if (!batch || reason !== 'atMention') return null;
  const valid = retainedContexts(batch);
  // 繁忙期间甲撤回自己的问题，仍给乙答复。全部失效留给校验拒绝，不能当成纯拍。
  if (valid.length) batch.contexts = valid;
  const hit = batch.pokes.some(m => m.seq === triggerSeq);
  if (hit) return batch;
  // 被真正的 @ 合并时保留正常唤醒；只有本轮仍包含拍一拍和有效正文才补上下文。
  if (batch.pokes.some(m => st.unread?.includes(m)) && valid.length) return batch;
  pendingCallouts.delete(st);
  return null;
}

export function forgetQqPokeCallout(batch) {
  if (batch && pendingCallouts.get(batch.st) === batch) pendingCallouts.delete(batch.st);
}

export function dispatchQqPokes(deps, batch, { busy, schedule, send }) {
  const { key, st, pokes, suppressed } = batch;
  if (!generations.has(st)) generations.set(st, {});
  batch.generation = generations.get(st);
  const finish = () => consumeQqPokes(deps, batch);
  if (suppressed || !validSession(deps, batch)) return finish();
  const unread = pokes.filter(p => st.unread?.includes(p) && liveMessage(st, p));
  if (!unread.length) return;
  if (!batch.contexts.length) {
    if (busy(key, st) || !validQqPokeBatch(deps, batch)) return finish();
    return send(key, 'poke', Date.now(), null, null, unread.at(-1).seq, batch);
  }
  const active = busy(key, st, true);
  // 正文已投递且仍在回答时，不为同一段话再排一次。上一轮静默结束则允许再叫它。
  batch.contexts = batch.contexts.filter(c => !active || !c.seqs.every(seq => st.modelSeenSeqs?.has?.(seq)
    || st._promptDietCursor?.lastDeliveredSeq >= seq));
  if (!batch.contexts.length) return finish();
  const previous = pendingCallouts.get(st);
  if (previous && previous.pokes.some(m => st.unread?.includes(m))) {
    const fresh = new Set(batch.contexts.flatMap(c => c.seqs));
    batch.contexts.unshift(...retainedContexts(previous).filter(c => !c.seqs.some(seq => fresh.has(seq))));
    batch.pokes = [...previous.pokes.filter(m => st.unread.includes(m)), ...pokes];
    batch.multi = new Set(batch.pokes.map(m => m.userId)).size > 1;
  }
  batch.sources = new Map(batch.contexts.flatMap(c => c.seqs.map(seq =>
    [seq, st.recentMessages.find(m => !m.isSelf && m.seq === seq)])));
  if (!validQqPokeBatch(deps, batch)) return finish();
  pendingCallouts.set(st, batch);
  const msg = unread.findLast(m => batch.contexts.some(c => c.senderId === String(m.userId))) ?? unread.at(-1);
  schedule(key, 'atMention', { seq: msg.seq, queuedAt: msg.time }, { msg });
}

// 调用顺序为扩展钩子、实例权限、一次本地抽选。回拍失败或被限频不改发文字。
export async function resolveQqPokeAction(deps, batch, busy, hook = null) {
  if (batch.contexts.length) {
    const valid = retainedContexts(batch);
    if (valid.length) batch.contexts = valid;
  }
  const { key, st, pokes, contexts, multi } = batch;
  const finish = () => {
    forgetQqPokeCallout(batch);
    consumeQqPokes(deps, batch);
    return null;
  };
  if (!validQqPokeBatch(deps, batch)) return finish();
  if (contexts.length) {
    if (hook?.skip) return finish();
    return { kind: 'addressed', multi, contexts };
  }
  if (busy(key, st)) return finish();
  const action = hook?.skip ? (hook.pokeBack === true ? 'back' : 'silent')
    : choosePokeReaction({ ctx: deps, key, st, senderIds: pokes.map(p => p.userId), rng: deps.qqPokeRng });
  if (action === 'reply') return { kind: 'reply', multi, contexts: [] };
  if (action === 'back' && !multi) {
    const poke = pokes.findLast(p => st.unread.includes(p));
    const trigger = poke && capturePokeTrigger(st, poke.seq);
    if (trigger && trigger.matches(poke)) {
      await executeControlledPokeBackV2({
        key, st, trigger, cfg: deps.cfg, getBotForKey: deps.getBotForKey,
        v2ToolEnabled: deps.v2ToolEnabled, botPermissions: deps.botPermissions,
        saveSocialV2State: deps.saveSocialV2State, captureSendGuard: deps.captureSendGuard,
        canPokeBack: () => !busy(key, st) && validQqPokeBatch(deps, batch) && st.unread.includes(poke),
        log: deps.log,
      });
    }
  }
  return finish();
}

export function acceptQqPokeTurn(batch, turn) {
  forgetQqPokeCallout(batch);
  for (const c of turn.contexts) recordCatchReplyParticipant(batch.st, c.senderId);
  batch.st.bootstrapSent = true;
}
