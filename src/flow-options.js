// Per-call choices only. Do not infer a request from the surrounding group history.
export const FLOW_MODELS = Object.freeze(['auto', 'nb2.1', 'nb2-lite', 'nb3']);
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

// Only read the request itself (not the referenced picture's caption). Never alter the drawing prompt.
export function requestChoices(text) {
  const s = String(text || '').slice(0, 1800).normalize('NFKC').toLowerCase()
    .replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/g, ' ');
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

// Resolve all per-request choices before acquiring any image quota or fetching attachments.
export function resolveStudioRequest(body, { provider, promptText, kind, conversation }) {
  const at = String(body.atUserId ?? '').trim();
  const reply = String(body.replyToMessageId ?? '').trim();
  if (reply && !/^-?[1-9]\d*$/.test(reply)) invalid('replyToMessageId 必须为非零整数。');
  if (at && !/^\d+$/.test(at)) invalid('atUserId 必须为 QQ 号。');
  if (promptText.length > 3000) invalid('画面描述不得超过 3000 字。');

  const recent = Array.isArray(conversation?.recentMessages) ? conversation.recentMessages : [];
  const instruction = requestText(body, conversation?.unread) || requestText(body, recent);
  let options;
  if (provider === 'flow') {
    options = qqFlowOptions(body, instruction);
  } else {
    if (body.fallback !== undefined && typeof body.fallback !== 'boolean') invalid('fallback 必须为布尔值。');
    if ((body.model && body.model !== 'auto') || (body.resolution && body.resolution !== 'auto')) {
      invalid('当前工作室未启用 Google Flow，无法指定 Flow 模型或分辨率。');
    }
    options = { shape: shapeFor(normalizeShape(body.aspect || body.shape)), fallback: body.fallback };
  }

  // Do not let another group member's latest comment select this drawing's references.
  let context = instruction;
  if (!context && kind === 'private' && body.requestMessageId == null) {
    context = recent.filter(m => m && !m.isSelf && !m.recalled)
      .slice(-3).map(m => m.plain ?? m.text).join('\n');
  }
  return {
    options, hasAt: Boolean(at),
    referenceMessageIds: referenceIds(body.referenceMessageIds).slice(0, 3),
    referenceTagIds: referenceIds(body.referenceTagIds),
    referenceText: [promptText, context].filter(Boolean).join('\n'),
  };
}
