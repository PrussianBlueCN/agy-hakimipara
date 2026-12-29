import path from 'node:path';
import { ImageRateLimitError } from '../image-send-limits.js';
import { validateRouteSessionTarget } from '../platform-key.js';
import { bindImageCaption, normalizeGeneratedTaskSessionKey, verifyGeneratedImageResend } from '../generated-preview.js';
import { isStudioResendRequest, sniffWakePromptIntents } from '../v2-hybrid-speedup.js';
import { imageRequestConversation, reserveGroupImageQuotaSync, reserveImagegenGuardOrReject, shouldRollbackImageQuota } from './social-v2-wechat-file.js';
import { watchWakeMessages } from '../bridge/message-intake.js';

// A request can be withdrawn while references are loading, during generation
// or in the QQ send queue. Recall replaces rows, so also watch their originals.
export function watchStudioRequest(ctx, key, messageIds) {
  const ids = new Set(messageIds.filter(id => id != null && id !== '').map(String));
  const current = () => {
    const st = imageRequestConversation(ctx, key);
    return [st?.unread, st?.recentMessages].filter(Array.isArray).flat().filter(m => m && ids.has(String(m.messageId)));
  };
  const signal = watchWakeMessages(current());
  const withdrawn = () => Boolean(signal?.aborted || current().some(m => m.recalled));
  const assertCurrent = () => {
    if (withdrawn()) throw Object.assign(new Error('生图请求或参考消息已撤回，已停止后续处理。'),
      { code: 'image_request_recalled', retryable: false, status: 403, _notSentOverWs: true });
  };
  return { withdrawn, assertCurrent, signal };
}

// The model can request a lookup but cannot supply a path, a sender or an
// authorization. Only the current sender's own short resend instruction counts.
function studioResendMessage(ctx, key, body) {
  const st = imageRequestConversation(ctx, key);
  const id = String(body.requestMessageId ?? '').trim();
  if (!id || body.previewOnly || body.atUserId || (body.replyToMessageId && String(body.replyToMessageId) !== id)) return;
  const inbound = list => Array.isArray(list) ? list.filter(m => m && !m.isSelf) : [];
  const unread = inbound(st?.unread);
  const live = unread.length ? unread : inbound(st?.recentMessages).slice(-1);
  const msg = live.find(m => String(m.messageId) === id);
  if (!msg || msg.recalled || !msg.userId || msg.forwarded || msg.isForward || msg.hasForward) return;
  if (live.findLast(m => String(m.userId) === String(msg.userId)) !== msg) return;
  if (inbound(st?.recentMessages).some(m => String(m.messageId) === id && m.recalled)) return;
  if (!isStudioResendRequest(msg.imageRequestPlain ?? msg.plain ?? msg.text)) return;
  return msg;
}

export async function handleGeneratedImageDelivery(ctx, undelivered, req, { readBody, sendJson }) {
  const body = await readBody();
  const key = String(body.key ?? '').trim();
  const imagePath = String((body.previewOnly === true ? body.previewPath : body.imagePath) ?? '').trim();
  if (!key || !imagePath) { sendJson({ ok: false, error: 'key 和 imagePath 不能为空' }, 400); return true; }
  if (req.headers['x-agent-token'] && !ctx.agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return true; }
  if (req.headers['x-agent-token'] && !ctx.v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return true; }
  if (req.headers['x-agent-token'] && !ctx.v2ToolEnabled('sendGeneratedImage')) { sendJson({ ok: false, error: '工具未启用：qq_send_generated_image' }, 403); return true; }
  if (ctx.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return true; }
  if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return true; }
  const target = validateRouteSessionTarget(key, body.platform ?? body.channel, ctx);
  if (!target.ok) { sendJson({ ok: false, error: target.error }, target.status); return true; }
  const { kind, id, platform } = target;
  const canonicalKey = target.key || key;
  if (!ctx.modeAllowed(canonicalKey, kind, id, ctx.cfg, ctx.currentMode, platform)) {
    sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
    return true;
  }
  if (ctx.shouldBlockSilentReply(canonicalKey)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return true; }
  const recover = imagePath === 'last-unsent';
  const deliveryMessage = recover && platform === 'qq' ? studioResendMessage(ctx, canonicalKey, body) : null;
  if (recover && !deliveryMessage) {
    sendJson({ ok: false, code: 'resend_invalid_request', retryable: false, error: '需要原请求者在当前会话明确说「补发图片」。' }, 403);
    return true;
  }
  if (body.previewOnly === true) {
    try {
      const preview = await ctx.sendGeneratedImageV2(canonicalKey, imagePath, { previewOnly: true });
      sendJson({ ok: true, ...preview });
    } catch {
      sendJson({ ok: false, error: '仅能预览当前会话十分钟内生成的有效图片（最多 4 MB）' }, 403);
    }
    return true;
  }
  let resendAuth = null;
  let activeGenUserIds = [];
  let activeImageTaskId = '';
  {
    const nowMs = !recover && Number(body?._nowMs) > 0 ? Number(body._nowMs) : Date.now();
    const bareKey = normalizeGeneratedTaskSessionKey(canonicalKey);
    const rawLease = ctx.activeTurnReadOnlyLeases?.get?.(canonicalKey) || ctx.activeTurnReadOnlyLeases?.get?.(bareKey) || null;
    const validLease = rawLease && rawLease.expiresAt > nowMs ? rawLease : null;
    activeGenUserIds = Array.isArray(validLease?.imageGenUserIds) ? [...validLease.imageGenUserIds] : [];
    activeImageTaskId = String(validLease?.imageTaskId || '');
    const stConv = ctx.socialV2?.conversations?.get?.(canonicalKey) || ctx.socialV2?.conversations?.get?.(bareKey) || null;
    let isDeliveryOnly = Boolean(
      body?.resendOnly === true
      || validLease?.deliveryOnly
      || (validLease?.enforceActionGate && Array.isArray(validLease.allowedCategories)
        && validLease.allowedCategories.includes('imageSend') && !validLease.allowedCategories.includes('imageGen')),
    );
    let requesterUserIds = Array.isArray(validLease?.imageDeliveryUserIds) ? [...validLease.imageDeliveryUserIds] : [];
    if (!validLease && !isDeliveryOnly && kind === 'group' && Array.isArray(stConv?.unread) && stConv.unread.length > 0) {
      const unreadSniff = sniffWakePromptIntents({ unreadMessages: stConv.unread });
      if (unreadSniff.needsImageDelivery && !unreadSniff.needsImageGen) {
        isDeliveryOnly = true;
        requesterUserIds = unreadSniff.imageDeliveryUserIds || [];
      }
    } else if (isDeliveryOnly && requesterUserIds.length === 0 && Array.isArray(stConv?.unread) && stConv.unread.length > 0) {
      requesterUserIds = sniffWakePromptIntents({ unreadMessages: stConv.unread }).imageDeliveryUserIds || [];
    }
    if (deliveryMessage) {
      if (validLease?.imageDeliveryUserIds?.length &&
        !validLease.imageDeliveryUserIds.some(uid => String(uid) === String(deliveryMessage.userId))) {
        sendJson({ ok: false, code: 'resend_requester_mismatch', retryable: false, error: '补发请求者与当前授权不符。' }, 403);
        return true;
      }
      isDeliveryOnly = true;
      requesterUserIds = [String(deliveryMessage.userId)];
    }
    if (isDeliveryOnly) {
      const ownerQq = String(ctx.cfg?.ownerQQ ?? ctx.cfg?.ownerQq ?? ctx.cfg?.socialV2?.ownerQQ ?? '').trim();
      const adminQqs = [
        ...(Array.isArray(ctx.cfg?.adminQQs) ? ctx.cfg.adminQQs : []),
        ...(Array.isArray(ctx.cfg?.socialV2?.adminQQs) ? ctx.cfg.socialV2.adminQQs : []),
      ].map((x) => String(x).trim()).filter(Boolean);
      const isOwnerCaller = !recover && Boolean(
        (typeof ctx.isOwnerSession === 'function' && ctx.isOwnerSession(canonicalKey))
        || requesterUserIds.some((uid) => (ownerQq && uid === ownerQq) || adminQqs.includes(uid) || (typeof ctx.isOwnerUser === 'function' && ctx.isOwnerUser(uid, platform))),
      );
      const preCheck = verifyGeneratedImageResend({
        key: canonicalKey,
        requesterUserIds,
        isOwner: isOwnerCaller,
        now: nowMs,
      });
      if (!preCheck.allowed) {
        sendJson({ ok: false, error: preCheck.error, code: preCheck.code }, preCheck.status || 403);
        return true;
      }
      resendAuth = { enabled: true, requesterUserIds, isOwner: isOwnerCaller, now: nowMs };
    }
  }
  const finishCaption = bindImageCaption(ctx, { canonicalKey, key, kind, id, body, agentToken: req.headers['x-agent-token'],
    st: imageRequestConversation(ctx, canonicalKey), resendOnly: Boolean(resendAuth) });
  const igGuardRes = reserveImagegenGuardOrReject(ctx, canonicalKey, body, sendJson, deliveryMessage);
  if (!igGuardRes.allowed) return true;
  const hasGenAt = body.atUserId !== undefined && body.atUserId !== null && String(body.atUserId).trim() !== '';
  const genReserve = reserveGroupImageQuotaSync(ctx, kind, id, canonicalKey, hasGenAt);
  if (!genReserve.allowed) {
    if (igGuardRes.reservation) ctx.refImageStore?.imagegenGuard?.rollback?.(igGuardRes.reservation);
    sendJson({ ok: false, error: genReserve.reason }, 403);
    return true;
  }
  let recovered, beforeImageSend, qqSendStarted = false;
  try {
    if (deliveryMessage) {
      recovered = undelivered.take({ key: canonicalKey, requesterUserId: String(deliveryMessage.userId),
        requestMessageId: String(deliveryMessage.messageId), seq: deliveryMessage.seq,
        receivedAt: deliveryMessage.receivedAt || deliveryMessage.time });
      if (!recovered) throw Object.assign(new Error('没有与本人匹配的未送达成图，已停止，不会重画。'),
        { code: 'resend_no_matching_image', status: 403 });
      const check = watchStudioRequest(ctx, canonicalKey, [deliveryMessage.messageId]);
      beforeImageSend = () => {
        check.assertCurrent();
        recovered.assertCurrent?.();
        if (!studioResendMessage(ctx, canonicalKey, body)) {
          throw Object.assign(new Error('补发请求已经失效。'),
            { code: 'resend_invalid_request', status: 403, _notSentOverWs: true });
        }
      };
      beforeImageSend();
      recovered.recordDelivery?.('processing');
    }
    qqSendStarted = true;
    const result = await ctx.sendGeneratedImageV2(canonicalKey, recovered?.file || imagePath, {
      replyToMessageId: body.replyToMessageId,
      atUserId: body.atUserId,
      requesterUserIds: activeGenUserIds,
      imageTaskId: activeImageTaskId,
      ...(beforeImageSend ? { beforeImageSend } : {}),
      ...(resendAuth ? { resendAuth } : {}),
    });
    recovered?.recordDelivery?.('delivered');
    ctx.log(`[generated-image] 已发送生成图片 ${key}: ${path.basename(imagePath)}`);
    ctx.appendActivity(`${key} [reserved2] 发送 AI 生成图片`);
    sendJson({ ok: true, key, messageId: result.messageId, ...await finishCaption() });
  } catch (error) {
    if (igGuardRes.reservation && shouldRollbackImageQuota(error, { qqSendStarted })) {
      ctx.refImageStore?.imagegenGuard?.rollback?.(igGuardRes.reservation);
    }
    if (genReserve.committed && shouldRollbackImageQuota(error, { qqSendStarted })) {
      ctx.botPermissions.releaseImageQuota?.({ groupId: String(id), sessionKey: canonicalKey, reservation: genReserve.reservation });
    }
    if (recover && !shouldRollbackImageQuota(error, { qqSendStarted })) {
      recovered?.recordDelivery?.('outcome_unknown');
      sendJson({ ok: false, code: 'outcome_unknown', retryable: false, error: '补发结果未确认，请检查会话，不要重发或重画。' }, 400, { safeError: true });
      return true;
    }
    recovered?.recordDelivery?.('stopped');
    if (error?.status === 403) {
      sendJson({ ok: false, error: error.message, ...(error.code ? { code: error.code } : {}) }, 403);
      return true;
    }
    if (error instanceof ImageRateLimitError) {
      sendJson({ ok: false, error: error.message, retryAfterSeconds: error.retryAfterSeconds }, 429);
      return true;
    }
    sendJson({ ok: false, error: `发送生成图片失败：${error?.message ?? error}` }, 500);
  } finally {
    recovered?.cleanup();
  }
  return true;
}
