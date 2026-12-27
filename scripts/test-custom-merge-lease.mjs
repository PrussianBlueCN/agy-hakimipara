import assert from 'node:assert/strict';
import test from 'node:test';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';
import { evaluateScopedMcpAccess } from '../src/v2-hybrid-speedup.js';

const key = 'qq:group:77001';
const empty = () => '';
const image = '/api/socialV2/codex-generate-image';
const video = '/api/socialV2/extract-and-send-video';
const digest = '/api/socialV2/send-bili-digest-forward';
const text = '/api/socialV2/send-message';

function fixture({ enabled = true, preSleepWaitEnabled = false, scopedReadOnlyMcp = 'auto' } = {}) {
  const leases = new Map();
  const st = { recentMessages: [], wakeTimes: [], sendTimes: [], wakeConfig: { mode: 'active' } };
  const cfg = { bilibili: { enabled: true, digestForwardEnabled: true }, socialV2: {
    fastPath: { enabled, scopedReadOnlyMcp }, wake: { preSleepWaitEnabled },
    memoryV2: { enabled: false }, sticker: { enabled: false },
  } };
  const scheduler = createWakePromptAndScheduler({
    cfg, activeTurnReadOnlyLeases: leases, hostLookupUsedKeys: new Set(), selfRefShownSessions: new Set(),
    pendingFactCheckByKey: new Map(), pendingNcmEventByKey: new Map(),
    getSocialV2State: () => st, canonicalV2Key: k => k, getSelfUserId: () => '99999',
    isOwnerQqSessionKey: () => false, isOwnerChatSessionKey: () => false,
    v2ToolEnabled: () => true, isCliProcessIdentityBound: () => true,
    resolveSessionRole: () => '测试猫', roleForWake: () => ({ text: '测试猫' }), selfIdentityTextV2: empty,
    extractContextQueryV2: () => st.unread[0].plain, formatMemoryV2: empty, sharedMemory: { buildPromptInjection: empty },
    companionState: { buildPromptLine: empty }, agyDailySchedule: { buildPromptInjection: empty, getActiveStudioLinkText: empty },
    groupStyleManager: { buildPromptInjection: empty },
    refImageStore: { getStudioConfig: () => ({ enabled: true, provider: 'agy-cli' }), listSummaries: () => [], matchByText: () => [] },
    ncmTogether: { getState: () => ({ enabled: false }) }, getVisibleStickerEntries: () => [],
    resolveSessionPromptHintsV2: () => ({}), formatParticipationV2: empty, formatInitialPromptV2: empty,
    replyTimingV2: () => ({ remainingQuietMs: 0 }), buildTimeSenseLine: empty,
    wakeReasonSeq: () => st.lastUnreadSeq, findV2MessageBySeq: () => st.unread[0], log: empty,
  });
  function wake(plain, qqVideoTurn = { watch: false, send: false }) {
    const seq = (st.lastUnreadSeq || 0) + 1;
    st.lastUnreadSeq = seq;
    st.unread = [{ seq, messageId: String(seq), userId: '3001', sender: '成员', plain, text: plain, isSelf: false, time: Date.now() }];
    scheduler.buildWakePromptV2(key, 'atMention:' + seq, { qqVideoTurn });
    return leases.get(key);
  }
  function access(toolName, requestedKey = key, now = Date.now()) {
    // 控制台先按令牌绑定的会话取未过期租约，再把它和请求目标交给 MCP 检查。
    const lease = leases.get(key);
    return evaluateScopedMcpAccess({ boundKey: key, requestedKey, toolName, scopedReadOnlyMcp,
      turnPolicy: lease?.expiresAt > now ? lease : null });
  }
  return { wake, access, leases };
}

for (const opts of [{ preSleepWaitEnabled: true }, { enabled: false }]) {
  test('非快速群回合仅授权本轮动作 ' + JSON.stringify(opts), () => {
    const { wake, access, leases } = fixture(opts);
    for (const tool of [text, image, video, digest]) assert.equal(access(tool).allowed, false);
    const lease = wake('帮我画一张蓝天白云的图片');
    assert.ok(lease?.expiresAt > Date.now());
    assert.equal(access(text).allowed, true);
    assert.equal(access(image).allowed, true);
    assert.deepEqual(lease.imageGenUserIds, ['3001']);
    assert.equal(access(video).allowed, false);
    assert.equal(access(image, 'qq:group:77002').code, 'scoped_mcp_cross_session_denied');
    assert.equal(access(image, 'qq:private:3001').allowed, false);
    assert.equal(access(image, key, lease.expiresAt).allowed, false);
    assert.equal(access(text, key, lease.expiresAt + 1).allowed, false);
    wake('把视频发给我', { send: true, watch: false, bili: false });
    assert.equal(access(video).allowed, true);
    assert.equal(access(image).allowed, false);
    assert.equal(access(digest).allowed, false);
    wake('帮我看这个视频并省流', { watch: true, send: false, bili: true, request: { videoRequestText: '省流' } });
    assert.equal(access(digest).allowed, true);
    assert.equal(access(video).allowed, false);
    wake('把这两个视频发给我', { watch: false, send: false, ambiguous: true });
    assert.equal(access(video).allowed, false);
    assert.equal(access(digest).allowed, false);
    wake('今天几点集合？');
    assert.equal(access(text).allowed, true);
    for (const tool of [image, video, digest, 'qq_send_poke', 'qq_send_voice']) assert.equal(access(tool).allowed, false);
    leases.delete(key);
    assert.equal(access(text).allowed, false);
  });
}

test('快速群聊和显式只读模式继续拒绝普通文字写入', () => {
  for (const options of [{}, { scopedReadOnlyMcp: true, preSleepWaitEnabled: true }]) {
    const { wake, access } = fixture(options);
    wake('今天几点集合？');
    assert.equal(access(text).allowed, false);
  }
});
