// Per-call choices only. Do not infer a request from the surrounding group history.
export const FLOW_MODELS = Object.freeze(['auto', 'nb2.1', 'nb2-lite', 'nb3']);
export const CODEX_IMAGE_ALIASES = Object.freeze(['codex', 'gpt', 'gpt-image']);
export const FLOW_RESOLUTIONS = Object.freeze(['auto', '1K', '2K']);
export const FLOW_ASPECTS = Object.freeze(['1:1', '16:9', '9:16', '4:3', '3:4']);
export const FLOW_LABELS = Object.freeze({
  'nb2.1':'Nano Banana 2.1', 'nb2-lite':'Nano Banana 2 Lite', nb3:'Nano Banana 3',
});

function invalid(message) {
  throw Object.assign(new Error(message), { code:'invalid_image_options', retryable:false });
}

export function flowPreset({model = 'auto', resolution = 'auto'} = {}) {
  if (!FLOW_MODELS.includes(model)) invalid('Flow 模型可选 auto、nb2.1、nb2-lite 或 nb3。');
  if (!FLOW_RESOLUTIONS.includes(resolution)) invalid('原生分辨率可选 auto、1K 或 2K。');
  const selected = model === 'auto' ? (resolution === '2K' ? 'nb3' : 'nb2.1') : model;
  if (resolution === '2K' && selected !== 'nb3') invalid('原生 2K 仅支持 Nano Banana 3。请改用 NB3 或选择 1K。');
  return { model:selected, resolution:resolution === 'auto' ? '1K' : resolution };
}

export function normalizeShape(value) {
  const s = String(value || '').normalize('NFKC').trim().toLowerCase();
  const ratio = s.match(/(?<!\d)(\d{1,3})\s*:\s*(\d{1,3})(?!\d)/);
  if (ratio) {
    const key = ratio[1] + ':' + ratio[2];
    if (!FLOW_ASPECTS.includes(key)) invalid('可用画幅为 1:1、16:9、9:16、4:3、3:4。');
    return key;
  }
  if (/vertical|portrait|竖/.test(s)) return '9:16';
  if (/landscape|horizontal|横/.test(s)) return '16:9';
  return '1:1';
}

// Engines are selected from the bound user's instruction, never the image prompt,
// quoted artwork, reference captions or another member's surrounding messages.
function choiceText(text) {
  return String(text || '').slice(0, 3000).normalize('NFKC').toLowerCase()
    .replace(/https?:\/\/[^\s]+|\[cq:[^\]]*\]|^\s*>[^\n]*/gm, ' ')
    .replace(/(用|选|指定|走|让|交给|调用|引擎[:=]?|模型[:=]?)\s*[“「"'‘\x60](codex|gpt(?:[ _-]image)?)[”」"'’\x60]/gi, '$1 $2 ')
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|‘[^’]*’|'[^'\n]*'|\x60[^\x60]*\x60/g, ' ');
}

const codexName = /(?<![a-z0-9_])(?:codex|gpt(?:[\s_-]*image)?)([-_ ]?v?\d+(?:\.\d+)*(?:-[a-z]+)?(?![\w.]|\s*:))?(?![a-z0-9_-])/gi;
const chooseEngine = /(?:用|指定|选择|选|使用|调用|切换到|换成|换到|走|交给|让|通过|由|请|麻烦|(?:模型|引擎|工具)(?:选|为|是|用|指定)?\s*[:=]?|--(?:model|provider)\s*=?|\b(?:use|using|via|with))\s*$/i;
const avoidEngine = /(?:不是(?:让|要|想)?|不打算|不希望|不考虑|不要|不用|别|禁止|拒绝|不许|无需|不想|不准|不|不需要|停止|禁|never|do not|don't|without|not|no)\s*(?:再|去|继续|给我|帮我|直接|这次|自动)?\s*(?:用|指定|使用|调用|走|选择|换成|交给|让|通过|选|use|using)?\s*$/i;
const drawCue = /画(?!质|风(?!景))|生图|重绘|出图|绘制|改图|作图|做图|修图|图片|图像|(?:做|来|整|发)一?[张幅]|发图|风景照|照片|生成一?[张幅]|海报|插图|图标|壁纸|头像|自拍|\b(?:draw|paint|illustrate|render|image|picture|poster|logo)\b/i;

// A model name alone can describe the subject, text, style, or a previous tool.
// Treat it as an instruction only in a selection phrase or an imperative.
function codexChoice(s) {
  let choice = '';
  for (const match of s.matchAll(codexName)) {
    const left = s.slice(0, match.index).split(/[,。!?\n;，！？；]/).at(-1).trim();
    const right = s.slice(match.index + match[0].length).trimStart();
    if (/^(?:的?(?:风格|画风(?!景)|样式|字体|字样|标志|图标|商标|教程|水印|提示词|文案|代码|名字|名称|字母|界面|logo\b|style\b|prompt\b)|(?:来|帮我)?(?:写|润色|优化|翻译|构思|设计)(?:个|一下|一段|一条)?(?:描述|文案|提示词|prompt))/i.test(right)) continue;
    if (/(?:写上?|印上?|标注|标题|文字|字样|海报上|画面中|配文|台词|文案|对话框|上次|原来|之前|刚才|以前|昨天|平时|据说|他说|她说|例如|比如|示例)/.test(left)) continue;
    if (avoidEngine.test(left)) { choice = 'avoid'; continue; }
    if (/(?:失败|不可用|出错|不行|出问题|兜底|备用|回退|降级|不成功|限流).{0,12}$/.test(left)
      || /^(?:(?:(?:来|做|当|当作|作为|用来|负责|当成|作|来做|作为我的)\s*)?(?:备用|兜底|备选|后备)|写代码|写程序|编程|查日志|写文案|改代码)/.test(right)) continue;
    const imperative = /^(?:[,，:]\s*|(?:1:1|4:3|3:4|16:9|9:16)\s*)?(?:来|帮我|给我|请|直接|重新|再|负责|帮忙|帮咱)?\s*(?:画|生图|作图|绘制|重绘|出图|做图|改图|修图|把|生成|来一?[张幅]|做一?[张幅]|draw\b|render\b|:)/i;
    if (!chooseEngine.test(left) && !(imperative.test(right) && /^(?:|请|麻烦|这次|改成|改为|就|直接|用一下)$/.test(left))) continue;
    if (/^(?:吗|怎么样|如何|还是|或|的区别|比(?!例)|能不能|能否|可以吗)/.test(right)
      || /^(?:生图|画图|作图|出图)(?:到底|效果|功能|能力|的效果)?(?:怎么样|如何|好吗|好不好|行不行|好用吗|为啥|为什么|有多少|多少钱)/.test(right)) continue;
    choice = match[1] ? 'version' : 'direct';
  }
  return choice;
}

export function isCodexDrawRequest(text) {
  const s = choiceText(text);
  return drawCue.test(s.replace(codexName, ' ')) && ['direct', 'version'].includes(codexChoice(s));
}

export function requestChoices(text) {
  const s = choiceText(text);
  const choice = {};
  const wanted = re => [...s.matchAll(re)].filter(m =>
    !/(?:不要|不想|禁止|别|不用|不选|不需要|不要使用|不使用|不要用|别用|不|not|no)\s*$/.test(s.slice(0,m.index))).at(-1);
  const nb = wanted(/(?<![a-z0-9])(?:nano[\s_-]*banana|nb|纳米香蕉)[\s_-]*(2[\s_-]*lite|2\.1|3)(?![a-z0-9]|\.\d)/gi);
  const short = wanted(/(?:请用|使用|指定|换成|改用|选用|用|模型[为:是=]?|^(?=2))\s*(2\.1|2[\s_-]*lite|3)(?:版)?(?=\s*(?:来|帮|重|画|生图|出图|模型|绘|生成|做|制作|模式|改图|[12]\s*k|[,，。]|$))/gi);
  const last = short && (!nb || short.index > nb.index) ? short : nb;
  if (last) choice.model = last[1] === '3' ? 'nb3' : last[1] === '2.1' ? 'nb2.1' : 'nb2-lite';
  const res = wanted(/(?<![a-z0-9.])([1248])\s*k(?![a-z0-9])/gi);
  if (res) choice.resolution = res[1] + 'K';
  const aspect = wanted(/(?<![\d:])(?:1\s*:\s*1|16\s*:\s*9|9\s*:\s*16|4\s*:\s*3|3\s*:\s*4)(?![\d:])/g);
  if (aspect) choice.aspect = aspect[0].replace(/\s/g,'');
  if (/--no-fallback|(?:不要|禁止|不许|不允许|别|不)(?:自动)?(?:换模型|换引擎|切换|兜底|降级|回退)|(?:只用|仅用)\s*(?:这|指定|nb|nano|2\.1|3\b)/i.test(s)) {
    choice.fallback = false;
  } else if (/允许(?:自动)?(?:回退|兜底|切换)|可以(?:自动)?(?:回退|兜底)|--fallback\b/.test(s)) {
    choice.fallback = true;
  }
  return choice;
}

export function requestText(body, messages) {
  const id = String(body.requestMessageId ?? body.replyToMessageId ?? '').trim();
  if (!id || !Array.isArray(messages)) return '';
  // replyToMessageId may be a reference image rather than the instruction.
  if (body.requestMessageId == null && Array.isArray(body.referenceMessageIds)
      && body.referenceMessageIds.some(ref => String(ref) === id)) return '';
  const m = messages.findLast(entry => entry && !entry.isSelf && !entry.recalled && String(entry.messageId ?? '') === id);
  if (!m) return '';
  const first = String(m.plain ?? m.text ?? '');
  return m.tail && m.tail !== first ? first + ' ' + String(m.tail) : first;
}

export function qqFlowOptions(body, original = '') {
  if (body.fallback !== undefined && typeof body.fallback !== 'boolean') invalid('fallback 必须为布尔值。');
  if (body.aspect !== undefined && !FLOW_ASPECTS.includes(body.aspect)) invalid('画幅参数无效。');
  const user = requestChoices(original);
  const model = user.model ?? (user.resolution === '2K' ? 'nb3' : body.model ?? 'auto');
  const resolution = user.resolution ?? (user.model && user.model !== 'nb3' ? '1K' : body.resolution ?? 'auto');
  const preset = flowPreset({ model, resolution });
  const aspect = user.aspect ?? body.aspect ?? normalizeShape(body.shape);
  const strict = Boolean(user.model || user.resolution);
  const fallback = user.fallback ?? (strict ? false : body.fallback ?? true);
  return { ...preset, shape:shapeFor(aspect), fallback };
}

export function shapeFor(aspect) {
  const orientation = {'1:1':'square','9:16':'vertical','3:4':'portrait','16:9':'landscape','4:3':'landscape'};
  return aspect + ' ' + orientation[aspect];
}

function referenceIds(values) {
  return Array.isArray(values)
    ? values.map(value => String(value ?? '').trim()).filter(Boolean)
    : [];
}

// Only current, non-recalled QQ instructions can select another backend. The
// server-side task survives a follow-up arriving while the model is drawing.
function studioInstruction(body, conversation, recent) {
  const incoming = x => x && !x.isSelf && !x.recalled;
  const unread = Array.isArray(conversation?.unread) ? conversation.unread.filter(incoming) : [];
  const task = conversation?._activeImageTask;
  const active = task?.expiresAt > Date.now() && Array.isArray(task.requestMessageIds)
    ? task.requestMessageIds.map(String).filter(Boolean) : [];
  const current = active.length ? active
    : (unread.length ? unread : recent.filter(incoming).slice(-1)).map(m => String(m.messageId ?? ''));
  let id = String(body.requestMessageId ?? body.replyToMessageId ?? '').trim();
  if (!body.requestMessageId && referenceIds(body.referenceMessageIds).includes(id)) id = '';
  const explicitId = Boolean(id);
  // Never infer the user's choice from arbitrary past messages or other members.
  if (!id && body.requestMessageId == null && (active.length || unread.length) && current.length === 1) id = current[0];
  if (!id) return { instruction: '', engine: '', boundId: '' };
  const key = { requestMessageId: id };
  const original = requestText(key, unread) || requestText(key, recent);
  const engine = codexChoice(choiceText(original));
  if (!explicitId && engine !== 'avoid' && !isCodexDrawRequest(original)) {
    return { instruction: '', engine: '', boundId: '' };
  }
  if (engine && (!current.includes(id) || (body.requestMessageId == null && current.length > 1))) {
    invalid('无法确认本次生图所用的引擎，请提供当前请求的 requestMessageId，勿引用其他人的消息。');
  }
  return { instruction: original, engine, boundId: engine ? id : '' };
}

// Resolve all per-request choices before acquiring any image quota or fetching attachments.
export function resolveStudioRequest(body, { provider, promptText, kind, conversation }) {
  const at = String(body.atUserId ?? '').trim();
  const reply = String(body.replyToMessageId ?? '').trim();
  if (reply && !/^-?[1-9]\d*$/.test(reply)) invalid('replyToMessageId 必须为非零整数。');
  if (at && !/^\d+$/.test(at)) invalid('atUserId 必须为 QQ 号。');
  if (promptText.length > 3000) invalid('画面描述不得超过 3000 字。');

  const recent = Array.isArray(conversation?.recentMessages) ? conversation.recentMessages : [];
  const { instruction, engine, boundId } = studioInstruction(body, conversation, recent);
  const toolCodex = CODEX_IMAGE_ALIASES.includes(body.model);
  if (engine === 'version') invalid('Codex CLI 不能保证指定的 GPT-Image 或 GPT 版本。可改用「用 Codex 画」。');
  if (engine !== 'direct' && toolCodex && provider !== 'codex') {
    invalid('仅在用户明确指定 Codex、GPT 或 GPT-Image 时可直连 Codex，请传入原始请求的 requestMessageId。');
  }
  if (engine === 'avoid' && provider === 'codex') invalid('本次要求不使用 Codex，当前工作室的主引擎为 Codex。');
  let options;
  if (engine === 'direct') {
    if (!['flow', 'agy-cli', 'codex'].includes(provider)) invalid('当前工作室没有启用 Codex 生图通道。');
    const user = requestChoices(instruction);
    if (user.model) invalid('请求同时指定 Codex 和 Nano Banana，请选择一个引擎。');
    if (user.resolution) invalid('Codex CLI 无法保证原生 ' + user.resolution + '。请取消指定分辨率，或用 Flow 的 NB3 生成 2K。');
    if (body.fallback !== undefined && typeof body.fallback !== 'boolean') invalid('fallback 必须为布尔值。');
    if (body.aspect !== undefined && !FLOW_ASPECTS.includes(body.aspect)) invalid('画幅参数无效。');
    // A model's default Flow preset must never leak into a direct Codex call.
    options = { shape: shapeFor(user.aspect ?? body.aspect ?? normalizeShape(body.shape)), fallback: false };
  } else if (provider === 'flow') {
    options = qqFlowOptions(body, instruction);
  } else {
    if (body.fallback !== undefined && typeof body.fallback !== 'boolean') invalid('fallback 必须为布尔值。');
    if ((body.model && body.model !== 'auto' && !toolCodex) || (body.resolution && body.resolution !== 'auto')) {
      invalid('当前工作室未启用 Google Flow，无法指定 Flow 模型或分辨率。');
    }
    options = { shape: shapeFor(normalizeShape(body.aspect || body.shape)), fallback: body.fallback };
  }

  if (engine === 'avoid') options.fallback = false;
  // Do not let another group member's latest comment select this drawing's references.
  let context = instruction;
  if (!context && kind === 'private' && body.requestMessageId == null) {
    context = recent.filter(m => m && !m.isSelf && !m.recalled)
      .slice(-3).map(m => m.plain ?? m.text).join('\n');
  }
  return {
    options, instruction, boundId, directCodex: engine === 'direct', hasAt: Boolean(at),
    referenceMessageIds: referenceIds(body.referenceMessageIds).slice(0, 3),
    referenceTagIds: referenceIds(body.referenceTagIds),
    referenceText: [promptText, context].filter(Boolean).join('\n'),
  };
}
