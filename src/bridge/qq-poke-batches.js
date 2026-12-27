import { findPokeContext } from './qq-poke-context.js';

const WINDOW_MS = 4_000;
const COOLDOWN_MS = 30_000;
// 只在合并窗口内持有群和消息。冷却跟随会话对象回收，不写社交快照。
const pending = new Map();
const sessions = new WeakMap();
const accepted = new WeakSet();
const calledTexts = new WeakMap();
const qq = value => (typeof value === 'string' || Number.isSafeInteger(value))
  && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));

function validPoke(key, st, poke) {
  const group = typeof key === 'string' && /^qq:group:([1-9]\d{0,15})$/.exec(key)?.[1];
  return qq(group) && st && typeof st === 'object' && !Array.isArray(st) && (!st.key || st.key === key)
    && poke?.kind === 'poke' && !poke.isSelf && !poke.recalled && !poke.isBot && !poke.suspectedBot
    && Number.isSafeInteger(poke.seq) && poke.seq > 0 && qq(poke.userId)
    && poke.poke?.targetIsSelf === true && qq(poke.poke.targetId)
    && String(poke.poke.targetId) !== String(poke.userId) && qq(poke.poke.groupId) && String(poke.poke.groupId) === group;
}

function deliver({ key, st, flush }, pokes, contexts, suppressed) {
  const multi = new Set(pokes.map(m => String(m.userId))).size > 1;
  // 调度失败不重放拍一拍，也不让异步拒绝逃出计时器。
  try { Promise.resolve(flush({ key, st, pokes, contexts, multi, suppressed })).catch(() => {}); } catch {}
}

function detach(batch) {
  if (pending.get(batch.key) === batch) pending.delete(batch.key);
  clearTimeout(batch.timer);
}

// 同号群的新会话可能已另开一批。清理旧会话时不能碰它的批次。
export function cancelQqPokes(key, st) {
  if (!st || sessions.get(st)?.key !== key) return false;
  const batch = pending.get(key);
  if (batch?.st === st) detach(batch);
  return sessions.delete(st);
}

function finish(batch) {
  const { key, st, session } = batch;
  if (pending.get(key) !== batch) return;
  detach(batch);
  if (sessions.get(st) !== session || (st.key && st.key !== key)) return;
  const pokes = [], contexts = [];
  let hadText = false;
  for (const [seq, entry] of batch.entries) {
    const { poke, senderId, receivedAt, sources } = entry;
    if (sources) hadText = true;
    if (!validPoke(key, st, poke) || poke.seq !== seq || String(poke.userId) !== senderId
      || String(poke.poke.targetId) !== session.targetId) continue;
    pokes.push(poke);
    if (!sources || calledTexts.get(sources.at(-1)) === senderId) continue;
    // 8 秒指正文到拍一拍的时间。合并期间可能有撤回、替换或已答复，不能换一段正文。
    const context = findPokeContext({ key, st, poke, senderId, now: receivedAt });
    if (!context || context.seqs.length !== sources.length
      || !sources.every((m, i) => m?.seq === context.seqs[i] && st.recentMessages.includes(m))) continue;
    // 同人同一段只叫醒一次，按原末条对象防重，不看普通聊天的已读游标。
    calledTexts.set(sources.at(-1), senderId);
    contexts.push(context);
  }
  if (!pokes.length) return;
  session.cooldownUntil = batch.start + COOLDOWN_MS;
  deliver(batch, pokes, contexts, hadText && !contexts.length);
}

export function enqueueQqPoke({ key, st, poke, receivedAt = Date.now(), flush } = {}) {
  const now = Date.now();
  if (!validPoke(key, st, poke) || typeof flush !== 'function' || accepted.has(poke)
    || !Number.isSafeInteger(receivedAt) || receivedAt < 0 || receivedAt > now) return false;
  const senderId = String(poke.userId), targetId = String(poke.poke.targetId);
  let session = sessions.get(st);
  let batch = pending.get(key);
  if (batch && (batch.st !== st || batch.session.targetId !== targetId)) {
    if (receivedAt < batch.start) return false;
    detach(batch);
    batch = null;
  }
  if (!session || session.key !== key || session.targetId !== targetId) {
    session = { key, targetId, cooldownUntil: 0 };
    sessions.set(st, session);
  }
  if (batch?.entries.has(poke.seq)) return false;
  accepted.add(poke);
  // 事件循环繁忙时旧定时器可能还没执行。新一窗的事件不能混入上一窗。
  if (batch && receivedAt >= batch.start + WINDOW_MS) {
    finish(batch);
    batch = null;
  }
  const context = findPokeContext({ key, st, poke, senderId, now: receivedAt });
  // 只保留原对象引用，批次结束时重新取正文，不存副本。
  const sources = context?.seqs.map(seq => st.recentMessages.findLast(m => m?.seq === seq));
  if (!batch && (sources ? calledTexts.get(sources.at(-1)) === senderId : receivedAt < session.cooldownUntil)) {
    deliver({ key, st, flush }, [poke], [], true);
    return true;
  }
  if (!batch) {
    batch = { key, st, flush, session, start: receivedAt, entries: new Map() };
    pending.set(key, batch);
  }
  batch.entries.set(poke.seq, { poke, senderId, receivedAt, sources });
  // 查昵称可能改变到达顺序。窗口只能向前校正，后续拍不会延长。
  if (!batch.timer || receivedAt < batch.start) {
    clearTimeout(batch.timer);
    batch.start = receivedAt;
    batch.timer = setTimeout(() => finish(batch), Math.max(0, batch.start + WINDOW_MS - now));
    batch.timer.unref?.();
  }
  return true;
}
