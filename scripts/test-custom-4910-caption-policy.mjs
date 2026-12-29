import test from 'node:test';
import assert from 'node:assert/strict';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import { authorizeGeneratedImageTask, clearGeneratedImageTasksForTest } from '../src/generated-preview.js';
import {
  optionalImageCaption, selectImageCaption, startImageCaptionTurn, endImageCaptionTurn, isImageCaptionLocked,
} from '../src/image-caption-policy.js';

const group = 'qq:group:20001', dm = 'qq:private:101', token = 'caption-test';
const yes = () => true, no = () => false, noop = () => {};
const say = '今天的天空有点像水彩。';
const generated = 'codex-generate-image', native = 'send-generated-image';
const callCaption = (instruction, rawCaption = say) => selectImageCaption({ instruction, rawCaption, kind: 'group' });

test('只发图、不要文字与原图补发优先，画面中引用的文字不能改变策略', () => {
  for (const text of [
    '画只猫，只发图', '只 发 图 片，不说话', '请只给我原图', '无需配文', '不要加任何文字', '别再附文案',
    '不配文', '不用附上文字', '仅发图', '原图补发一下', '把刚才那张再发一下', '重发原图',
    'image only', 'no caption', '不配文，即使写了配文「别发」', '',
  ]) assert.equal(callCaption(text), null, text);
  assert.equal(callCaption('画一个写着“只发图”的牌子'), say);
  assert.equal(callCaption('画一只猫，画里有「配文：晚安」'), say);
  assert.equal(callCaption('画一只猫，画里有「配文：晚安」，配文：月光再见。'), '月光再见。');
  assert.equal(callCaption('画猫，配文用“只发图”'), '只发图');
  assert.equal(callCaption('画一张，配文：雨停了。'), '雨停了。');
  assert.equal(callCaption('画一张，配文就用「1.2 版到了，晚安！」', ''), '1.2 版到了，晚安！');
});

test('群聊和私聊的可选配文不超过一句，保留版本号、小数和引号内句点', () => {
  for (const line of ['今天是 3.14，来一块派？', '这幅用的 2.1。', '招牌上写着「去哪？回家！」。', '真漂亮！！']) {
    assert.equal(optionalImageCaption(line, 'group'), true, line);
  }
  for (const line of ['第一句。第二句。', '第一句！ 第二句', 'a\nb', 'Hello. Bye!', '真的？第二句', '账号 [sleep]']) {
    assert.equal(optionalImageCaption(line, 'private'), false, line);
  }
  for (const [kind, cap] of [['group', 32], ['private', 80]]) {
    assert.equal(optionalImageCaption('夏'.repeat(cap), kind), true);
    assert.equal(optionalImageCaption('夏'.repeat(cap + 1), kind), false);
  }
  assert.equal(callCaption('画一张，配文「' + '星'.repeat(45) + '」'), '星'.repeat(45));
});

// All routes run in memory. The provider, transport and permission adapters
// are local fakes; no files, QQ messages or model requests are created.
function fixture(key, instruction = '画一只小猫') {
  const state = {
    agentToken: token, unread: [{ messageId: '42', userId: '101', plain: instruction }],
    recentMessages: [], sendTimes: [], wakeConfig: { infinite: true },
  };
  const texts = [], images = [], calls = [], charges = [];
  const ctx = {
    ROOT: '.', currentMode: 'reserved2',
    cfg: { socialV2: { enabled: true, send: {}, tools: {}, kaomoji: { enabled: false } } },
    socialV2: { conversations: new Map([[key, state]]) },
    agentTokenOk: (k, value) => k === key && value === token,
    v2SessionAllowed: yes, v2ToolEnabled: yes, modeAllowed: yes, canonicalV2Key: k => k,
    isOwnerChatSessionKey: no, shouldBlockSilentReply: no, shouldAuditKey: no,
    hasKnownTokenFragment: s => s.includes('fakeSessionSecret'),
    getSocialV2State: () => state, saveSocialV2State: noop, checkImageBudget: noop,
    appendActivity: noop, log: noop, computeGapsV2: () => [], recordSentMessagesV2: noop,
    scheduleReplyCheckV2: noop, findCjkSpaceWarning: noop, findSplitBoundaryWarning: noop,
    botPermissions: { evaluate: ({ action, commit }) => {
      if (commit) charges.push(action);
      return { allowed: true, reservation: {} };
    }, releaseImageQuota: () => charges.push('rollback') },
    refImageStore: {
      getStudioConfig: () => ({ provider: 'flow' }),
      imagegenGuard: { reserve: () => ({ allowed: true, reservation: {} }), rollback: () => charges.push('rollback') },
    },
    sendGeneratedImageV2: async (target, _, opts) => {
      images.push({ target, opts });
      if (ctx.afterImage) await ctx.afterImage();
      return { messageId: 'pic' };
    },
    sendMessagesV2: async (_, lines) => { texts.push(...lines); return [...lines]; },
  };
  const media = createSocialV2MediaRoutes(ctx, async (_, opts) => {
    calls.push(opts);
    if (ctx.duringGeneration) await ctx.duringGeneration();
    return { outputPath: '', imageProvider: 'flow' };
  });
  const core = createSocialV2CoreRoutes(ctx);
  async function post(path, fields, t = token) {
    const handle = path === generated || path === native ? media : core;
    const receipts = [];
    const req = { method: 'POST', headers: t ? { 'x-agent-token': t } : {} };
    await handle(req, {}, { pathname: '/api/socialV2/' + path }, {
      readBody: async () => ({ key, ...fields }), sendJson: reply => receipts.push(reply),
    });
    assert.equal(receipts.length, 1);
    return receipts[0];
  }
  const image = (patch = {}, route = generated) => post(route, {
    ...(route === generated ? { prompt: 'cat', disableAutoRef: true } : { imagePath: 'dummy.png' }),
    caption: say, requestMessageId: '42', ...patch,
  });
  return { state, key, ctx, texts, calls, images, charges, image, post };
}

for (const key of [dm, group]) {
  test('只遵从绑定的原消息，两个工具不采纳其他人的插话、画面提示或模型自拟配文 · ' + key, async () => {
    for (const route of [generated, native]) {
      const f = fixture(key, '帮我画一只小猫，配文「三月的风。」');
      f.state.unread.push({ messageId: '44', userId: key === dm ? '101' : '104', plain: '帮我画一只小狗，只发图' });
      f.ctx.activeTurnReadOnlyLeases = new Map([[key, {
        imageGenUserIds: ['101', '104'], allowedCategories: ['imageGen', 'imageSend'], expiresAt: Date.now() + 60000,
      }]]);
      const pic = await f.image({ caption: '模型另写了一句', replyToMessageId: '44' }, route);
      assert.equal(pic.ok, true, JSON.stringify(pic));
      assert.equal(pic.captionSent, true);
      assert.deepEqual(f.texts, ['三月的风。']);
      const bare = await f.image({ requestMessageId: '44', replyToMessageId: '42' }, route);
      assert.equal(bare.captionSuppressed, true);
      assert.equal(f.texts.length, 1);
      assert.equal(f.images.length, 2);
    }
  });

  test('出图前已撤回时图文都停止，释放本地发送额度 · ' + key, async () => {
    const f = fixture(key);
    f.ctx.duringGeneration = async () => { f.state.unread[0].recalled = true; };
    const reply = await f.image();
    assert.deepEqual([reply.ok, reply.code, reply.retryable], [false, 'image_request_recalled', false]);
    assert.deepEqual([f.calls.length, f.images.length, f.texts.length, f.state.sendTimes.length], [1, 0, 0, 0]);
    assert.ok(f.charges.includes('rollback'));
  });

  test('图片已发后撤回或配文敏感、含系统标记、越限、投递失败均不重画、不退图片额度 · ' + key, async () => {
    for (const patch of [
      { caption: 'token=abc123456789' }, { caption: 'fakeSessionSecret' }, { caption: 'C:\\Users\\Demo\\test.txt' },
      { caption: '<cat-reply>文字</cat-reply>' }, { caption: '[sleep]' }, { caption: '一句。两句。' },
      { instruction: '画猫，配文“fakeSessionSecret”' }, { max: 4 }, { rate: true }, { fail: true },
      { instruction: '画猫，配文“这行不能被截断”', max: 4 }, { recalled: true },
    ]) {
      const f = fixture(key, patch.instruction);
      if (patch.max) f.ctx.cfg.socialV2.send.maxMessageChars = patch.max;
      if (patch.rate) {
        f.ctx.cfg.socialV2.send.maxSendPerMinute = 1;
        f.state.sendTimes.push(Date.now());
      }
      if (patch.fail) f.ctx.sendMessagesV2 = async () => { throw new Error('mock transport'); };
      if (patch.recalled) f.ctx.afterImage = async () => { f.state.unread[0].recalled = true; };
      const reply = await f.image(patch.caption ? { caption: patch.caption } : {});
      assert.deepEqual([reply.ok, reply.captionSuppressed, reply.captionSent], [true, true, undefined], JSON.stringify(patch));
      assert.deepEqual([f.images.length, f.calls.length, f.texts.length], [1, 1, 0]);
      assert.equal(f.charges.includes('rollback'), false);
      assert.equal(f.state.sendTimes.length, Number(Boolean(patch.rate)));
    }
  });

  test('仅本轮的相同文字算重复，已发原文不再重发 · ' + key, async () => {
    const f = fixture(key, '画一只猫，配文「晚安」');
    f.state.recentMessages.push({ isSelf: true, plain: '晚安' });
    startImageCaptionTurn(f.state, 1);
    assert.equal((await f.image()).captionSent, true);
    assert.equal((await f.image()).captionSuppressed, true);
    startImageCaptionTurn(f.state, 2);
    f.state.recentMessages.push({ isSelf: true, plain: '晚安' });
    assert.equal((await f.image()).captionSuppressed, true);
    assert.deepEqual(f.texts, ['晚安']);
  });

  test('禁止同轮同代理另调发文字和连发工具，结束后立即恢复 · ' + key, async () => {
    for (const prompt of ['画猫，只发图', '画猫，配文「晚安」']) {
      const f = fixture(key, prompt);
      const turn = startImageCaptionTurn(f.state, 1);
      const result = await f.image();
      assert.equal(result.ok, true);
      assert.equal(isImageCaptionLocked(f.state, 'other-agent'), false);
      assert.equal(isImageCaptionLocked(f.state, ''), false);
      assert.equal(isImageCaptionLocked({}, token), false);
      for (const name of ['send-message', 'send-burst']) {
        const reply = await f.post(name, { messages: ['另说一句'] });
        assert.equal(reply.skippedByImageCaption, true);
        assert.equal(reply.sent, 0);
      }
      const count = prompt.includes('只发图') ? 0 : 1;
      assert.equal(f.texts.length, count);
      endImageCaptionTurn(turn, 1);
      assert.equal(isImageCaptionLocked(f.state, token), false);
      const next = await f.post('send-burst', { messages: ['正常交谈'] });
      assert.equal(next.sent, 1, JSON.stringify(next));
      assert.equal(f.texts.at(-1), '正常交谈');
    }
  });

  test('异步画图遇到新回合，不发送过期配文，不污染新回合 · ' + key, async () => {
    const f = fixture(key);
    const before = startImageCaptionTurn(f.state, 'old');
    f.ctx.duringGeneration = async () => { startImageCaptionTurn(f.state, 'new'); };
    const result = await f.image();
    assert.equal(result.captionSuppressed, true);
    assert.equal(isImageCaptionLocked(f.state, token), false);
    assert.equal(f.texts.length, 0);
    delete f.ctx.duringGeneration;
    const charges = f.charges.length;
    assert.equal((await f.image()).requestStatus, 'delivered');
    assert.deepEqual([f.calls.length, f.images.length, f.texts.length, f.charges.length], [1, 1, 0, charges]);
    f.state.unread = [{ ...f.state.unread[0], messageId: '45' }];
    assert.equal((await f.image({ requestMessageId: '45' })).captionSent, true);
    endImageCaptionTurn(before, 'old');
    assert.equal(isImageCaptionLocked(f.state, token), true);
    assert.deepEqual(f.texts, [say]);
  });
}

test('已授权补发原图不另配文，无原消息时不读相邻消息', async () => {
  const f = fixture(dm, '画月亮，配文「晚安」');
  authorizeGeneratedImageTask({ key: dm, requesterUserId: '101' });
  f.ctx.activeTurnReadOnlyLeases = new Map([[dm, {
    deliveryOnly: true, imageDeliveryUserIds: ['101'], expiresAt: Date.now() + 60000,
  }]]);
  try {
    const result = await f.image({}, native);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(f.images[0].opts.resendAuth.enabled, true);
    assert.equal(result.captionSuppressed, true);
    f.ctx.activeTurnReadOnlyLeases.clear();
    const missing = await f.image({ requestMessageId: '999', replyToMessageId: '42' }, native);
    assert.equal(missing.captionSuppressed, true);
    assert.equal(f.texts.length, 0);
    assert.equal(f.calls.length, 0);
  } finally {
    clearGeneratedImageTasksForTest();
  }
});

test('发图未获准时不锁住普通回复，也不占用下一次请求的配文', async () => {
  const f = fixture(group);
  startImageCaptionTurn(f.state, 1);
  const allow = f.ctx.botPermissions.evaluate;
  f.ctx.botPermissions.evaluate = query => query.action === 'sendImage'
    ? { allowed: false, reason: '图片权限已关闭' } : allow(query);
  assert.equal((await f.image()).ok, false);
  assert.equal(f.calls.length, 0);
  assert.equal(isImageCaptionLocked(f.state, token), false);
  const text = await f.post('send-burst', { messages: ['图片权限已关闭'] });
  assert.equal(text.sent, 1);
  f.ctx.botPermissions.evaluate = allow;
  assert.equal((await f.image()).captionSent, true);
  assert.deepEqual(f.texts, ['图片权限已关闭', say]);
});

test('宿主确认了唯一的 Codex 直连请求，仍按绑定原话配文', async () => {
  const f = fixture(dm, '请用 Codex 画一只猫，配文「午后小憩。」');
  const pic = await f.image({ requestMessageId: undefined, caption: '模型另拟文案' });
  assert.equal(pic.captionSent, true, JSON.stringify(pic));
  assert.deepEqual(f.texts, ['午后小憩。']);
});
