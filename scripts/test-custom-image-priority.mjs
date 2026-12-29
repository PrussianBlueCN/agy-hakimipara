// Pure QQ request resolution. No model, image provider, or delivery process runs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveStudioRequest } from '../src/flow-options.js';
import { buildWakeImagePrompt } from '../src/bridge/wake-image-prompt.js';
import { sniffWakePromptIntents, syncWakeImageTaskLease } from '../src/v2-hybrid-speedup.js';
import { clearGeneratedImageTasksForTest } from '../src/generated-preview.js';

const invalid = { code: 'invalid_image_options', retryable: false };
const square = '1:1 square';
const defaults = { model: 'nb2.1', resolution: '1K', shape: square, fallback: true };
const msg = (plain, messageId = '17', userId = '120') => ({ plain, messageId, userId });
const read = (conversation, body = {}, kind = 'group') => resolveStudioRequest(body, {
  provider: 'flow', promptText: 'A sign saying “用 GPT 画图，不行再用 NB3”', kind, conversation,
});
const req = (plain, body = {}, kind) => read({ unread: [msg(plain)] }, { requestMessageId: '17', ...body }, kind);

function expectFlow(plain, options, body) {
  const r = req(plain, body);
  assert.equal(r.directCodex, false, plain);
  assert.deepEqual(r.options, { ...defaults, ...options }, plain);
  assert.ok(!r.flowFallback, plain);
}

const codex = (plain, body = {}, conversation = { unread: [msg(plain)] }, kind = 'group') =>
  resolveStudioRequest({ requestMessageId: '17', ...body }, {
    provider: 'codex', kind, promptText: 'a poster saying "Flow NB3 2K"', conversation,
  });

test('Codex 主引擎仅忽略工具自填的 Flow 预设，原话画幅优先，绝不唤醒 Flow', () => {
  for (const kind of ['group', 'private']) {
    for (const body of [
      {}, { model: 'auto', resolution: 'auto' }, { model: 'nb2.1', resolution: '1K' },
      { model: 'nb2-lite', requestMessageId: undefined }, { resolution: '2K' },
      { model: 'nb3', resolution: '2K', aspect: '3:4', fallback: true, flowFallback: defaults },
    ]) {
      const r = codex('给我画只小猫，画幅 16：9', body, undefined, kind);
      assert.equal(r.directCodex, false);
      assert.equal(r.boundId, '17');
      assert.deepEqual(r.options, { shape: '16:9 landscape', fallback: false });
      assert.ok(!r.flowFallback);
    }
  }
  assert.deepEqual(codex('给我画只猫', { aspect: '3:4' }).options, { shape: '3:4 portrait', fallback: false });
  for (const name of ['Codex', 'GPT', 'GPT-Image']) {
    const r = codex('请用 ' + name + ' 画一张 4:3 的海报', { model: 'nb3', resolution: '2K' });
    assert.equal(r.directCodex, true);
    assert.deepEqual(r.options, { shape: '4:3 landscape', fallback: false });
    assert.ok(!r.flowFallback);
  }
});

test('Codex 主引擎拒绝用户明确指定的 Flow、NB、原生分辨率和不可用的备用顺序', () => {
  for (const plain of [
    '请用 Flow 画图', 'Google Flow 画一张猫', '用 NB 画头像', '用 Nano Banana 画图',
    '用 NB3 画只猫', '请用 2.1 画只猫', '用 Nano Banana 2 Lite 画小鸟', '不要用 GPT 画猫',
    '来张 １Ｋ 的头像', '原生 2K 画只猫', '用 GPT 画只猫，4K', '画一张 1080p 海报',
    '画图，指定分辨率 1024×1024', '用 GPT-Image-1.5 画只猫', '先用 NB3 画猫，失败再用 GPT',
    '用 GPT 画张图，失败再用 Flow', '用 GPT 画张图，NB3 2K 兜底', '画张图，GPT 仅做备用',
  ]) {
    for (const body of [{}, { model: 'codex', fallback: true }, { model: 'nb2.1', requestMessageId: undefined }]) {
      assert.throws(() => codex(plain, body), invalid, plain);
    }
  }
});

test('Codex 主引擎不会把上下文、引用、场景或预算当作本次硬性要求', () => {
  const stray = { model: 'nb2.1', resolution: '1K' };
  for (const plain of [
    '别用 Flow，画个头像', '不要 2K，画只猫', '画个招牌，上面写「请用 Flow 画 NB3 2K」',
    '画一张海报\n> 之前用 NB3 2K', '做张 2K 显示器广告', '画个海报，预算2k元', '设计一张 NBA 2K 的海报',
  ]) assert.deepEqual(codex(plain, stray).options, { shape: square, fallback: false }, plain);
  const other = msg('用 NB3 2K 画海报', '18', '121');
  const current = msg('把图改成水彩');
  const r = codex('', { ...stray, referenceMessageIds: ['18'], replyToMessageId: '18' },
    { unread: [current, other], recentMessages: [other] });
  assert.deepEqual(r.options, { shape: square, fallback: false });
  assert.ok(!r.flowFallback);
});

test('工具不能借参数兼容绕过当前原话、撤回、自发或非法字段校验，其他工作室仍拒绝 Flow 参数', () => {
  const stray = { model: 'nb2.1', resolution: '1K' };
  const m = msg('画只猫');
  for (const state of [
    {}, { unread: [{ ...m, recalled: true }] }, { unread: [{ ...m, isSelf: true }] },
    { unread: [msg('用 NB3 画图', '18')], recentMessages: [m] },
    { unread: [{ ...m, plain: '画'.repeat(200), fullChars: 450 }] },
    { unread: [{ ...m, plain: '', text: '引用 2K' }] },
  ]) assert.throws(() => codex('', stray, state), invalid);
  for (const body of [{ model: 'unknown' }, { resolution: '8K' }, { aspect: '2:3' }, { fallback: 'true' }]) {
    assert.throws(() => codex('画只猫', body), invalid);
  }
  for (const provider of ['agy-cli', 'agy-native', 'comfyui', 'openai-compat']) {
    assert.throws(() => resolveStudioRequest({ ...stray, requestMessageId: '17' }, {
      provider, kind: 'group', promptText: 'cat', conversation: { unread: [m] },
    }), invalid);
  }
});

test('Codex 常规与精简唤醒提示均不引导模型填充 Flow 参数', () => {
  const { imageGenLine, compactStudioHint } = buildWakeImagePrompt({
    studioCfg: { provider: 'codex' }, hasStudioTool: true, effectiveNeedsImageGen: true, providerActive: true,
  });
  assert.match(imageGenLine, /当前工作室使用 Codex.*默认省略 model、resolution.*aspect.*未启用 Flow/);
  assert.match(compactStudioHint, /Codex.*不传模型和分辨率/);
  assert.doesNotMatch(imageGenLine + compactStudioHint, /nb2\.1|nb3|Flow 默认/i);
});

function splitRequest(t, notes, plain = '帮我画只猫') {
  const now = Date.now();
  const unread = [plain, ...notes].map((s, i) => ({
    ...msg(s, String(17 + i)), seq: i + 1, time: now - 3000 + i * 500, videoRequestText: s,
  }));
  const intentSniff = sniffWakePromptIntents({ unreadMessages: unread });
  const task = syncWakeImageTaskLease({ key: 'qq:group:1234', intentSniff, now });
  t.after(() => clearGeneratedImageTasksForTest());
  assert.ok(task);
  assert.ok(intentSniff.imageRequestIds.includes('17'));
  return {
    unread, recentMessages: unread.slice(),
    _activeImageTask: { taskId: task.id, requesterUserIds: [...task.requesterSet],
      requestMessageIds: intentSniff.imageRequestIds, expiresAt: task.expiresAt },
  };
}

test('真实唤醒绑定第一条时，Codex 主引擎仍遵守同人紧接的短参数，但不切换或放宽原限制', t => {
  for (const note of ['这次只用 Flow', '别用 GPT', '要原生2K', '用 NB3', '这次用 Nano Banana 2.1',
    '请用 Google Flow', '不用 GPT-Image', '要 1080p', '分辨率：２Ｋ', '用 NB3 2K',
    '要 1K 的', '要原生 2K 的', '用 NB3，2K', '用 2.1', '用 GPT，1K 的，16:9']) {
    const state = splitRequest(t, [note]);
    for (const model of ['codex', 'nb2.1']) {
      assert.throws(() => codex('', { model, resolution: '1K', fallback: true }, state), invalid, note);
    }
  }
  for (const kind of ['group', 'private']) {
    const state = splitRequest(t, ['画幅 16:9']);
    assert.deepEqual(state._activeImageTask.requestMessageIds, ['17', '18']);
    const r = codex('', { model: 'nb3', resolution: '2K', aspect: '3:4', fallback: true }, state, kind);
    assert.deepEqual(r.options, { shape: '16:9 landscape', fallback: false });
    assert.equal(r.instruction, '帮我画只猫');
    assert.equal(r.boundId, '17');
    assert.equal(r.directCodex, false);
    assert.ok(!r.flowFallback);
  }
  const constrained = splitRequest(t, ['画幅 16:9'], '只用 Flow 画只猫');
  assert.throws(() => codex('', {}, constrained), invalid);
  assert.throws(() => codex('', { requestMessageId: '18' }, constrained), invalid);
  assert.throws(() => codex('', {}, splitRequest(t, ['用 GPT'], '用 NB3 画只猫')), invalid);
  assert.throws(() => codex('', {}, splitRequest(t, ['画幅 16:9'], '画只猫，比例 3:4')), invalid);
  assert.throws(() => codex('', {}, splitRequest(t, ['比例 3:4', '别用 GPT'])), invalid);
  const r = codex('', {}, splitRequest(t, ['这次用 GPT', '比例 3：4']));
  assert.deepEqual(r.options, { shape: '3:4 portrait', fallback: false });
  assert.equal(r.directCodex, false);
  assert.equal(r.flowFallback, undefined);
  for (const note of ['16:9 的', '请用 GPT，16:9 的', '这张图：宽高比 16:9 吧']) {
    assert.deepEqual(codex('', {}, splitRequest(t, [note])).options, { shape: '16:9 landscape', fallback: false });
  }
});

test('同轮补充限于连续活跃原话，不跨人、引用、撤回、转发、时间窗口或新任务', t => {
  const unchanged = st => assert.deepEqual(codex('', { model: 'nb2.1', resolution: '1K' }, st).options,
    { shape: square, fallback: false });
  for (const patch of [
    { userId: '121' }, { userId: null }, { isSelf: true }, { recalled: true }, { quoteTargetIsSelf: true },
    { quotedMessageId: '99' }, { replyToMessageId: '17' }, { atOther: true }, { atSelf: false, kind: 'poke' },
    { hasForward: true }, { forwardIds: ['f'] }, { hasMedia: true }, { videoRequestText: '' },
    { time: undefined }, { time: 0 }, { seq: 4 }, { time: Date.now() + 60_000 },
  ]) {
    const state = splitRequest(t, ['别用 GPT', '这次只用 Flow']);
    Object.assign(state.unread[1], patch);
    unchanged(state);
  }
  const old = splitRequest(t, ['别用 GPT']);
  old.unread[0].time -= 6000;
  unchanged(old);
  const revoked = splitRequest(t, ['别用 GPT']);
  revoked.recentMessages[1] = { ...revoked.unread[1], recalled: true };
  unchanged(revoked);
  const history = splitRequest(t, ['用 NB3']);
  history.unread.pop();
  unchanged(history);
  const expired = splitRequest(t, ['要原生 2K']);
  expired._activeImageTask.expiresAt = Date.now() - 1;
  unchanged(expired);
  const later = splitRequest(t, ['别用 GPT']);
  later._activeImageTask.taskId = 'imgtask_' + (later.unread[0].time + 50) + '_11';
  unchanged(later);
  for (const note of ['再用 NB3 画一只狗', '用 Flow 画条鱼', '我买了台2K显示器', '海报写「用 NB3」',
    '上一张用的是 Flow', '别用 GPT 写作业', '画幅 16:9 合适吗？', '天气真不错', '预算 2K',
    '18:30', '用 NB3，另外画条狗', '2K，显示器够用吗？']) {
    unchanged(splitRequest(t, [note, '别用 GPT']));
  }
});

test('拆分设置不代替独立请求，不更改 Flow 原有按消息号选项或正反备用', t => {
  const separate = splitRequest(t, ['用 NB3 画只狗']);
  assert.deepEqual(codex('', {}, separate).options, { shape: square, fallback: false });
  assert.throws(() => codex('', { requestMessageId: '18' }, separate), invalid);
  const flow = splitRequest(t, ['别用 GPT', '用 NB3']);
  assert.deepEqual(read(flow, { requestMessageId: '17' }).options, defaults);
  const gpt = splitRequest(t, ['画幅 16:9'], '请用 GPT 画只猫，失败再用 NB3');
  const r = read(gpt, { requestMessageId: '17' });
  assert.equal(r.directCodex, true);
  assert.deepEqual(r.options, { shape: square, fallback: false });
  assert.equal(r.flowFallback.model, 'nb3');
});

test('无指定时用 Flow，工具只可在 Flow 范围内自主选模', () => {
  expectFlow('画只猫');
  expectFlow('来张草图', { model: 'nb2-lite' }, { model: 'nb2-lite' });
  expectFlow('做张海报', { model: 'nb3', resolution: '2K' }, { model: 'nb3', resolution: '2K' });
  for (const model of ['gpt', 'gpt-image', 'codex']) {
    assert.throws(() => req('画只猫，模型你选', { model }), invalid);
    expectFlow('先用 Flow 画猫，失败再用 GPT', { fallback: true }, { model });
    expectFlow('用 NB3 画猫，失败再用 GPT', { model: 'nb3', fallback: true }, { model });
    assert.throws(() => req('只用 Flow 画猫，不能用 GPT 兜底', { model }), invalid);
  }
});

test('不支持透明底属于参数冲突，不能让工具误选 Codex', () => {
  for (const plain of ['画只猫', '只用 Flow 画猫', '先用 Flow，失败再用 GPT 画只猫']) {
    assert.throws(() => req(plain, { transparent: true, fallback: true }), invalid);
  }
  assert.equal(req('用 GPT 画透明背景的猫', { transparent: true }).directCodex, true);
});

test('限定 Flow 或排除 GPT 时，工具传 fallback=true 也不能放开限制', () => {
  for (const plain of [
    '只用 Flow 画只猫', '仅用 Google Flow 画只猫', '只使用Ｆｌｏｗ画一张壁纸',
    '画只猫，不要 GPT', '别用 Codex 画图', '画只猫，不要换引擎',
  ]) {
    expectFlow(plain, { fallback: false }, { fallback: true });
    expectFlow(plain, { fallback: false }, { fallback: true, requestMessageId: undefined });
  }
});

test('画中人在使用 GPT 不代表用户要用 GPT 作画', () => {
  for (const text of ['画一个在用 GPT 写作业的学生', '帮我画一只正在使用 GPT 的小猫',
    '画张海报，上面写着“只用 Flow，不要 GPT”']) {
    expectFlow(text);
    assert.throws(() => req(text, { model: 'gpt' }), invalid, text);
  }
});

test('口语中的否定与条件句也不能让备用引擎抢先', () => {
  for (const text of ['画只猫，不要再给我用 GPT', '帮我画猫，别总用 GPT 画', '画只猫，不要调用模型 GPT',
    '画只猫，GPT 不能用', '只要 Flow 画张猫图']) expectFlow(text, { fallback: false }, { fallback: true });
  for (const text of ['画个头像，要是 Flow 出了问题再用 GPT', '帮我画只小猫，Flow 不行你就用 GPT',
    '帮我画一只猫，要是Flow不行你再用Codex', 'Flow 优先，没办法再用 Codex 画图']) expectFlow(text);
});

test('否定 Flow 不构成点名 Codex，明确给出替代才可以切换', () => {
  for (const plain of ['不要用 Flow，画只猫', '画只猫，不要 Flow', '别用 Google Flow 画图']) {
    assert.throws(() => req(plain), invalid, plain);
    assert.throws(() => req(plain, { model: 'codex' }), invalid, plain);
  }
  const r = req('不要用 Flow，用 GPT 画只猫');
  assert.equal(r.directCodex, true);
  assert.ok(!r.flowFallback);
});

test('明确禁止或要求失败就停时，工具不得强开 GPT', () => {
  for (const text of ['画一个蛋糕，请勿使用 Codex', '请用 Flow 画只猫，别拿 GPT 兜底', '画猫，GPT 就别用了',
    '画猫，Flow 出错就不要画了', '画猫，Flow 失败就算了', '画猫，Flow 要是没积分了就算了',
    '画张可爱的猫，别先试 GPT', '画猫，不要让我用 GPT', '不要尝试使用 Codex，画只猫',
    '画猫，不用考虑 GPT', '画猫，GPT 禁用', '画只猫，禁止转到 GPT 生成']) {
    expectFlow(text, { fallback: false }, { fallback: true });
    assert.throws(() => req(text, { model: 'codex' }), invalid, text);
  }
  assert.throws(() => req('避开 Google Flow，画只猫'), invalid);
});

test('区分“不能用 GPT”和“Flow 不能用再用 GPT”，反向同理', () => {
  expectFlow('画只猫，不能用 GPT', { fallback: false });
  assert.throws(() => req('画猫，不能使用 Flow'), invalid);
  for (const text of ['画猫，如果 Flow 不能用再用 GPT', '画猫，Flow 不能使用就给我用 GPT',
    '画猫，Flow 不可用就用 GPT', '画猫，Flow 有问题再用 GPT', '画只猫，用 Flow；如果额度不够，再用 GPT',
    '画猫，先走 Flow，出错了改走 GPT']) expectFlow(text, { fallback: true }, { fallback: false });
  for (const text of ['用 GPT 画猫，如果不能用再用 Flow', '用 GPT 画猫，不能用就用 NB3', '先试 GPT 画，不行用 NB3']) {
    const r = req(text);
    assert.equal(r.directCodex, true, text);
    assert.equal(r.flowFallback?.model, text.includes('NB3') ? 'nb3' : 'nb2.1', text);
  }
});

test('点名要一张 GPT 画的新图与谈论旧图分开', () => {
  for (const text of ['来个 GPT 画的橘猫', '帮我来一张 GPT 画的猫']) assert.equal(req(text).directCodex, true, text);
  for (const text of ['刚才 GPT 画的橘猫怎么样', '来张 GPT 画的那张原图', '昨天 GPT 画的猫不错']) expectFlow(text);
});

test('Flow 优先时，后半句点名 Codex 不得抢先执行', () => {
  for (const plain of [
    '先用 Flow，不行再用 GPT 画只猫', '用 Flow 画只猫，如果画不了就用 Codex',
    '先用 Google Flow 画只猫，失败了再用 GPT-Image', '用 Flow 画图，Codex 兜底',
  ]) expectFlow(plain, { fallback: true });
});

test('点名 NB3、2K 时默认锁定，原话明确给出备用引擎才放开', () => {
  expectFlow('画一张 2K 的猫', { model: 'nb3', resolution: '2K', fallback: false }, { fallback: true });
  expectFlow('用 NB3 画一只猫', { model: 'nb3', fallback: false }, { fallback: true });
  expectFlow('用 NB3 画一只猫，失败就用 GPT', { model: 'nb3' }, { fallback: false });
  expectFlow('用 NB3 画只猫，Codex 兜底', { model: 'nb3' });
  expectFlow('先用 NB3 2K 画猫，不行再用 GPT-Image', { model: 'nb3', resolution: '2K' });
  assert.throws(() => req('用 NB2.1 画 2K 的猫，失败再用 GPT'), invalid);
});

test('工具漏传消息号时保留唯一当前请求的模型和分辨率，错传不能解除限制', () => {
  for (const [plain, resolution] of [['画一张 2K 的猫', '2K'], ['用 NB3 画一张', '1K']]) {
    expectFlow(plain, { model: 'nb3', resolution, fallback: false }, { requestMessageId: undefined, fallback: true });
    assert.throws(() => req(plain, { requestMessageId: '88', fallback: true }), invalid, plain);
  }
});

test('“不能用 GPT 兜底”是排除 GPT，提及兜底不能倒置否定', () => {
  for (const plain of [
    '用 Flow 画只猫，不能用 GPT 兜底', '画只猫，不可以用 Codex 兜底',
    '先用 Flow 画，失败也不改用 GPT', '画只猫，不允许用 GPT-Image 兜底',
  ]) expectFlow(plain, { fallback: false }, { fallback: true });
});

test('单独点名 Codex 时保持单引擎，工具不能补造反向授权', () => {
  const injected = { fallback: true, flowFallback: { ...defaults, fallback: false } };
  for (const plain of ['请用 GPT 画只猫', '只用 Codex 画猫，允许兜底', '用 GPT-Image 画，不要用 Flow']) {
    const r = req(plain, injected);
    assert.equal(r.directCodex, true, plain);
    assert.deepEqual(r.options, { shape: square, fallback: false }, plain);
    assert.ok(!r.flowFallback, plain);
  }
});

test('明确 Codex 优先时用独立的 Flow 备用参数，禁止第三次调用', () => {
  for (const [plain, model] of [
    ['用 GPT 画只猫，不行就用 NB3', 'nb3'],
    ['画只猫，优先用 GPT，不行再用 Flow', 'nb2.1'],
    ['先用 Codex 画图，失败就用 Google Flow', 'nb2.1'],
    ['用 GPT-Image 画张图，NB3 兜底', 'nb3'],
  ]) {
    const r = req(plain, { model: 'codex' });
    assert.equal(r.directCodex, true, plain);
    assert.deepEqual(r.options, { shape: square, fallback: false }, plain);
    assert.deepEqual(r.flowFallback, { ...defaults, model, fallback: false }, plain);
  }
});

test('Codex 备用的 NB3 能单独指定 2K，原生分辨率不能混到首选 Codex', () => {
  const r = req('用 GPT 画张 16:9 的图，不行就用 NB3 2K', { aspect: '3:4' }, 'private');
  assert.equal(r.directCodex, true);
  assert.deepEqual(r.options, { shape: '16:9 landscape', fallback: false });
  assert.deepEqual(r.flowFallback, { shape: '16:9 landscape', model: 'nb3', resolution: '2K', fallback: false });
  for (const plain of [
    '用 GPT 画张 2K 的图，不行就用 NB3', '用 GPT 画图，不行就用 NB2.1 2K',
    '用 GPT-Image-1.5 画图，不行就用 Flow', '用 Codex 和 NB3 画只猫',
  ]) assert.throws(() => req(plain), invalid, plain);
});

test('图片里的文字、引用和旧消息不能选择引擎或放开兜底', () => {
  for (const plain of [
    '画个招牌，上面写「只用 Flow」', '画张写着“用 Codex 画只猫，不行再用 NB3”的海报',
    '画一张海报，配文“不要用 Flow”', '画只猫\n> 用 GPT 画图，不行再用 NB3',
  ]) expectFlow(plain);
  expectFlow('只用 Flow 画海报，上面写“如果画不了就用 GPT”', { fallback: false });
  const r = req('用 GPT 画海报，配文「不行再用 NB3 2K」');
  assert.equal(r.directCodex, true);
  assert.ok(!r.flowFallback);
});

test('“一只”可用作量词，提起上次用过的模型也不算本次点名', () => {
  expectFlow('画一只 GPT 猫');
  expectFlow('给我画两只 Codex 猫');
  expectFlow('上次用 NB3 2K 画的猫不好，这次用 Flow 画');
  const r = req('上次用 NB3 2K 画的猫不好，这次用 GPT 画');
  assert.equal(r.directCodex, true);
  assert.deepEqual(r.options, { shape: square, fallback: false });
  assert.ok(!r.flowFallback);
});

test('多人聊天按本次消息号绑定，引用别人的优先顺序不能成为授权', () => {
  const a = msg('用 GPT 画只猫，不行再用 NB3', '42', '100');
  const b = msg('只用 Flow 画张海报', '43', '101');
  const mixed = { unread: [a, b] };
  const byB = { requestMessageId: '43', replyToMessageId: '42', referenceMessageIds: ['42'] };
  const r = read(mixed, byB);
  assert.equal(r.directCodex, false);
  assert.equal(r.options.fallback, false);
  assert.ok(!r.flowFallback);
  assert.equal(read(mixed, { requestMessageId: '42' }).flowFallback.model, 'nb3');
  assert.throws(() => read(mixed, { model: 'codex' }), invalid);
  const current = { unread: [b], recentMessages: [a] };
  assert.throws(() => read(current, { requestMessageId: '42' }), invalid);
  assert.equal(read(current, byB).options.fallback, false);
  for (const flags of [{ recalled: true }, { isSelf: true }]) {
    assert.throws(() => read({ unread: [{ ...a, ...flags }] }, { requestMessageId: '42', model: 'codex' }), invalid);
  }
});

test('旧消息、无效消息号和引用不能绕开当前的“只用 Flow”', () => {
  const old = msg('用 NB3 画张图，失败再用 GPT', '12', '100');
  const current = msg('只用 Flow 画猫', '13', '101');
  const state = { unread: [current], recentMessages: [old] };
  for (const body of [
    { requestMessageId: '12' }, { replyToMessageId: '12' }, { requestMessageId: '88' },
    { replyToMessageId: '12', referenceMessageIds: ['12'] },
  ]) {
    // With an invalid ID it is safe to reject the request or use the one
    // unambiguous current instruction. Never use an older user's selection.
    let r;
    try { r = read(state, { ...body, fallback: true }); }
    catch (error) {
      assert.equal(error.code, invalid.code);
      assert.equal(error.retryable, false);
      continue;
    }
    assert.equal(r.directCodex, false);
    assert.deepEqual(r.options, { ...defaults, fallback: false });
    assert.ok(!r.flowFallback);
  }
});

test('任务等待期间收到新消息时，原任务的优先顺序只在任务仍有效时保留', () => {
  const original = msg('先用 GPT 画只猫，失败再用 NB3', '70', '101');
  const next = msg('只用 Flow 画只鸟', '71', '102');
  const state = {
    unread: [next], recentMessages: [original],
    _activeImageTask: { requesterUserIds: ['101'], requestMessageIds: ['70'], expiresAt: Date.now() + 60_000 },
  };
  const r = read(state, { requestMessageId: '70' });
  assert.equal(r.directCodex, true);
  assert.equal(r.flowFallback.model, 'nb3');
  state._activeImageTask.expiresAt = Date.now() - 1;
  assert.throws(() => read(state, { requestMessageId: '70' }), invalid);
  assert.equal(read(state, { requestMessageId: '71' }).options.fallback, false);
});
