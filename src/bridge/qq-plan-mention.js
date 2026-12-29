import { parsePlatformKey, validateRouteSessionTarget } from '../platform-key.js';

// The plan owner belongs to one queued turn. Keep the ID off the prompt,
// persisted session state and JSON timing diagnostics, even across a retry.
const marker = Symbol('QQ peer plan');
const pending = new WeakMap();
const active = new WeakMap();
const reset = new WeakMap();

export function attachPlanMentionTurn(wakeTiming, { key, sessionId, st, ownerId }) {
  const chat = parsePlatformKey(key);
  if (!wakeTiming || !sessionId || !st?.agentToken || chat?.platform !== 'qq' || chat.kind !== 'group'
      || typeof ownerId !== 'string' || !/^[1-9]\d{0,23}$/.test(ownerId)) return;
  const ticket = {};
  wakeTiming[marker] = ticket;
  const entry = { key, sessionId, st, token: st.agentToken, ownerId, epoch: reset.get(st) };
  pending.set(ticket, entry);
  return () => {
    pending.delete(ticket);
    if (active.get(st) === entry) active.delete(st);
  };
}

export function startPlanMentionTurn(data, key, sessionId, st) {
  if (!st) return;
  active.delete(st);
  const ticket = data?.wakeTiming?.[marker];
  const entry = pending.get(ticket);
  if (!entry) return;
  pending.delete(ticket);
  if (!data.turnId || entry.key !== key || entry.sessionId !== sessionId
      || entry.st !== st || entry.token !== st.agentToken || entry.epoch !== reset.get(st)) return;
  entry.turn = { st, turnId: data.turnId };
  active.set(st, entry);
  return entry.turn;
}

export function endPlanMentionTurn(turn, turnId) {
  if (turn && (!turnId || turnId === turn.turnId) && active.get(turn.st)?.turn === turn) active.delete(turn.st);
}

export function discardPlanMentionState(st) {
  if (!st) return;
  active.delete(st);
  reset.set(st, {});
}

const groupSend = '/api/send/group';
const groupReply = '/api/send/reply';
const digest = '/api/socialV2/send-bili-digest-forward';
const extract = '/api/socialV2/extract-and-send-video';
const sends = new Set([
  groupSend, groupReply, digest, extract, '/api/socialV2/send-message', '/api/socialV2/send-sticker',
  '/api/socialV2/send-generated-image', '/api/socialV2/send-web-image', '/api/socialV2/codex-generate-image',
]);

function activeForToken(ctx, token) {
  if (!token) return;
  const ident = ctx.resolveAgentTokenIdentity?.(token);
  if (!ident?.valid) return;
  // Legacy IDs can collide with WeChat. Only accept an alias when the host
  // resolves the channel and both the live state and the token agree.
  const bound = validateRouteSessionTarget(ident.key, undefined, ctx);
  if (!bound.ok || bound.platform !== 'qq' || bound.kind !== 'group') return;
  const sessions = ctx.socialV2?.conversations;
  const st = sessions?.get(bound.key) || sessions?.get(ident.key);
  const entry = active.get(st);
  if (entry && entry.key === bound.key && entry.token === token && st.agentToken === token) return entry;
}

// Capture at request start, even when video authorization reads the body
// first. Never look up the *next* turn after waiting for a tool payload.
export function capturePlanMentionGuard(ctx, req, url) {
  const path = url.pathname;
  if (req.method !== 'POST' || !sends.has(path) || ctx.currentMode !== 'reserved2') return;
  const legacy = path === groupSend || path === groupReply;
  const header = String(req.headers?.['x-agent-token'] ?? '').trim();
  if (!header && !legacy && path !== digest && path !== extract) return;
  const entries = header ? [activeForToken(ctx, header)].filter(Boolean)
    : Array.from(ctx.socialV2?.conversations?.values?.() || [], st => active.get(st)).filter(Boolean);
  if (!entries.length) return;
  return helpers => guardPlanMentionRoute(ctx, helpers, { path, legacy, header, entries });
}

// Restrict only the explicit OneBot mention segment for this peer. Keep the
// original router, token, text, reply target, delivery checks and other tools.
async function guardPlanMentionRoute(ctx, helpers, { path, legacy, header, entries }) {
  const body = await helpers.readBody();
  const original = { ...helpers, readBody: async () => body };
  if (body?.atUserId == null) return original;
  const token = header || String(body.token ?? '').trim();
  const entry = entries.find(row => row.token === token);
  if (!entry) return original;
  const { key } = entry;
  const at = String(body.atUserId).trim();
  if (at.replace(/^0+/, '') !== entry.ownerId) return original;
  const reject = (error, status = 403) => {
    helpers.sendJson({ ok: false, error }, status);
    return null;
  };
  const rawKey = String(body.key ?? '').trim() || (legacy ? 'group:' + body.groupId : '');
  const target = validateRouteSessionTarget(ctx.canonicalV2Key?.(rawKey) || rawKey, body.platform ?? body.channel, ctx);
  if (!target.ok || target.platform !== 'qq' || target.key !== key || (legacy && String(body.groupId ?? '').trim() !== target.idStr)
      || (header && body.token && header !== String(body.token).trim())
      || !ctx.agentTokenOk?.(key, token)) return reject('计划回访的目标会话与授权不一致。');
  if (at !== entry.ownerId || (typeof body.atUserId !== 'string' && !Number.isSafeInteger(body.atUserId))
      || (path === digest && !/^[1-9]\d{3,19}$/.test(at))) return reject('atUserId 格式无效。', 400);

  // Do not turn a denied mention into an accepted send. The route still
  // checks the plain message, without charging a mention that won't be sent.
  const permission = ctx.botPermissions?.evaluate?.({
    action: 'atMention', actorRole: 'autonomous', groupId: target.idStr, sessionKey: key, atCount: 1, commit: false,
  });
  if (!permission?.allowed) return reject(permission?.reason || '当前群聊不允许 @ 提及群成员。');
  if (path === digest && ctx.assertGroupMember) {
    const err = await ctx.assertGroupMember(target.id, at, 'qq');
    if (err) return reject('目标成员不在当前群聊内。', 400);
  }
  return { ...helpers, readBody: async () => ({ ...body, atUserId: null }) };
}
