import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWakeImagePrompt } from '../src/bridge/wake-image-prompt.js';
import { trimOverBudgetWakePromptV2 } from '../src/bridge/wake-scheduler-helpers.js';
import { createWakePromptAndScheduler } from '../src/bridge/wake-prompt-and-scheduler.js';

function image(provider, options = {}) {
  return buildWakeImagePrompt({
    studioCfg: { provider }, effectiveNeedsImageGen: true, effectiveDeliveryOnly: false,
    hasStudioTool: provider !== 'agy-native', providerActive: false,
    contextQuery: '给风景画加一行配文', selfNameCandidates: [],
    agyDailySchedule: { getActiveStudioLinkText: () => '' },
    refImageStore: { matchByText: () => [] },
    ...options,
  });
}

function reduced(parts, maxPromptChars) {
  const trimmed = trimOverBudgetWakePromptV2({
    ...parts, maxPromptChars, resultPrompt: '职责\n当前任务', effBase: '职责\n',
    useDiet: true, effectiveTokenLine: '', effPreSleepLine: '',
    hasCodexOrApi: true, v2ToolEnabled: () => true, episodeLine: '', roleLine: '', optionalSections: [],
  });
  assert.ok(trimmed.length <= maxPromptChars);
  assert.ok(trimmed.endsWith('当前任务'));
  return trimmed;
}

test('Flow 常规和限长提示同时保留请求绑定、配文、模型选择和拦截边界', () => {
  const parts = image('flow');
  for (const hint of [parts.imageGenLine, reduced(parts, 150)]) {
    assert.match(hint, /qq_codex_generate_image/);
    for (const field of ['caption', 'requestMessageId', 'model', 'resolution', 'nb3', '2K', '不降级', '审核拦截或结果不明']) {
      assert.ok(hint.includes(field), field);
    }
  }
  assert.match(parts.imageGenLine, /Google Flow.*技术不可用.*允许降级.*切到 Codex/);
  assert.doesNotMatch(parts.imageGenLine, /AGY CLI/);
  assert.match(parts.imageGenLine, /不要重试或换工具/);
  assert.doesNotMatch(reduced(parts, 38), /qq_codex|requestMessage/);
});

test('AGY 原生、本地工作室和补发只说明对应工具，补发禁止配文、重新生成与查阅参考图库', () => {
  for (const [provider, name] of [['agy-native', 'qq_send_generated_image'], ['codex', 'qq_codex_generate_image']]) {
    const parts = image(provider);
    for (const hint of [parts.imageGenLine, reduced(parts, 105)]) {
      assert.ok(hint.includes(name));
      assert.match(hint, /caption/);
      assert.doesNotMatch(hint, /Google Flow/);
    }
  }
  const parts = image('flow', {
    effectiveDeliveryOnly: true, effectiveNeedsImageGen: false, hasStudioTool: false,
    refImageStore: { matchByText: () => assert.fail('补发不得读取参考图库') },
  });
  for (const hint of [parts.imageGenLine, reduced(parts, 98)]) {
    assert.match(hint, /成图补发.*qq_send_generated_image.*requestMessageId.*不传 caption.*不另/);
    assert.doesNotMatch(hint, /qq_codex_generate_image|Google Flow/);
  }
  assert.deepEqual(parts.turnRefs, []);
  const denied = image('flow', { hasStudioTool: false });
  assert.equal(denied.imageGenLine + denied.compactStudioHint + denied.refImageLine, '');
});

test('统一成长启用时，扩展异步处理中资格失效不误清未读，不改戳下一人或回退到模型', async () => {
  const key = 'qq:group:20800';
  for (const stale of ['withdraw', 'pause', 'guard', 'allowed']) {
    const original = { seq: 1, kind: 'poke', userId: '10101' };
    const next = { seq: 2, kind: 'poke', userId: '10102' };
    const st = { unread: [original], sendTimes: [], recentMessages: [] };
    const socialV2 = { paused: false };
    const sends = [];
    let hooks = 0, guards = 0, model = 0;
    const runtime = createWakePromptAndScheduler({
      cfg: {}, socialV2, getCurrentMode: () => 'reserved2', getSocialV2State: () => st,
      isGroupMutedNow: () => false, isSessionAllowedInCurrentMode: () => true,
      isOwnerQqSessionKey: () => false, v2ToolEnabled: () => true, log() {},
      sqliteMemory: { growth: { unified: true, snapshot: () => assert.fail('不导出旧心智快照') } },
      extensionManager: {
        async runHook(name, ctx, extra) {
          hooks++;
          assert.equal(name, 'onBeforeWake');
          assert.equal(ctx.sessionKey, key);
          assert.equal(extra.heartSnapshot, null);
          await Promise.resolve();
          if (stale === 'pause') socialV2.paused = true;
          if (stale === 'withdraw') st.unread = [];
          st.unread.push(next);
          return { skip: true, pokeBack: true };
        },
      },
      captureSendGuard: () => () => { guards++; if (stale === 'guard') throw new Error('失效'); },
      getBotForKey: () => ({ raw: async (_action, payload) => { sends.push(payload.user_id); return { ok: true }; } }),
      saveSocialV2State() {}, rollbackFactCheckAutoCooldown() {}, deliverPrompt() { model++; },
    });
    await runtime.sendWakePromptV2(key, 'poke', Date.now(), null, null, 1);
    assert.equal(hooks, 1);
    assert.equal(model, 0);
    assert.equal(guards, ['guard', 'allowed'].includes(stale) ? 1 : 0);
    assert.deepEqual(sends, stale === 'allowed' ? [10101] : []);
    assert.deepEqual(st.unread.map(m => m.seq), ['withdraw', 'allowed'].includes(stale) ? [2] : [1, 2]);
    assert.equal(st.sendTimes.length, sends.length);
  }
});

test('缺少成长服务、暂停或未授权联动时不进入会自动建档的旧 JSON 引擎，仍保留普通扩展提示', async t => {
  const key = 'qq:private:40001';
  let wakes = 0;
  const previous = globalThis.__hakimiBuiltinHeart;
  t.after(() => {
    if (previous === undefined) delete globalThis.__hakimiBuiltinHeart;
    else globalThis.__hakimiBuiltinHeart = previous;
  });
  globalThis.__hakimiBuiltinHeart = {
    onBeforeWake() { wakes++; return { active: true, extraPrompt: '旧联动' }; },
  };
  for (const mode of ['missing', 'disabled', 'paused', 'unlinked', 'unified', 'external', 'linked']) {
    wakes = 0;
    const st = { unread: [{ seq: 1, userId: '40001', plain: '早安' }], lastUnreadSeq: 1 };
    const growth = mode === 'missing' ? null : {
      unified: mode === 'unified', snapshot: () => ({ enabled: mode !== 'paused', linked: mode !== 'unlinked' }),
    };
    const runtime = createWakePromptAndScheduler({
      cfg: { socialV2: { memoryV2: { enabled: mode !== 'disabled' } } },
      socialV2: { paused: false }, getCurrentMode: () => 'reserved2', getSocialV2State: () => st,
      isGroupMutedNow: () => false, isSessionAllowedInCurrentMode: () => true, isOwnerQqSessionKey: () => true,
      ownerContext: { isTargetKey: () => mode === 'external' }, pendingWakeKeys: new Set([key]), sqliteMemory: { growth },
      extensionManager: { runHook: async () => ({ extraPrompts: [
        { extensionId: 'hakimi-heart', text: '旧插件' }, { extensionId: 'test', text: '普通提示' },
      ] }) },
      log() {}, saveSocialV2State() {}, rollbackFactCheckAutoCooldown() {},
    });
    await runtime.sendWakePromptV2(key, 'private');
    assert.equal(wakes, mode === 'linked' ? 1 : 0, mode);
    assert.equal(st.pendingExtExtraPrompt.text, mode === 'linked' ? '普通提示\n\n旧联动' : '普通提示', mode);
  }
});

test('重新入群后的第一条消息仍入库，只有授权群恢复原先的主动检查定时器', t => {
  const key = 'qq:group:70401';
  for (const selected of [false, true]) {
    const st = { notInGroup: true, unread: [], recentMessages: [], lastUnreadSeq: 0 };
    const events = [];
    const runtime = createWakePromptAndScheduler({
      cfg: { proactiveGroupIds: selected ? [key] : [], socialV2: { proactive: { enabled: true } } },
      socialV2: { paused: false, conversations: new Map([[key, st]]) },
      getCurrentMode: () => 'reserved2', getSocialV2State: () => st,
      resolveSessionWakeOverrideV2: () => null, isSessionAllowedInCurrentMode: () => true,
      isOwnerQqSessionKey: () => false, seenMessageIds: new Set(), rememberSeenForwardIds: (_, ids) => ids,
      sqliteMemory: { recordEvent: e => events.push(e) }, saveSocialV2State() {}, log() {},
    });
    t.after(() => runtime.cancelProactiveCheckV2(key));
    runtime.appendSocialV2Message(key, '访客', '今天拍照', '今天拍照', false, false, '41', [], '40210');
    assert.equal(st.notInGroup, false);
    assert.equal(Boolean(st.proactiveTimer), selected);
    assert.equal(st.unread.length, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].scope, key);
    runtime.cancelProactiveCheckV2(key);
  }
});
