import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { codexSettingNote } from './flow-options.js';
import { isStudioResendRequest, sniffWakePromptIntents } from './v2-hybrid-speedup.js';

const retention = 30 * 86400_000;
const clean = id => String(id ?? '').trim();
const sender = m => clean(m.userId ?? m.senderId);
const messages = list => Array.isArray(list) ? list.filter(Boolean) : [];
const inbound = m => !m.isSelf && !m.recalled;
const invalid = () => Object.assign(new Error('无法确认本轮画图指令，请提供原消息 ID。补发图片应使用原图补发，不能重新生成。'),
  { code: 'invalid_image_request_message', retryable: false });
const unavailable = () => Object.assign(new Error('无法确认原消息是否已经提交，已停止。请检查聊天记录，不要重复调用。'),
  { code: 'image_ledger_unavailable', retryable: false });

// Only a server-observed instruction can identify a request. Neither the
// generated prompt, model, wake token, reference nor reply recipient is a key.
export function studioOrigin(target, st, body, now = Date.now()) {
  if (target.platform !== 'qq') return null;
  const pending = messages(st?.unread), recent = messages(st?.recentMessages);
  const task = st?._activeImageTask;
  const active = task?.expiresAt > now ? task : null;
  const ids = Array.isArray(active?.requestMessageIds) ? active.requestMessageIds.map(clean).filter(Boolean) : [];
  const unread = pending.filter(inbound);
  const requested = clean(body.requestMessageId);
  const reply = clean(body.replyToMessageId);
  const ref = Array.isArray(body.referenceMessageIds) && body.referenceMessageIds.some(r => clean(r) === reply);
  let id = requested || (!ref && reply) || '';
  if (!id && !ids.length && unread.length > 1) {
    ids.push(...sniffWakePromptIntents({ unreadMessages: unread }).imageRequestIds.map(clean));
  }
  if (ids.length) {
    if (!id && ids.length === 1) id = ids[0];
    if (!ids.includes(id)) throw invalid();
  } else if (!id) {
    const pool = unread.length ? unread : recent.filter(inbound).slice(-1);
    if (pool.length !== 1) throw invalid();
    id = clean(pool[0].messageId);
  }
  if (!id || id === '0') throw invalid();
  const match = m => clean(m.messageId) === id;
  const hits = [...pending, ...recent].filter(match);
  const msg = hits[0];
  if (!msg || hits.some(m => !inbound(m) || sender(m) !== sender(msg) ||
      (m.seq != null && msg.seq != null && clean(m.seq) !== clean(msg.seq))) ||
      (!ids.length && unread.length && !unread.some(match)) ||
      codexSettingNote(msg) ||
      isStudioResendRequest(msg.imageRequestPlain ?? msg.plain ?? msg.text)) throw invalid();
  const user = target.kind === 'private' ? clean(target.id) : sender(msg);
  if (!user || (sender(msg) && sender(msg) !== user) ||
      (active?.requesterUserIds?.length && !active.requesterUserIds.some(uid => clean(uid) === user))) throw invalid();
  const at = Number(msg.receivedAt || msg.time);
  if (at > 1e9 && now - (at < 1e11 ? at * 1000 : at) >= retention) throw invalid();
  const hash = createHash('sha256').update(JSON.stringify(['qq', target.kind, clean(target.id), user, id])).digest('hex');
  const stale = !ids.length && !unread.length && !match(recent.findLast(inbound));
  return { hash, user, id, stale };
}

const replies = {
  processing: '这条指令已经在处理，请等待原任务，不要重画或重复发送。',
  delivered: '原图已发送，无需重画、补发或另发配文。',
  outcome_unknown: '原任务结果未确认，请检查会话，不要重复生成或发送。',
  not_sent: '原图已生成但未发出。仅当原图副本仍在且未过期时，原请求者才能明确要求补发。不要重画。',
  stopped: '原任务已停止，不要重复调用或换引擎。',
};

export function duplicateStudioReply(status, sendJson) {
  const ok = status === 'delivered';
  const note = replies[status] || replies.outcome_unknown;
  sendJson({ ok, code: 'duplicate_image_request', duplicate: true, status, requestStatus: status,
    retryable: false, captionSuppressed: true, ...(ok ? { message: note } : { error: note }) },
    ok ? 200 : 409, { safeError: true });
}

// Production uses the bridge's shared WAL database. An interrupted claim is
// deliberately not a runnable job. Restarting must never resubmit or resend.
export function createStudioRequestLedger(ctx, clock = Date.now) {
  let statements;
  const active = new Set();
  function store() {
    if (statements) return statements;
    const db = ctx.runtimeDb || ctx.enableFullBridgeRoutes
      ? ctx.runtimeDb?.getRawDb?.() : new DatabaseSync(':memory:');
    if (!db) throw unavailable();
    db.exec(`CREATE TABLE IF NOT EXISTS studio_request_ledger (
      request_hash TEXT PRIMARY KEY, run TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS studio_request_expiry ON studio_request_ledger(created_at);`);
    statements = {
      prune: db.prepare('DELETE FROM studio_request_ledger WHERE created_at <= ?'),
      lookup: db.prepare('SELECT run, status FROM studio_request_ledger WHERE request_hash=?'),
      add: db.prepare("INSERT INTO studio_request_ledger VALUES (?, ?, 'processing', ?) ON CONFLICT(request_hash) DO NOTHING"),
      remove: db.prepare("DELETE FROM studio_request_ledger WHERE request_hash=? AND run=? AND status='processing'"),
      resume: db.prepare("UPDATE studio_request_ledger SET status='processing' WHERE request_hash=? AND run=? AND status='not_sent'"),
      change: db.prepare("UPDATE studio_request_ledger SET status=? WHERE request_hash=? AND run=? AND status='processing'"),
    };
    return statements;
  }
  function lookup(hash) {
    try {
      const sql = store();
      sql.prune.run(clock() - retention);
      const row = sql.lookup.get(hash);
      if (row?.status === 'processing' && !active.has(row.run)) return 'outcome_unknown';
      return row?.status;
    } catch { throw unavailable(); }
  }
  function claim(hash) {
    const run = randomUUID();
    let sql;
    try {
      sql = store();
      if (!sql.add.run(hash, run, clock()).changes) return null;
    } catch { throw unavailable(); }
    active.add(run);
    let started = false;
    function finish(status) {
      try {
        if (!started) sql.remove.run(hash, run);
        else sql.change.run(Object.hasOwn(replies, status) ? status : 'outcome_unknown', hash, run);
      } catch {
        // On disk a stale 'processing' row still blocks replay. Never turn a
        // confirmed QQ receipt into a send failure due to an audit write error.
        ctx.log?.('[imagegen] 原消息状态更新失败，已保留防重保护');
      } finally { active.delete(run); }
    }
    return {
      start() { started = true; },
      finish,
      recordDelivery(status) {
        if (status !== 'processing') return finish(status);
        // An explicit resend consumes the sole in-memory copy. Persist the
        // attempt before touching QQ so a crash cannot leave a false non-send.
        try {
          if (!sql.resume.run(hash, run).changes) throw unavailable();
          active.add(run);
        } catch { throw unavailable(); }
      },
      close() { if (active.has(run)) finish('outcome_unknown'); },
    };
  }
  return { lookup, claim };
}
