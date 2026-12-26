import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  checkImageRateLimit, ImageRateLimitError, resolveImageSendLimits,
} from '../src/image-send-limits.js';
import {
  createImagegenGuard, normalizeImagegenGuardConfig, resolveTurnImageCallerContext,
} from '../src/imagegen-guard.js';
import {
  imageRequestConversation, reserveImagegenGuardOrReject, reserveGroupImageQuotaSync, shouldRollbackImageQuota,
} from '../src/routes/social-v2-wechat-file.js';
import { createMediaAndVoiceActions } from '../src/bridge/v2-media-and-voice-actions.js';
import { precheckImageBudgetOrReject, createConsoleOpsHubRoutes } from '../src/routes/console-ops-hub.js';
import { canonicalPlatformSessionKey } from '../src/platform-key.js';

const key = 'qq:group:108';
const owner = '1001';
const member = '2002';
const other = '3003';
const now = Date.parse('2026-12-26T10:00:00+08:00');
const config = { ownerQQ: owner };
const draw = { userId: member, plain: '用 NB3 2K 画一只猫', messageId: '76' };
const photo = { userId: owner, plain: '[图片]', messageId: '75' };

function context(guardConfig = {}, state = { unread: [photo, draw] }) {
  return {
    cfg: config,
    socialV2: { conversations: new Map([[key, state]]) },
    refImageStore: { imagegenGuard: createImagegenGuard({
      getConfig: () => guardConfig, getRootCfg: () => config, nowFn: () => now,
    }) },
  };
}

test('image limits are opt-in for both studio generation and shared image delivery', () => {
  assert.deepEqual(resolveImageSendLimits(), { minute: 0, hour: 0 });
  const guard = createImagegenGuard({ nowFn: () => now });
  const times = [];
  for (let i = 0; i < 25; i++) {
    assert.equal(guard.reserve({ sessionKey: key, callerUserId: member }).allowed, true);
    checkImageRateLimit(times, {}, false, now);
    times.push(now);
  }
  assert.throws(() => checkImageRateLimit(times, { maxImagesPerMinute: 2, maxImagesPerHour: 10 }, false, now),
    { retryAfterSeconds: 3600 });
  assert.deepEqual(resolveImageSendLimits({ maxImagesPerHour: 2, ownerMaxImagesPerHour: null }, true),
    { minute: 0, hour: 2 });
  assert.deepEqual(resolveImageSendLimits({ maxImagesPerHour: 2, ownerMaxImagesPerHour: 0 }, true),
    { minute: 0, hour: 0 });
  assert.deepEqual(resolveImageSendLimits({ ownerMaxImagesPerMinute: 3 }, true), { minute: 3, hour: 0 });
  assert.deepEqual(resolveImageSendLimits({ ownerMaxImagesPerMinute: 3 }, false), { minute: 0, hour: 0 });
});

test('legacy limits survive partial settings updates, with explicit zero taking precedence', () => {
  const legacy = { cooldownSec: 20, maxPerHourPerSession: 5, maxPerDayGlobal: 8 };
  const cfg = normalizeImagegenGuardConfig({ imagegenGuard: legacy });
  assert.equal(cfg.sessionCooldownSec, 20);
  assert.equal(cfg.sessionHourlyLimit, 5);
  assert.equal(cfg.globalDailyLimit, 8);
  assert.deepEqual(normalizeImagegenGuardConfig({}, legacy), cfg);
  const partial = normalizeImagegenGuardConfig({ ...legacy, sessionCooldownSec: 0, globalDailyLimit: 0 }, cfg);
  assert.equal(partial.sessionCooldownSec, 0);
  assert.equal(partial.sessionHourlyLimit, 5);
  assert.equal(partial.globalDailyLimit, 0);
});

test('delivery status reflects configured limits separately from the masked studio settings', async t => {
  const old = globalThis.__hakimiMediaBudget;
  t.after(() => { globalThis.__hakimiMediaBudget = old; });
  const send = {};
  const actions = createMediaAndVoiceActions({
    cfg: { socialV2: { send } }, canonicalV2Key: canonicalPlatformSessionKey,
    isOwnerChatSessionKey: k => k === 'qq:private:1001',
    refImageStore: { getStudioConfig: ({ maskSecret }) => {
      assert.equal(maskSecret, true);
      return { imagegenGuard: { sessionHourlyLimit: 3, sessionCooldownSec: 60, globalDailyLimit: 6 } };
    } },
  });
  const privateKey = 'qq:private:1001';
  const times = Array(20).fill(Date.now());
  actions.genImageSendTimes.set(key, times);
  actions.genImageSendTimes.set(privateKey, times);
  assert.doesNotThrow(() => actions.checkImageBudget(key));
  const status = actions.getRateLimitStatus();
  assert.equal(status.image.limitMinutePerSession, 0);
  assert.equal(status.image.limitHourPerSession, 0);
  assert.deepEqual(status.imagegenGuard, { maxPerHourPerSession: 3, maxPerDayGlobal: 6, cooldownSec: 60 });
  Object.assign(send, { maxImagesPerMinute: 1, ownerMaxImagesPerMinute: 0 });
  assert.equal(actions.getRateLimitStatus().image.limitMinutePerSession, 1);
  assert.throws(() => actions.checkImageBudget(key), ImageRateLimitError);
  assert.doesNotThrow(() => actions.checkImageBudget(privateKey));
  const route = createConsoleOpsHubRoutes({ cfg: {}, mediaBudget: {} });
  let result;
  await route({ method: 'GET', headers: {} }, {}, new URL('http://localhost/api/ops/active-turns-and-quotas'),
    { sendJson: payload => { result = payload; } });
  assert.equal(result.quotas.image.limitMinutePerSession, 0);
  assert.equal(result.quotas.image.limitHourPerSession, 0);
});

test('a group request quoting the owner photo consumes only the actual member quota', () => {
  const ctx = context({ ownerExempt: true, groupMemberDailyLimit: 1 });
  const body = { requestMessageId: 76, atUserId: owner, replyToMessageId: '75',
    referenceMessageIds: ['75'], isOwner: true, callerUserId: owner };
  const first = reserveImagegenGuardOrReject(ctx, key, body, assert.fail);
  assert.equal(first.callerUserId, member);
  assert.equal(first.exemptedByOwner, false);
  let blocked;
  const second = reserveImagegenGuardOrReject(ctx, key, body, (json, status) => { blocked = { json, status }; });
  assert.equal(second.allowed, false);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.code, 'group_member_daily_limit');
  assert.equal(ctx.refImageStore.imagegenGuard.getStats().globalUsedToday, 1);
  assert.equal(ctx.refImageStore.imagegenGuard.rollback(first.reservation), true);
  assert.equal(ctx.refImageStore.imagegenGuard.rollback(first.reservation), false);
  assert.equal(reserveImagegenGuardOrReject(ctx, key, body, assert.fail).allowed, true);
});

test('untrusted sender fields, stale owner context, reference targets and foreign message IDs do not give an exemption', () => {
  const state = { unread: [photo, draw], recentMessages: [
    { ...draw, messageId: 'old', userId: owner },
    { ...draw, messageId: 'self', isSelf: true },
    { ...draw, messageId: 'gone', recalled: true },
  ], lastWakeOwnerCtx: { at: now, triggerUserId: owner, isOwner: true } };
  const ctx = context({ whitelistEnabled: true }, state);
  for (const requestMessageId of ['old', 'self', 'gone', '75', 'foreign']) {
    let status;
    const res = reserveImagegenGuardOrReject(ctx, key, { requestMessageId, atUserId: owner },
      (_, code) => { status = code; });
    assert.equal(res.code, 'invalid_image_request_message');
    assert.equal(status, 400);
  }
  const denied = reserveImagegenGuardOrReject(ctx, key,
    { replyToMessageId: '75', atUserId: owner, isOwner: true }, () => {});
  assert.equal(denied.code, 'whitelist_denied');
  const own = reserveImagegenGuardOrReject(ctx, 'qq:private:1001', { requestMessageId: 'unavailable' }, assert.fail);
  assert.equal(own.exemptedByOwner, true);
  assert.equal(own.callerUserId, owner);
  const wx = reserveImagegenGuardOrReject(ctx, 'wechat:private:1001', {}, () => {});
  assert.equal(wx.code, 'whitelist_denied');
});

test('multiple live group requests require the actual message ID when enforcing per-member rules', () => {
  const state = { unread: [draw, { ...draw, messageId: '77', userId: other }],
    _activeImageTask: { expiresAt: Date.now() + 60_000, requesterUserIds: [member, other] } };
  const ctx = context({ perGroupUserLimits: '108:3003=0' }, state);
  const reserve = body => reserveImagegenGuardOrReject(ctx, key, body, () => {});
  assert.equal(reserve({}).code, 'image_requester_required');
  assert.equal(reserve({ prompt: 'a cat' }).code, 'invalid_image_request_message');
  assert.equal(reserve({ requestMessageId: 77 }).code, 'group_member_forbidden');
  assert.equal(reserve({ requestMessageId: 76 }).callerUserId, member);
  state.recentMessages = [draw];
  state.unread = [{ ...draw, messageId: '78', userId: owner }];
  assert.equal(reserve({ requestMessageId: 78 }).code, 'invalid_image_request_message');
  assert.equal(reserve({ requestMessageId: 76 }).callerUserId, member);
  state._activeImageTask.expiresAt = now - 100;
  const expired = resolveTurnImageCallerContext({ sessionKey: key, cfg: config, st: state, nowMs: now, requestMessageId: 76 });
  assert.equal(expired.source, 'invalid_request_message');
});

test('ambiguous group generations never borrow an owner exemption or charge an unrelated speaker', () => {
  const state = { unread: [draw, { ...draw, messageId: '77', userId: owner }] };
  const ctx = context({}, state);
  const reserve = body => reserveImagegenGuardOrReject(ctx, key, { prompt: 'cat', ...body }, () => {});
  assert.equal(reserve({}).code, 'invalid_image_request_message');
  assert.equal(reserve({ referenceMessageIds: ['76'] }).code, 'invalid_image_request_message');
  assert.equal(ctx.refImageStore.imagegenGuard.getStats().globalUsedToday, 0);
  assert.equal(reserve({ requestMessageId: '77' }).exemptedByOwner, true);
  assert.equal(reserve({ requestMessageId: '76' }).exemptedByOwner, false);
  assert.equal(ctx.refImageStore.imagegenGuard.getStats().globalUsedToday, 1);
});

test('legacy QQ aliases share a bucket but never borrow state from another platform', () => {
  const legacy = { unread: [draw] };
  const wx = { unread: [photo] };
  const states = new Map([['group:108', legacy]]);
  const ctx = { socialV2: { conversations: states } };
  assert.equal(imageRequestConversation(ctx, key), legacy);
  assert.equal(imageRequestConversation(ctx, 'wechat:group:108'), null);
  states.set('wechat:group:108', wx);
  assert.equal(imageRequestConversation(ctx, key), null);
  assert.equal(imageRequestConversation(ctx, 'wechat:group:108'), wx);
  const guard = createImagegenGuard({
    getConfig: () => ({ whitelistEnabled: true, allowGroups: ['group:108'], perGroupUserLimits: 'group:108:2002=1' }),
  });
  assert.equal(guard.reserve({ sessionKey: key, callerUserId: member }).allowed, true);
  assert.equal(guard.reserve({ sessionKey: 'group:108', callerUserId: member }).code, 'group_member_daily_limit');
});

test('delivery failures retain their actual transport stage, even when the error messages are ambiguous', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-transport-'));
  const old = globalThis.__hakimiMediaBudget;
  t.after(() => {
    globalThis.__hakimiMediaBudget = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'cat-workspace'));
  const file = path.join(root, 'cat-workspace', 'picture.png');
  fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const calls = [];
  let allow = false;
  const actions = createMediaAndVoiceActions({
    cfg: {}, ROOT: root, MAX_MEDIA_BYTES: 100, canonicalV2Key: canonicalPlatformSessionKey,
    captureSendGuard: () => () => { if (!allow) throw new Error('timeout waiting for queue'); },
    sendChainFor: () => Promise.resolve(), rememberSendChain: () => {}, randInt: () => 0,
    getBotForKey: () => ({ call: async () => { calls.push(1); throw new Error('invalid receipt'); } }),
  });
  const rollback = err => shouldRollbackImageQuota(err, { qqSendStarted: true });
  await assert.rejects(actions.sendGeneratedImageV2(key, 'image.invalid'), rollback);
  await assert.rejects(actions.sendWebImageV2(key, { imageUrl: '' }), rollback);
  await assert.rejects(actions.sendGeneratedImageV2(key, file), err => err.message.includes('queue') && rollback(err));
  assert.equal(calls.length, 0);
  allow = true;
  await assert.rejects(actions.sendGeneratedImageV2(key, file), err => err.message.includes('receipt') && !rollback(err));
  assert.equal(calls.length, 1);
});

test('budget rejection releases both reservations and reports the retry window before generation', () => {
  const ctx = context({ sessionHourlyLimit: 1, globalDailyLimit: 1, groupMemberDailyLimit: 1 });
  const reservation = { id: 'local-123' };
  const released = [];
  ctx.botPermissions = {
    evaluate: () => ({ allowed: true, reservation }),
    releaseImageQuota: record => released.push(record),
  };
  ctx.checkImageBudget = () => { throw new ImageRateLimitError('分钟', 1, 57); };
  const igGuardRes = reserveImagegenGuardOrReject(ctx, key, { requestMessageId: '76' }, assert.fail);
  const codexReserve = reserveGroupImageQuotaSync(ctx, 'group', '108', key);
  let blocked;
  assert.equal(precheckImageBudgetOrReject({
    ctx, canonicalKey: key, kind: 'group', id: '108', promptText: '画只猫',
    igGuardRes, codexReserve, sendJson: (json, status) => { blocked = { json, status }; },
  }), true);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.retryAfterSeconds, 57);
  assert.equal(blocked.json.retryable, false);
  assert.equal(ctx.refImageStore.imagegenGuard.getStats().globalUsedToday, 0);
  assert.deepEqual(released, [{ groupId: '108', sessionKey: key, reservation }]);
  assert.equal(shouldRollbackImageQuota({ code: 'ETIMEDOUT' }, { qqSendStarted: true }), false);
  assert.equal(shouldRollbackImageQuota({ code: 'ETIMEDOUT' }, { qqSendStarted: false }), true);
  assert.equal(shouldRollbackImageQuota(new ImageRateLimitError('分钟', 1, 20), { qqSendStarted: true }), true);
});
