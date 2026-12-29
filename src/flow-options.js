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

export function checkFlowBackground(transparent) {
  if (transparent) invalid('Flow 不支持指定透明背景。请取消透明背景要求，或明确说「用 Codex 画」。');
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
    .replace(/(用|选|指定|走|让|交给|调用|引擎[:=]?|模型[:=]?)\s*[“「"'‘\x60](codex|gpt(?:[ _-]image)?|(?:google\s*)?flow|nb(?:2\.1|2[ -]?lite|3))[”」"'’\x60]/gi, '$1 $2 ')
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|‘[^’]*’|'[^'\n]*'|\x60[^\x60]*\x60/g, ' ');
}

const codexName = /(?<![a-z0-9_])(?:codex|gpt(?:[\s_-]*image)?)(?<version>[-_ ]?v?\d+(?:\.\d+)*(?:-[a-z]+)?(?![\w.]|\s*:))?(?![a-z0-9_-])/gi;
const flowName = /(?<![a-z0-9_])(?<flow>(?:google[\s_-]*)?flow|(?<=用\s{0,4})(?:2\.1|2[\s_-]*lite|3)(?!\s*:)|(?:nano[\s_-]*banana|nb|纳米香蕉)(?:[\s_-]*(?:2[\s_-]*lite|2\.1|3))?)(?![a-z0-9_-]|\.\d)/;
const engineNames = new RegExp(codexName.source + '|' + flowName.source, 'gi');
const chooseEngine = /(?:用|指定|选择|选|优先|首先|先|先试(?:试|一下|下)?|调用|切换到|换成|换到|走|交给|让|通过|由|请|麻烦|(?:模型|引擎|工具)(?:选|为|是|用|指定)?\s*[:=]?|--(?:model|provider)\s*=?|\b(?:use|using|via|with))\s*$/;
// Strip the selection verb and conversational fillers before checking the
// negation or condition. The same rule covers e.g. 不要再给我用 and 不行你就用.
const selectionVerb = /(?:改用|改走|改成|换成|换到|换|切换到|切到|退回到?|转用|转到|交给|交由|通过|走|指定|调用|使用|用|让|拿|由|选择|选|试试|试一下|试下|尝试|试|考虑|using|use)$/;
const fillers = /(?:你|我|就|再|那|才|则|可以|允许|请|继续|给我|帮我|直接|这次|自动|优先|先|总是|老是|老|总|去|又|麻烦){1,6}$/;
const negative = /(?:不是(?:让|要|想)?|不能|不可(?:以)?|不允许|不打算|不希望|不考虑|不要|不用|别|勿|莫|避免|避开|禁止|拒绝|不许|无需|不想|不准|不必|不|不需要|停止|禁|排除|除了?|never|donot|don't|without|not|no)$/;
function selectionStem(left) {
  let stem = left.replace(/\s/g, '').replace(/(?:模型|引擎|工具)[:=]?$/, '');
  // A request can have multiple verbs, as in “不要尝试使用” or “不要让我用”.
  // Stop at the negation, without consuming a noun or a prior clause.
  for (let i = 0; i < 3 && !negative.test(stem); i++) {
    // After removing “再用”, “Flow 不能用” is a completed condition.
    // Do not reduce it to “不能”, which would prohibit the backup.
    if (i > 0 && failedAttempt.test(stem)) break;
    const shorter = stem.replace(selectionVerb, '').replace(fillers, '');
    if (shorter === stem) break;
    stem = shorter;
  }
  return stem;
}
function avoidEngine(left) {
  return negative.test(selectionStem(left));
}
const onlyEngine = /(?:(?:只|仅)(?:允许|准|能|可|限|想|要)?(?:使用|调用|用|走|选|让|指定|交给)|只要|仅限|限用|\bonly(?: use)?)\s*$/;
const drawCue = /(?:把|将)[^。!?;]{0,16}(?:图|相片)(?:片)?(?:给我|帮我|重新)?(?:改|修|换|调整|重绘)|画(?!质|风(?!景))|生图|重绘|出图|绘制|改图|作图|做图|修图|图片|图像|(?:做|来|整|发)一?[张幅]|发图|风景照|照片|生成一?[张幅]|海报|插图|图标|壁纸|头像|自拍|\b(?:draw|paint|illustrate|render|image|picture|poster|logo)\b/;
const imperative = /^(?:[,，:]\s*|(?:1:1|4:3|3:4|16:9|9:16)\s*)?(?:来|帮我|给我|请|直接|重新|再|负责|帮忙|帮咱)?\s*(?:画|生图|作图|绘制|重绘|出图|做图|改图|修图|把|生成|来一?[张幅]|做一?[张幅]|draw\b|render\b|:)/;
const description = /(?:写上?|印上?|标注|标题|文字|字样|海报上|画面中|配文|台词|文案|对话框|上次|原来|之前|刚才|以前|昨天|平时|据说|他说|她说|例如|比如|示例)/;
const nonEngine = /^(?:的?(?:风格|画风(?!景)|样式|字体|字样|标志|图标|商标|教程|水印|提示词|文案|代码|名字|名称|字母|界面|logo\b|style\b|prompt\b)|(?:来|帮我|给我)?(?:写|编写|编程|查日志|改代码|(?:生成|润色|优化|翻译|构思|设计)(?:个|一下|一段|一条)?(?:描述|文案|提示词|代码|脚本|prompt)))/;
// A failure clause binds the *following* name to the backup, even across a comma.
// "用 Flow 画不了就用 GPT" must not be mistaken for an unconditional GPT request.
const failedAttempt = /(?:失败|不可用|出了?错|不行|(?:出了?|有)问题|故障|挂了?|连不上|不成功|限流|没(?:有)?(?:办法|权限|额度|积分)|(?:额度|积分)(?:不足|不够|没了|用完|耗尽)|(?:画|出|生|用|生成)不(?:了|出来|出|好)图?|(?:无法|没法|不能)(?:生成|出图|生图|画|使用|用))(?:了|的话|时|后)?$/;
function stopAfterFailure(s) {
  const compact = s.replace(/\s/g, '');
  for (const m of compact.matchAll(/[,，:]?(?:那就|就|便|则)?(?:算了|停(?:止|下)?吧?|(?:别|不要|不用|不必)(?:再|继续)?(?:画|生成|出图|生图|重试|试))/g)) {
    if (failedAttempt.test(compact.slice(Math.max(0, m.index - 28), m.index))) return true;
  }
  return false;
}
const conditional = /(?:如果|要是|若是?|万一|假如|倘若)[^,。!?\n;]{0,32}$/;
const namedBackup = /(?:兜底|备用|备选|后备|回退|降级)(?:模型|引擎|方案)?(?:是|为)?[:=]?$/;
function followsFailure(s, index, isCodex) {
  const prefix = s.slice(Math.max(0, index - 56), index).replace(/\s/g, '');
  const trigger = selectionStem(prefix).replace(/[,，:]$/, '');
  if (failedAttempt.test(prefix) || failedAttempt.test(trigger) || namedBackup.test(trigger)) return true;
  // An unfamiliar condition about the first engine must never promote the
  // second one to a primary call. The host still gates actual failover.
  const clause = trigger.split(/[,。!?\n;，！？；]/).at(-1);
  return isCodex && conditional.test(clause) && flowName.test(clause);
}
const backupSuffix = /^(?:[12]\s*k\s*)?(?:(?:只能?|仅能?)?\s*(?:来|做|当|当作|作为|用来|负责|当成|作|来做|作为我的))?\s*(?:备用|兜底|备选|后备)/;

function precedingClause(s, index) {
  return s.slice(0, index).split(/[,。!?\n;，！？；]/).at(-1).trim();
}

function describedEngine(left, right) {
  if (description.test(left) || nonEngine.test(right)) return true;
  // A depicted person can be using a tool. Only the speaker can choose one.
  if (/(?<!现)在\s*(?:用|使用|操作|调用)\s*$/.test(left)) return true;
  if (drawCue.test(left) && !imperative.test(right) && /^[^,。!?;]{0,12}的/.test(right)) return true;
  // Questions about a tool and reviews of a previous result are not commands.
  return /^(?:吗|怎么样|如何|还是|或|的区别|比(?!例)|能不能|能否|可以吗)/.test(right)
    || /^(?:生图|画图|作图|出图|(?:画|生成|做)(?:出来)?的)[^,。!?;]{0,16}(?:怎么样|如何|吗|好不好|行不行|为啥|为什么|有多少|多少钱)/.test(right);
}

function engineIntent(s) {
  const route = {};
  for (const match of s.matchAll(engineNames)) {
    const left = precedingClause(s, match.index);
    const right = s.slice(match.index + match[0].length).trimStart();
    if (describedEngine(left, right)) continue;
    const { flow, version } = match.groups;
    // “GPT 不能用” excludes GPT. “如果 Flow 不能用，再用 GPT” describes a condition.
    const deniedAfter = /^(?:就|这次|先)?(?:别用|勿用|不用|不要用?|禁用|禁止使用|不能使用|不能用|不允许|算了)了?(?=$|[,。!?;\s])/.test(right)
      && !conditional.test(left) && !/^不能(?:使)?用[,，\s]+(?:那|就|再|改|换)/.test(right);
    if (avoidEngine(left) || deniedAfter) {
      if (!flow) route.noCodex = true;
      else if (flow.endsWith('flow')) route.noFlow = true;
      continue;
    }
    if (followsFailure(s, match.index, !flow) || backupSuffix.test(right)) {
      if (version) route.version = true;
      if (flow) route.backupFlowAt ??= match.index;
      else route.backupCodex = true;
      continue;
    }
    const only = onlyEngine.test(left);
    const requestByAuthor = /^(?:帮我|给我|请|麻烦|再|想要|这次){0,3}(?:来|整|要|求)一?[张幅个只]$/.test(left)
      && /^(?:画|绘制|生成|制作)(?:出来)?的/.test(right) && !/刚才|之前|那[张个幅]|上次|原图/.test(right);
    if (!only && !requestByAuthor && !chooseEngine.test(left) && !/^优先/.test(right)
      && !(imperative.test(right) && /^(?:|请|麻烦|这次|改成|改为|就|直接|用一下)$/.test(left))) continue;
    if (flow) {
      if (only) route.noCodex = true;
      if (flow.endsWith('flow') || !/\d/.test(flow)) route.flow = true;
    } else {
      if (only) route.noFlow = true;
      if (version) route.version = true;
      route.direct = true;
    }
  }
  return route;
}

export function isCodexDrawRequest(text) {
  const s = choiceText(text);
  return drawCue.test(s.replace(codexName, ' ')) && Boolean(engineIntent(s).direct);
}

export function requestChoices(text) {
  const s = choiceText(text);
  return flowChoices(s, engineIntent(s));
}

function flowChoices(s, route) {
  const choice = {};
  const wanted = (re, accept) => [...s.matchAll(re)].filter(m => {
    const left = precedingClause(s, m.index);
    return !avoidEngine(left) && !description.test(left) && (!accept || accept(left, s.slice(m.index + m[0].length).trimStart()));
  }).at(-1);
  const nb = wanted(/(?<![a-z0-9])(?:nano[\s_-]*banana|nb|纳米香蕉)[\s_-]*(2[\s_-]*lite|2\.1|3)(?![a-z0-9]|\.\d)/gi);
  const short = wanted(/(?:请用|使用|指定|换成|改用|选用|用|模型[为:是=]?|^(?=2))\s*(2\.1|2[\s_-]*lite|3)(?:版)?(?=\s*(?:来|帮|重|画|生图|出图|模型|绘|生成|做|制作|模式|改图|[12]\s*k|[,，。]|$))/gi);
  const last = short && (!nb || short.index > nb.index) ? short : nb;
  if (last) choice.model = last[1] === '3' ? 'nb3' : last[1] === '2.1' ? 'nb2.1' : 'nb2-lite';
  // A monitor, price tag, or game title in the scene is not an output size.
  const res = wanted(/(?<![a-z0-9.])(?:\d{1,2}(?:\.\d)?\s*k|(?:720|1080|1440|2160)\s*p|\d{3,5}\s*[x×*]\s*\d{3,5})(?![a-z0-9])/gi,
    (left, right) => !/(?:nba|预算|月薪|工资|价格|售价|花了|价值)\s*(?:是|为|有|约|[:=])?\s*$/.test(left)
      && !/^(?:的)?(?:显示器|屏幕|屏\b|电视|投影仪|元|块钱|人民币|美元|tokens?\b)/.test(right));
  if (res) choice.resolution = res[0].replace(/\s/g, '').toUpperCase();
  const aspect = wanted(/(?<![\d:])(?:1\s*:\s*1|16\s*:\s*9|9\s*:\s*16|4\s*:\s*3|3\s*:\s*4)(?![\d:])/g);
  if (aspect) choice.aspect = aspect[0].replace(/\s/g,'');
  if (route.noCodex || stopAfterFailure(s) || /--no-fallback|(?:不要|禁止|不许|不允许|不能|不可|别|勿|不)(?:自动)?(?:换模型|换引擎|切换|兜底|降级|回退)|(?:只用|仅用)\s*(?:这|指定|nb|nano|2\.1|3\b)/i.test(s)) {
    choice.fallback = false;
  } else if (route.backupCodex || /允许(?:自动)?(?:回退|兜底|切换)|可以(?:自动)?(?:回退|兜底)|--fallback\b/.test(s)) {
    choice.fallback = true;
  }
  return choice;
}

export function requestText(body, messages, strict = false) {
  const id = String(body.requestMessageId ?? body.replyToMessageId ?? '').trim();
  if (!id || !Array.isArray(messages)) return '';
  // replyToMessageId may be a reference image rather than the instruction.
  if (body.requestMessageId == null && Array.isArray(body.referenceMessageIds)
      && body.referenceMessageIds.some(ref => String(ref) === id)) return '';
  const m = messages.findLast(entry => entry && !entry.isSelf && !entry.recalled && String(entry.messageId ?? '') === id);
  if (!m) return '';
  if (m.imageRequestPlain != null) return String(m.imageRequestPlain);
  const first = String(m.plain ?? m.text ?? '');
  // Recovered history may contain only a head/tail pair. A missing middle
  // can erase a negation, and fullText can contain another person's quote.
  if (strict && m.fullChars > 200 && first.length >= 199 && first.length < m.fullChars) {
    invalid('无法确认完整的生图要求，请重新发送本次指令。');
  }
  return m.tail && m.tail !== first ? first + ' ' + String(m.tail) : first;
}

export function qqFlowOptions(body, original = '') {
  return flowOptionsFor(body, requestChoices(original));
}

function flowOptionsFor(body, user) {
  checkFlowBackground(body.transparent);
  if (body.fallback !== undefined && typeof body.fallback !== 'boolean') invalid('fallback 必须为布尔值。');
  if (body.aspect !== undefined && !FLOW_ASPECTS.includes(body.aspect)) invalid('画幅参数无效。');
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

// Only standalone settings qualify. In particular, a second drawing request,
// a scene description, or a question about a screen must stay independent.
export function codexSettingNote(message) {
  const raw = String(message.videoRequestText ?? message.imageRequestPlain ?? message.plain ?? '');
  if (!raw || raw.length > 48 || /[\r\n]/.test(raw)) return null;
  const parts = raw.normalize('NFKC').toLowerCase().replace(/\s/g, '')
    .replace(/^(?:请|麻烦|这次|这张图?|这幅图?|还有|另外|记得|补充(?:一下)?){0,3}[,:]?/, '')
    .replace(/[。!~]*$/, '').split(/[,、;。]/);
  const note = {};
  for (const part of parts) {
    const s = part.replace(/的?(?:吧|哈|呀|啊)?$/, '');
    const ratio = s.match(/^(?:画幅|画面比例|宽高比|长宽比|比例)?(?:要|用|按|设为|改成|为|[:=])?(\d{1,2}:\d{1,2})$/);
    if (ratio) {
      if (!FLOW_ASPECTS.includes(ratio[1]) && s === ratio[1]) return null; // e.g. 18:30
      if (note.aspect && note.aspect !== ratio[1]) note.conflict = true;
      note.aspect = ratio[1];
      continue;
    }
    const size = s.match(/^(?:我要|要|用|改成|设为)?(?:原生)?(?:分辨率[:=为]?)?(\d{1,2}k|(?:720|1080|1440|2160)p|\d{3,5}[×x*]\d{3,5})(?:分辨率)?$/);
    if (size) {
      note.resolution = size[1].toUpperCase();
      continue;
    }
    const engine = s.match(/^(?:模型|引擎)?[:=]?(不要|别|不准|不能|不许|禁止|不用|不允许)?(?:再|只|仅|必须|优先)?(?:用|使用|选|选用|改用|换成|调用|指定|走|要)?((?:google)?flow|(?:nanobanana|nb|纳米香蕉)(?:2\.1|2-?lite|3)?|(?<=用)2\.1|codex|gpt(?:[-_]?image)?)(?:[12]k)?$/);
    if (!engine) return null;
    const isCodex = /^(?:codex|gpt)/.test(engine[2]);
    note.unavailable ||= isCodex ? Boolean(engine[1]) || /k$/.test(s) : !engine[1];
  }
  return note;
}

// Wake intent can also label "用 NB3" and "画幅 16:9" as request IDs. Read
// only contiguous live notes after the selected original. They may veto Codex
// or constrain shape, never opt in to another route or change the bound ID.
function codexTurnAspect(conversation, id, originalAspect) {
  const task = conversation?._activeImageTask;
  const rows = conversation?.unread;
  const now = Date.now();
  if (!id || !(task?.expiresAt > now) || !Array.isArray(rows)
      || !Array.isArray(task.requestMessageIds) || !task.requestMessageIds.some(mid => String(mid) === id)) return originalAspect;
  const index = rows.findIndex(m => String(m?.messageId) === id);
  const first = rows[index];
  const uid = String(first?.userId ?? '');
  if (!/^[1-9]\d*$/.test(uid) || !Array.isArray(task.requesterUserIds)
      || !task.requesterUserIds.some(user => String(user) === uid)) return originalAspect;
  const unsafe = m => !m || m.isSelf || m.isBot || m.recalled || m.cancelled || m.kind || m.atOther
    || m.quoteTargetIsSelf || m.quotedMessageId || m.replyToMessageId || m.replyTargetUserId
    || m.hasForward || m.forwardIds?.length || m.articleMarkdown;
  if (unsafe(first)) return originalAspect;
  if (task.requestMessageIds.length > 1 && codexSettingNote(first)) {
    invalid('请用本轮原始画图指令的 requestMessageId，不能单独用补充参数生图。');
  }
  // The wake bridge keeps the server-issued imgtask_<authorizedAt>_<seq> ID.
  // A message that arrived after this task started belongs to a later wake.
  const cutoff = Math.min(now, Number(task.authorizedAt ?? /^imgtask_(\d+)_/.exec(task.taskId)?.[1] ?? now));
  const start = first.receivedAt ?? first.time;
  if (!Number.isSafeInteger(start) || start <= 0 || !(start <= cutoff)) return originalAspect;
  let last = start, aspect = originalAspect;
  for (let i = index + 1; i < rows.length; i++) {
    const m = rows[i], at = m?.receivedAt ?? m?.time;
    if (unsafe(m) || m.hasMedia || m.media?.length || m.videoRequestTargets?.length || String(m.userId) !== uid
        || !/^-?[1-9]\d*$/.test(String(m.messageId)) || String(m.messageId) === id
        || ((m.seq != null || first.seq != null) && m.seq !== first.seq + (i - index))
        || !Number.isSafeInteger(at) || at < last || at > cutoff || m.time > cutoff
        || at - last > 5000 || at - start > 12000) break;
    const revoked = r => String(r?.messageId) === String(m.messageId) && (r.recalled || r.isSelf || String(r.userId) !== uid);
    if (Array.isArray(conversation.recentMessages) && conversation.recentMessages.some(revoked)) break;
    const setting = codexSettingNote(m);
    if (!setting) break;
    if (setting.unavailable) invalid('本轮补充的引擎要求与 Codex 不兼容，当前工作室未启用 Flow。');
    if (setting.resolution) invalid('Codex CLI 无法保证原生 ' + setting.resolution + '。请取消指定分辨率，或只指定画幅。');
    if (setting.aspect) {
      if (setting.conflict || (aspect && aspect !== setting.aspect)) invalid('本轮生图指定了不同的画幅，请确认后再画。');
      aspect = normalizeShape(setting.aspect);
    }
    last = at;
  }
  return aspect;
}

// Only current, non-recalled QQ instructions can select another backend. The
// server-side task survives a follow-up arriving while the model is drawing.
function studioInstruction(body, conversation, recent, provider) {
  const incoming = x => x && !x.isSelf && !x.recalled;
  const pending = Array.isArray(conversation?.unread) ? conversation.unread : [];
  const unread = pending.filter(incoming);
  const task = conversation?._activeImageTask;
  const active = task?.expiresAt > Date.now() && Array.isArray(task.requestMessageIds)
    ? task.requestMessageIds.map(String).filter(Boolean) : [];
  const current = active.length ? active
    : (unread.length ? unread : recent.filter(incoming).slice(-1)).map(m => String(m.messageId ?? ''));
  let id = String(body.requestMessageId ?? body.replyToMessageId ?? '').trim();
  if (!body.requestMessageId && referenceIds(body.referenceMessageIds).includes(id)) id = '';
  const explicitId = Boolean(id);
  const live = Boolean(active.length || unread.length);
  const read = messageId => {
    const key = { requestMessageId: messageId };
    const instruction = requestText(key, unread, true) || requestText(key, recent, true);
    if (instruction.length > 3000) invalid('生图指令不得超过 3000 字，请缩短后重试。');
    const text = choiceText(instruction);
    const route = engineIntent(text);
    const user = flowChoices(text, route);
    const restricted = Boolean(Object.keys(route).length || user.model || user.resolution || user.fallback !== undefined);
    return { instruction, text, route, user, restricted };
  };

  // A stale, missing or ambiguous ID must not drop a current sender's hard limit.
  if (!id && body.requestMessageId == null && live && current.length === 1) id = current[0];
  if (live && !current.includes(id) && (id || current.some(mid => read(mid).restricted))) {
    invalid('请提供当前生图请求的 requestMessageId，不能用旧消息覆盖引擎选择。');
  }
  // A recalled message may still have a stale duplicate in the other buffer.
  const revoked = m => m && String(m.messageId) === id && (m.recalled || m.isSelf);
  if (id && (pending.some(revoked) || recent.some(revoked))) {
    invalid('生图请求已撤回或并非用户发出，已停止。');
  }
  const empty = { instruction: '', route: {}, user: {}, boundId: '' };
  if (!id) return empty;
  const { instruction, text, route, user, restricted } = read(id);
  // Default Codex can discard a tool-supplied Flow preset only after checking
  // the current user's words. A stale/empty ID cannot authorize that override.
  const currentCodex = provider === 'codex' && current.includes(id) && Boolean(instruction.trim());
  if (!explicitId && ((!restricted && !currentCodex) || (route.direct && !drawCue.test(text.replace(codexName, ' '))))) return empty;

  // Older clients can name an explicitly pinned Flow preset in recentMessages
  // after the turn drained. A stale instruction may never opt in to Codex.
  const staleOptIn = !current.includes(id) && (provider === 'codex' || route.direct || user.fallback === true);
  if (staleOptIn || (restricted && body.requestMessageId == null && current.length > 1)) {
    invalid('无法确认本次生图所用的引擎，请提供当前请求的 requestMessageId，勿引用其他人的消息。');
  }
  return { instruction, text, route, user, boundId: restricted || currentCodex ? id : '' };
}

// Resolve all per-request choices before acquiring any image quota or fetching attachments.
export function resolveStudioRequest(body, { provider, promptText, kind, conversation }) {
  const at = String(body.atUserId ?? '').trim();
  const reply = String(body.replyToMessageId ?? '').trim();
  if (reply && !/^-?[1-9]\d*$/.test(reply)) invalid('replyToMessageId 必须为非零整数。');
  if (at && !/^\d+$/.test(at)) invalid('atUserId 必须为 QQ 号。');
  if (promptText.length > 3000) invalid('画面描述不得超过 3000 字。');

  const recent = Array.isArray(conversation?.recentMessages) ? conversation.recentMessages : [];
  const { instruction, text, route, user, boundId } = studioInstruction(body, conversation, recent, provider);
  const toolCodex = CODEX_IMAGE_ALIASES.includes(body.model);
  if (route.version) invalid('Codex CLI 不能保证指定的 GPT-Image 或 GPT 版本。可改用「用 Codex 画」。');
  // A backup mistakenly passed in the tool's primary model field must stay
  // second. Only the sender can authorize this order.
  const codexBackup = provider === 'flow' && route.backupCodex && user.fallback === true;
  if (!route.direct && toolCodex && provider !== 'codex' && !codexBackup) {
    invalid('仅在用户明确指定 Codex、GPT 或 GPT-Image 时可直连 Codex，请传入原始请求的 requestMessageId。');
  }
  if (route.noCodex && provider === 'codex') invalid('本次要求不使用 Codex，当前工作室的主引擎为 Codex。');
  if (!route.direct && route.backupCodex && provider === 'codex') invalid('本次要求仅用 Codex 兜底，当前工作室的主引擎为 Codex。');
  if (route.noFlow && !route.direct && provider === 'flow') {
    invalid('本次要求不使用 Flow，请明确指定其他引擎，例如「用 GPT 画」。');
  }
  if (route.flow && provider !== 'flow') invalid('当前工作室没有启用 Google Flow。');
  let options, flowFallback;
  if (route.direct || provider === 'codex') {
    if (!['flow', 'agy-cli', 'codex'].includes(provider)) invalid('当前工作室没有启用 Codex 生图通道。');
    // A backup may have its own NB model and native resolution. They cannot
    // relax (or inadvertently become) requirements of the first Codex call.
    const primary = route.backupFlowAt == null ? user : requestChoices(text.slice(0, route.backupFlowAt));
    if (provider === 'codex' && primary.model) invalid('当前工作室没有启用 Google Flow，无法使用指定的 Nano Banana 模型。');
    if (route.noCodex || route.flow || primary.model) invalid('生图引擎要求冲突，请选择一个引擎，或指明哪个只用作备用。');
    if (primary.resolution) invalid('Codex CLI 无法保证原生 ' + primary.resolution + '。请取消指定分辨率，或只指定画幅。');
    if (!route.direct) {
      if (body.model !== undefined && !toolCodex && !FLOW_MODELS.includes(body.model)) invalid('生图模型参数无效。');
      if (body.resolution !== undefined && !FLOW_RESOLUTIONS.includes(body.resolution)) invalid('分辨率参数无效。');
      if (!boundId && ((body.model && body.model !== 'auto' && !toolCodex) || (body.resolution && body.resolution !== 'auto'))) {
        invalid('无法确认原始生图要求，请提供当前请求的 requestMessageId。');
      }
    }
    if (body.fallback !== undefined && typeof body.fallback !== 'boolean') invalid('fallback 必须为布尔值。');
    if (body.aspect !== undefined && !FLOW_ASPECTS.includes(body.aspect)) invalid('画幅参数无效。');
    // A model's default Flow preset must never leak into a direct Codex call.
    const originalAspect = primary.aspect ?? user.aspect;
    const aspect = provider === 'codex' ? codexTurnAspect(conversation, boundId, originalAspect) : originalAspect;
    options = { shape: shapeFor(aspect ?? body.aspect ?? normalizeShape(body.shape)), fallback: false };
    if (route.backupFlowAt != null && !route.noFlow && user.fallback !== false) {
      if (provider !== 'flow') invalid('当前工作室没有启用 Google Flow 兜底。');
      flowFallback = { ...flowPreset(user), shape: user.aspect ? shapeFor(user.aspect) : options.shape, fallback: false };
    }
  } else if (provider === 'flow') {
    options = flowOptionsFor(toolCodex && codexBackup ? { ...body, model: 'auto' } : body, user);
  } else {
    if (body.fallback !== undefined && typeof body.fallback !== 'boolean') invalid('fallback 必须为布尔值。');
    if ((body.model && body.model !== 'auto' && !toolCodex) || (body.resolution && body.resolution !== 'auto')) {
      invalid('当前工作室未启用 Google Flow，无法指定 Flow 模型或分辨率。');
    }
    options = { shape: shapeFor(normalizeShape(body.aspect || body.shape)), fallback: body.fallback };
  }

  if (route.noCodex) options.fallback = false;
  // Do not let another group member's latest comment select this drawing's references.
  let context = instruction;
  if (!context && kind === 'private' && body.requestMessageId == null) {
    context = recent.filter(m => m && !m.isSelf && !m.recalled)
      .slice(-3).map(m => m.plain ?? m.text).join('\n');
  }
  return {
    options, instruction, boundId, directCodex: Boolean(route.direct), hasAt: Boolean(at),
    ...(flowFallback && { flowFallback }),
    referenceMessageIds: referenceIds(body.referenceMessageIds).slice(0, 3),
    referenceTagIds: referenceIds(body.referenceTagIds),
    referenceText: [promptText, context].filter(Boolean).join('\n'),
  };
}
