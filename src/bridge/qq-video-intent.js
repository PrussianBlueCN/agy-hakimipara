// Interpret one human message. The caller owns session isolation and URL binding.
// Never join a name from one speaker to a request made by somebody else.
const QUOTES = new Map([
  ['[', ']'], ['【', '】'], ['「', '」'], ['『', '』'], ['“', '”'], ['‘', '’'],
  ['《', '》'], ['"', '"'], ["'", "'"], ['`', '`'],
]);

function requestText(input) {
  const raw = input
    .replace(/^[^\S\n]*>[^\n]*/gm, ' ')
    .replace(/https?:\/\/[^\s[\]【】“”「」『』"'，。！？、]+/giu, link => {
      // A Chinese query value or fragment is part of the URL, never a request.
      const index = link.search(/\p{Script=Han}/u);
      if (index < 0 || /[/?=#&]$/.test(link.slice(0, index))) return ' ';
      return ' ' + link.slice(index);
    })
    // Bare Bilibili IDs are target references, just like URLs.
    .replace(/(?<![a-z0-9])(?:bv[a-z0-9]{10}|av[0-9]{1,18})(?![a-z0-9])/gi, ' ')
    .normalize('NFKC').toLowerCase();
  const closers = [];
  let text = '';
  for (const ch of raw) {
    if (ch === closers.at(-1)) closers.pop();
    else if (QUOTES.has(ch)) {
      closers.push(QUOTES.get(ch));
      text += ' ';
    } else if (!closers.length) text += ch;
  }
  return text.trim();
}

function removeCallout(text, selfNames) {
  // Require a vocative, not a substring inside a nickname, a title, or a story.
  const body = text.replace(/^(?:喂|嗨|嘿|哈喽|你好|请问|请|麻烦)[\s,、:!~]*/u, '')
    .replace(/[,。!?~]+$/u, '');
  const names = (Array.isArray(selfNames) ? selfNames : []).map(n => String(n ?? '').trim().normalize('NFKC').toLowerCase())
    .filter(Boolean).sort((a, b) => b.length - a.length);
  for (const name of names) {
    const start = body.startsWith('@') ? 1 : 0;
    if (body.startsWith(name, start)) {
      const rest = body.slice(start + name.length);
      if (/^(?:$|[\s,。:!?~、]|请|帮|麻烦|你|能|可|给|把|将|快|来|看|瞅|听|分析|总结|评价|点评|省流|发|回传|这|那|别|不要|不用)/u.test(rest)) {
        return { named: true, body: rest };
      }
    }
    if (body.endsWith(name) && /[\s,。:!?~、]$/u.test(body.slice(0, -name.length))) {
      return { named: true, body: body.slice(0, -name.length) };
    }
  }
  return { named: false, body: text };
}

const EXAMPLE = /举(?:一?个)?例|示例|例句|例如|比如|假(?:如|设)|(?:怎么|如何|怎样).{0,12}(?:回传|发群|发给|发送|转发|提取视频)|(?:有人|别人|他|她|朋友|群友)(?:说|让|问|叫|要求)|原文|卡片里?写|引用里?写|命令|指令/u;
const WITHDRAWN = /算了|作罢|取消|不用了|不必了|说错了|开玩笑|就当说说|只是说说|说说而已|不是这个意思/u;
const NEGATIVE = /(?<!特)别(?!人)|不要|禁止|不准|不许|(?<!可)不可|不必|不想|不用|不需要|不允许|无需|无须|勿|先不|暂不|没(?:有)?(?:让|叫|要求|请|要)|不是|并非|而非|不代表|不等于|不让|不(?=看|分析|发|传|回传)/u;
const WATCH_ACTION = /看|瞅|听|分析|总结|概括|解读|讲解|省流|评价|点评|锐评|解析|剧透/u;
const SEND_ACTION = /发|传|搬|转|给我|mp4/u;
const WATCH = /(?<!好|难|想|在|他|她)看(?:一?看|一?[眼下遍]|完|这[个段条]|视频|吧|吗|(?=不是|并非|而非|即可|就好|就行)|$)|瞅(?:瞅|一?[眼下])|听(?:听|一?[下遍])|分析|总结|概括|解读|讲解|省(?:个|一下)?流|评价|点评|锐评|解析(?:一下|下|这|内容)|(?:说|讲|演|聊)的?(?:了|是)?(?:什么|啥)|(?:什么|啥)内容|内容是(?:啥|什么)|怎么看/u;
const REPORT = /为什么|为啥|为何|会不会|你会|你是说|你刚才?|已经|我给你|发(?:送)?(?:给我|我|群里|过来|来|视频)(?:过|了|的)|回传(?:了|过|的)/u;
const TEXT_RESULT = /链接|网址|地址|url|文字|文本|文案|字幕|台词|截图|图片|封面|音频|总结|摘要|省流|概括|结论|笔记|观后感|解析|评论|评价|结果|教程|命令|指令|标题|内容|脚本|时长|简介|翻译/u;
const SEND_DESTINATION = /(?:发(?:送)?|转发?|传|搬运?)(?:一下|下|一份|一遍)?(?:到?(?:本群|这个群|群(?:里|内|聊)?)|给我|我|来|过来|出来|回来|在群里)/u;
const SEND_VIDEO = /(?:发(?:送)?|传|转发|给我)(?:一?[个份段条]|一下|下)?(?:原?视频|原片|原文件|mp4)/u;
const VIDEO_SEND = /(?:原?视频|原片|原文件|mp4)(?:提取|下载|搬运)?(?:下来)?(?:转发|发送|发一下|发下|传一下|传下|发$)/u;
const REQUEST_PREFIX = /^(?:请问|请|麻烦|劳驾|拜托|你|能不能|能否|能|可不可以|可以|可否|帮我|帮忙|帮|给我|直接|只要|只|先|再|也|并且|并|另|顺便|就|把|将)*/u;
const VIDEO_NOUN = /视频|mp4|原片|原文件/u;
// A destination on its own ("发给我") refers to the bound link. If a separate
// object is named, accept only the video, not e.g. "把小说发群里" or "回传数据".
const VIDEO_OBJECT = /^(?:刚才|上面|上一条|这|那|个|一|条|段|份|的|原版|完整|高清|原画|无水印|原?视频|原片|原文件|文件|本体|mp4|提取|下载|下来|出来|后|也|再|并|直接|转发|搬运)*$/u;
const SEND_TAIL = /^(?:给我|到群里|过来|出来|一下|下|一[遍份条段个]|原?视频|原片|原文件|文件|本体|mp4|就行|即可|看看|可以吗|行吗|好吗|谢谢|吗|嘛|吧|呗|哈|呀|啊|哦|~)*$/u;

function asksForDelivery(part, requireVideoObject) {
  // “把链接里的视频发给我” asks for media. “把视频链接发给我” asks for text.
  const action = part.replace(/链接(?:里(?:面)?|中|内)的?(?=原?视频|原片|mp4)/gu, '')
    .replace(/(?:b站|哔哩哔哩|抖音|微博|小红书)的?(?=原?视频|原片)/gu, '')
    .replace(/(?:这[个段条]|那[个段条]|该|此)(?=原?视频|原片|mp4)/gu, '');
  if (TEXT_RESULT.test(action) || REPORT.test(action) || NEGATIVE.test(action)) return false;
  if (requireVideoObject && !VIDEO_NOUN.test(action)) return false;
  const transfer = action.match(/回传/u) || action.match(SEND_DESTINATION) || action.match(SEND_VIDEO) || action.match(VIDEO_SEND);
  if (!transfer || !SEND_TAIL.test(action.slice(transfer.index + transfer[0].length))) return false;
  // Validate everything before the action, even without 把/将. In “视频讲了啥发给我”
  // the request is for an answer, even though it contains both 视频 and 发给我.
  const object = action.slice(0, transfer.index).replace(REQUEST_PREFIX, '');
  return VIDEO_OBJECT.test(object);
}

function requiresVideoObject(parts) {
  // A bare destination can only stand in for the video in a standalone request.
  // With another request in the message, “发群里” may refer to its written result.
  const requests = parts.filter(part => {
    if (!part || /^(?:谢谢|麻烦了|辛苦了|拜托了|请|麻烦你|你好)$/u.test(part)) return false;
    if (/^.{0,20}打不开(?:了|啊|呀)?$/u.test(part) && !WATCH.test(part)) return false;
    if (NEGATIVE.test(part) && WATCH_ACTION.test(part) && !SEND_ACTION.test(part)) return false;
    return true;
  });
  return requests.length !== 1 || TEXT_RESULT.test(requests[0]) || WATCH.test(requests[0]);
}

export function classifyQqVideoRequest({ message, selfNames = [], isPrivate = false, hasTarget = false } = {}) {
  const denied = { directed: false, watch: false, send: false };
  if (!message || message.isSelf || message.recalled) return denied;
  // An empty host-supplied body must stay empty even if the display text contains a quote.
  const raw = String(message.videoRequestText ?? message.plain ?? message.text ?? '');
  if (raw.length > 8000) return denied;
  const text = requestText(raw);
  const { named, body } = removeCallout(text, selfNames);
  const other = message.atOther === true || body.includes('@');
  const direct = Boolean(isPrivate || message.atSelf === true
    || (!other && (message.quoteTargetIsSelf === true || named)));
  // QQ can add the quoted author's @ automatically. A verified quote plus an
  // independent callout may authorize viewing, never delivery on that basis.
  const quotedAuthorWatch = named && hasTarget === true && message.atOther === true
    && message.videoAtQuotedAuthorOnly === true && !message.quoteTargetIsSelf
    && Boolean(String(message.quotedMessageId ?? '').trim()) && !body.includes('@');
  const directed = direct || quotedAuthorWatch;
  if (!directed) return denied;
  const none = { directed, watch: false, send: false };
  if (!hasTarget || EXAMPLE.test(body) || /^[./。#!]\s*(?:提取|解析|扒|转|搬)视频/.test(body)) return none;

  // Split “别发视频只看一下”, but leave “不要只发视频” as a single negative request.
  const parts = body.replace(/[^\S\n]+/gu, '')
    .split(/[\n,。!?;、]|然后|(?<=视频|mp4|回传|原片|分析|总结|发给我|发群里|省流|看)(?=只)/u)
    .flatMap(part => NEGATIVE.test(part) ? [part]
      : part.split(/(?<=看完|看看|一下|总结|分析|省流)(?=并且?把|再把|并将|再将|回传)/u));
  const requireVideoObject = requiresVideoObject(parts);
  let watch = Boolean(isPrivate);
  let send = false;
  let noWatch = false;
  let noSend = WITHDRAWN.test(body);
  for (const part of parts) {
    const negation = part.match(NEGATIVE);
    if (negation) {
      const rest = part.slice(negation.index + negation[0].length);
      const watchDenied = WATCH_ACTION.test(rest);
      noWatch ||= watchDenied;
      // A dangling denial such as “不是让你，发原视频” also vetoes transmission.
      noSend ||= !watchDenied || SEND_ACTION.test(rest);
    }
    if (/^(?:我|我们|他|她|大家|群友)(?:刚才?|已经|在|来|想|要|也|会)?(?:把|发|转|传|看|总结|分析)/u.test(part)) continue;
    watch ||= WATCH.test(part.replace(/(?:发给我|让我|我想)看(?:一?看|一下)?/gu, ''));
    send ||= asksForDelivery(part, requireVideoObject);
  }
  return { directed, watch: watch && !noWatch, send: direct && send && !noSend };
}
