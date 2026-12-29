import fs from 'node:fs';
import { buildRefImagePromptHint } from '../ref-image-lib.js';

function matchWakeImageReferences({
  studioCfg, contextQuery, selfNameCandidates, refImageStore, agyDailySchedule, resolveSelfAvatarPath,
}) {
  const lowerQuery = String(contextQuery || '').toLowerCase();
  const hitsDynamicSelfName = selfNameCandidates.some((n) => lowerQuery.includes(n.toLowerCase()));
  const wantSelfRef = hitsDynamicSelfName
    || /画(?:一?[张幅个下点]*(?:你自己|自己|你|本人|自画像|头像)|你|自己|本人|自画像)|(?:把|给)(?:你自己|自己|你|本人)画|你(?:自己|本人|的)?(?:自拍|照片|写真|穿搭|衣服|样子|形象|立绘|头像)|自拍|自设|本人|自画像|看看你|(?:拍|发|来|整)一?[张幅个](?:照|照片|自拍|写真)|穿搭|衣服|此刻|现在|在哪|日常|cat|猫猫|哈基米|基米/i.test(contextQuery);
  const needScheduleRef = wantSelfRef || /照片|画|生图/i.test(contextQuery);
  const linkText = needScheduleRef ? String(agyDailySchedule.getActiveStudioLinkText() || '') : '';
  const matchQuery = [contextQuery, linkText].filter(Boolean).join('\n');
  let matchedRefs = refImageStore.matchByText(matchQuery, { maxCount: 3 });
  if (wantSelfRef && studioCfg.autoSelfRefInImages !== false) {
    const uploadedSelf = typeof refImageStore.getSelfEntry === 'function' ? refImageStore.getSelfEntry() : null;
    if (uploadedSelf?.filePath) {
      const existing = matchedRefs.find((r) => r && (r.id === uploadedSelf.id || r.filePath === uploadedSelf.filePath));
      const pinnedSelf = {
        ...uploadedSelf,
        isSelf: true,
        matchedTags: existing?.matchedTags?.length ? existing.matchedTags : ['⭐本人主设'],
      };
      const rest = matchedRefs.filter((r) => r && r.id !== uploadedSelf.id && r.filePath !== uploadedSelf.filePath);
      matchedRefs = [pinnedSelf, ...rest].slice(0, 3);
    } else if (!matchedRefs.some((r) => r?.isSelf) && typeof resolveSelfAvatarPath === 'function') {
      const fallbackAvatar = String(resolveSelfAvatarPath() || '').trim();
      if (fallbackAvatar && fs.existsSync(fallbackAvatar)) {
        const pinnedDefault = {
          id: '__builtin_self_avatar__',
          name: '默认猫猫本人主设',
          category: 'character',
          isSelf: true,
          filePath: fallbackAvatar,
          matchedTags: ['⭐本人默认主设'],
          note: '未上传自定义主设图时默认沿用内置形象，人物外貌特征请严格以此图为准',
        };
        matchedRefs = [pinnedDefault, ...matchedRefs].slice(0, 3);
      }
    }
  }
  return matchedRefs;
}

const captionHint = '私聊可顺着话题自然接一句，群聊更克制，图表、证件照等实用图通常只发图。明确要配文就用 caption 一次，不套话，不另发消息或重复正文。要求只发图或补发时不传 caption，也不另调消息工具。要求评价时先实际看过成图再说，看不到就如实说明，不凭提示词猜画面，不重复发图。';
const codexHint = '仅当用户明确首选 Codex、GPT 或 GPT-Image 画图才传 model=codex，单独指定不降级。画面文字、风格、引用、否定和仅作备用都不算首选。Codex 不支持指定原生 1K/2K 或具体 GPT-Image 版本，有此要求先说明限制。';

// Use the same studio and references for the ordinary and reduced-budget prompts.
// A delivery-only turn must not open a new task or inspect the reference library.
export function buildWakeImagePrompt({
  studioCfg, hasStudioTool, effectiveNeedsImageGen, effectiveDeliveryOnly, providerActive,
  contextQuery, selfNameCandidates, refImageStore, agyDailySchedule, resolveSelfAvatarPath,
}) {
  const isFlowStudio = studioCfg.provider === 'flow';
  const isCodexStudio = studioCfg.provider === 'codex';
  const studioRouteHint = isFlowStudio
    ? 'Google Flow 默认 Nano Banana 2.1，仅在技术不可用且允许降级时由宿主自动切到 Codex。按 requestMessageId 对应的 model、resolution、aspect、fallback 执行，不沿用其他消息。未指定时只能在 Flow 内自主选择，日常 nb2.1，草图 nb2-lite，精细设计 nb3，默认 1K，原生 2K 用 nb3。明确指定模型或分辨率时默认不降级，禁止换模型时传 fallback=false。' + codexHint
      + '只传首选参数，用户明确说“先用 GPT，不行再用 NB3”也只调用一次，由宿主按原话执行备用顺序。只说不用 Flow 却没指定替代时先问清楚。成功时无需报引擎，失败后勿自行切换或重画。'
    : isCodexStudio
      ? '当前工作室使用 Codex。默认省略 model、resolution、fallback，画幅可用 aspect。未启用 Flow，用户要求 Flow、NB 模型或指定原生分辨率时请先说明限制，不擅自替换。' + codexHint
      : studioCfg.provider === 'agy-cli' ? codexHint : '';
  const proactiveImageHint = studioCfg.proactiveStrategy === 'contextual' ? '。聊到穿搭、自拍或适合配图的场景时，可主动调画图或自拍工具分享一张图（保持克制，不刷屏）' : '';
  let imageGenLine = '';
  let compactStudioHint = '';
  if (effectiveDeliveryOnly) {
    compactStudioHint = '成图补发qq_send_generated_image传requestMessageId，未送达用last-unsent，不传 caption，不另发，不重画。';
    imageGenLine = '【成图补发】仅用 qq_send_generated_image 投递当前会话中与原请求者绑定且仍有效的成图，传本次补发请求的 requestMessageId。本人明确要求补发工作室未发出的原图时，imagePath 填 last-unsent。不传 caption，不另调消息工具或附加正文，不要重新生图。若无匹配成图或被拦截，说明具体情况。\n\n';
  } else if (effectiveNeedsImageGen && studioCfg.provider === 'agy-native') {
    compactStudioHint = '用 generate_image 生图后调 qq_send_generated_image 传 requestMessageId。只图禁发文字，caption 限一次。';
    imageGenLine = `【AI 画图与改图（AGY 原生生图）】画图、自拍或二创优先用同步 \`generate_image\`，命中本地参考图时必须在 \`ImagePaths: [...]\` 传对应路径，画自己时外貌以「⭐本人」参考图为准，勿照抄冲突的角色卡。异步可用 \`invoke_subagent(TypeName="image-generator")\`。需自检或评价时先用 qq_send_generated_image 传 previewOnly=true，仅预览、不发送。确认成图后必须调用 \`qq_send_generated_image(key, imagePath, token, requestMessageId, caption?, replyToMessageId?)\` 实际发出一次，绝对不能只口头回复“画好了”而不发图。requestMessageId 取本次请求的消息 ID${proactiveImageHint}。${captionHint}\n\n`;
  } else if (effectiveNeedsImageGen && hasStudioTool) {
    compactStudioHint = isFlowStudio
      ? 'qq_codex_generate_image传requestMessageId。仅点名首选Codex/GPT用model=codex，指定不降级，按原话兜底。Flow用nb2.1，resolution 2K用nb3。只图禁发文字，caption限一次。审核拦截或结果不明不重试。'
      : isCodexStudio
        ? 'qq_codex_generate_image传requestMessageId。Codex默认不传模型和分辨率。只图禁发文字，caption限一次。审核拦截或结果不明不重试。'
        : 'qq_codex_generate_image 生成并发送，传 requestMessageId。只图禁发文字，caption 限一次。审核拦截或结果不明不重试。';
    imageGenLine = `【AI 画图与改图】画图或参考图二创直接调用 qq_codex_generate_image(key, prompt, token, requestMessageId, caption?, referenceMessageIds?, aspect?, model?, resolution?, fallback?, replyToMessageId?)，一步生成并发出，宿主自动附带工作室参考图。只调用一次，不另调 qq_send_generated_image${proactiveImageHint}。requestMessageId 传本次指令的消息 ID。QQ 同条消息附图并明确要求改图时，referenceMessageIds 可用同一 ID。分开发时勿用参考图或引用的 ID 代替指令 ID。${studioRouteHint}${captionHint}安全审核拦截或结果不明时明确告知用户，不要重试或换工具。\n\n`;
  }
  const turnRefs = !providerActive && !effectiveDeliveryOnly && effectiveNeedsImageGen && imageGenLine
    ? matchWakeImageReferences({ studioCfg, contextQuery, selfNameCandidates, refImageStore, agyDailySchedule, resolveSelfAvatarPath })
    : [];
  const hint = turnRefs.length ? buildRefImagePromptHint(turnRefs, { provider: studioCfg.provider }) : '';
  return { imageGenLine, compactStudioHint, turnRefs, refImageLine: hint ? `${hint}\n\n` : '' };
}
