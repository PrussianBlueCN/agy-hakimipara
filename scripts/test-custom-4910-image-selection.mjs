// Pure routing tests. Do not contact a provider or QQ.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveStudioRequest, isCodexDrawRequest } from '../src/flow-options.js';
import { sniffWakePromptIntents } from '../src/v2-hybrid-speedup.js';
import { resolveTurnImageCallerContext } from '../src/imagegen-guard.js';

const req = (plain, patch = {}, state = {}) => resolveStudioRequest({ requestMessageId: 17, ...patch }, {
  provider: 'flow', promptText: 'A poster that says use GPT', kind: 'group',
  conversation: { unread: [{ plain, userId: '120', messageId: '17' }] }, ...state,
});
const invalid = { code:'invalid_image_options', retryable:false };

test('原话点名优先于工作室和模型默认参数，不把 Flow 的参数带入 Codex', () => {
  for (const s of [
    '请让 Codex 画张猫图', '用gpt画只鸟', '这次使用ＧＰＴ－ＩＭＡＧＥ生成一张海报', '请用 GPT Image 画你自己',
    '用GPT画风景', '让 GPT 帮我画一张雨夜街景', '改图，改用codex', '给我画张头像，走 GPT-IMAGE',
    '请用“GPT”画个头像', '使用Codex给我整张风景照', '只发图，用Gpt生成',
    'GPT，画一张猫', 'GPT-Image 画张图', 'Codex 来一张自拍', '用GPT做一张图', '画一幅海报 --model gpt-image',
    '请使用Codex把参考图重绘成水彩画', '用 GPT 帮我把这张图片改成水彩', 'Draw a postcard with GPT-Image',
    '画一张山雀，交给GPT', '画图引擎：Codex', '画插图，用 codex，不用 NB3', '只用Codex画图，允许回退',
    '用GPT画个图，海报标题为“用NB3 2K画”', '用 Codex 画个写着 GPT 的图标',
  ]) {
    const r = req(s, { model:'nb2.1', resolution:'2K', aspect:'3:4', fallback:true });
    assert.equal(r.directCodex, true, s);
    assert.equal(r.boundId, '17');
    assert.deepEqual(r.options, { shape:'3:4 portrait', fallback:false });
  }
  assert.deepEqual(req('用 GPT 4：3 画只山雀', { shape:'vertical' }).options, { shape:'4:3 landscape', fallback:false });
});

test('文字、风格、示例、评价、编程、转载和仅提及模型均不改变引擎', () => {
  for (const s of [
    '请画 GPT 的 logo', '画一张写着“用 Codex 画猫”的宣传画', '画张带 GPT-Image 字样的图', '海报上写「GPT」',
    '画一幅 GPT 风格的插画', '画海报，用GPT的画风', '画一个 Codex 图标', '画图，贴上字样 用 GPT 生图',
    '这次照常画，上次用 GPT 画的猫好可爱', '用GPT写提示词，交给Flow画', '用 GPT 润色文案，再画张图',
    '用 GPT 还是 Flow 画比较好？', '用 GPT-Image 画图怎么样？', '画只猫，参考 https://example.org/use-gpt',
    '画张图\n> 之前说过使用GPT画', '画张海报，其中写着“用GPT”', '照常画，模型你选', 'GPT-Image 是什么？',
    '请用 flow 画一张图，失败再用 Codex', '用Codex写代码，画图仍用默认', '画图，使用GPT风格的字体',
    '先用 Flow 画一张图，用 GPT 做兜底', '画一只猫，Codex 作为备用', '这次画图用GPT当备选',
  ]) {
    const r = req(s);
    assert.equal(r.directCodex, false, s);
    assert.equal(r.options.model, 'nb2.1',s);
  }
  assert.equal(req('给这张图换个背景', {}, { promptText: 'use gpt-image' }).directCodex, false);
});

test('不要用 Codex 会禁止自动转给它。工具无权擅自换引擎或伪造用户授权', () => {
  for (const s of ['不要用 Codex 画猫', '我不是要用 GPT 画这张图', '不用 gpt-image，画一张', '别再用GPT画图', '不想使用GPT，画只鸟', 'draw a dog without GPT']) {
    assert.equal(req(s,{fallback:true}).options.fallback, false, s);
    assert.equal(req(s,{fallback:true,requestMessageId:undefined}).options.fallback, false, s);
    assert.equal(req(s).directCodex, false);
  }
  for (const model of ['codex','gpt','gpt-image']) {
    assert.throws(() => req('画一只山雀',{model}),invalid);
    assert.throws(() => req('别用GPT画图',{model}),invalid);
    assert.throws(() => req('画一只山雀',{model,requestMessageId:99}),invalid);
  }
  assert.throws(() => req('不要用Codex画猫',{}, {provider:'codex'}),invalid);
});

test('不承诺 Codex CLI 无法精确选择的原生分辨率和具体版本，不越过第三方工作室配置', () => {
  for (const s of ['用Codex画一张原生2K图','用 GPT 生图，1K','请用 GPT-Image-1.5 画图','用 GPT-Image-1 画图','使用 GPT-5 画猫','用Codex和NB3画一张图']) {
    assert.throws(()=>req(s),invalid,s);
  }
  for (const provider of ['openai-compat','comfyui','agy-native',undefined]) {
    assert.throws(()=>req('直接用 GPT 画一张',{}, {provider}),invalid);
  }
  for(const provider of ['flow','codex','agy-cli']) {
    assert.equal(req('直接用 GPT 画一张',{}, {provider}).directCodex,true);
  }
});

test('活跃请求的约束覆盖旧消息和引用。只有当前唯一来源可以补全漏传的消息号', () => {
  const m = {messageId:'42',userId:'1',plain:'用 GPT 画张图'};
  const other = {messageId:'43',userId:'2',plain:'画一束花'};
  const read = (conversation, body = {}) => resolveStudioRequest(body,{provider:'flow',kind:'group',promptText:'a cat',conversation});
  const st = {unread:[m],recentMessages:[other]};
  assert.equal(read(st).directCodex, true);
  assert.equal(read(st).boundId, '42');
  assert.equal(read({unread:[],recentMessages:[m]}).directCodex,false);
  assert.equal(read({unread:[other],recentMessages:[m]},{requestMessageId:'43',replyToMessageId:'42'}).directCodex,false);
  assert.equal(read({unread:[other],recentMessages:[m]},{referenceMessageIds:['42'],replyToMessageId:'42'}).directCodex,false);
  assert.throws(()=>read({unread:[other],recentMessages:[m]},{requestMessageId:42}),invalid);
  const task = {requesterUserIds:['1'],requestMessageIds:['42'],expiresAt:Date.now()+20_000};
  assert.equal(read({unread:[other],recentMessages:[m],_activeImageTask:task}).directCodex,true);
  const mixed = {unread:[m,other],recentMessages:[]};
  assert.throws(()=>read(mixed,{model:'codex'}),invalid);
  assert.equal(read(mixed,{requestMessageId:43}).directCodex,false);
  assert.equal(read(mixed,{requestMessageId:42}).directCodex,true);
  for(const flags of [{isSelf:true},{recalled:true},{plain:'',text:'引用用GPT生图'}]){
    assert.throws(()=>read({unread:[{...m,...flags}]},{requestMessageId:'42',model:'codex'}),invalid);
  }
});

test('短指令能唤醒生图，消息归属和点名保持一致，聊天不被当作画图', () => {
  for(const text of ['用GPT画只鸟','用 GPT 做一张图','用 Codex 来张壁纸','用 GPT 生成一张自拍','GPT-Image 画风景']) {
    const m = { messageId:91, userId:'120', plain:text };
    const result = sniffWakePromptIntents({unreadMessages:[m,{messageId:92,userId:'121',plain:'好的'}]});
    assert.equal(isCodexDrawRequest(text),true,text);
    assert.equal(result.needsImageGen,true,text);
    assert.deepEqual(result.imageRequestIds,['91']);
    assert.deepEqual(result.imageGenUserIds,['120']);
    const caller = resolveTurnImageCallerContext({st:{unread:[m]},sessionKey:'group:555',requestMessageId:91,isOwnerUserFn:()=>true});
    assert.equal(caller.source,'request_message');
  }
  for(const text of ['用 GPT 写代码','用 GPT-Image 的人多吗','使用 Codex 查下日志','画质比GPT高','用GPT聊一聊']) {
    assert.equal(isCodexDrawRequest(text), false, text);
  }
});
