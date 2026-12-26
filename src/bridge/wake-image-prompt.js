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

// Use the same studio and references for the ordinary and reduced-budget prompts.
// A delivery-only turn must not open a new task or inspect the reference library.
export function buildWakeImagePrompt({
  studioCfg, hasStudioTool, effectiveNeedsImageGen, effectiveDeliveryOnly, providerActive,
  contextQuery, selfNameCandidates, refImageStore, agyDailySchedule, resolveSelfAvatarPath,
}) {
  const isFlowStudio = studioCfg.provider === 'flow';
  const studioRouteHint = isFlowStudio
    ? 'Google Flow 默认 Nano Banana 2.1，技术故障由宿主按需切到 AGY CLI 和 Codex。传本次请求的 requestMessageId，服从用户指定的 model、resolution、aspect、fallback，不沿用其他消息。未指定可自主选择：日常 nb2.1，草图 nb2-lite，写实或精细设计 nb3。默认 1K，要求原生 2K 或适合高清细节时用 nb3 + 2K。明确指定模型或分辨率时默认不降级，禁止换模型时传 fallback=false。'
    : '';
  const proactiveImageHint = studioCfg.proactiveStrategy === 'contextual' ? '。聊到穿搭、自拍或适合配图的场景时，可主动调画图或自拍工具分享一张图（保持克制，不刷屏）' : '';
  let imageGenLine = '';
  if (effectiveDeliveryOnly) {
    imageGenLine = '【成图补发】本轮仅放行投递当前会话中与原请求者绑定且仍在有效期内的近期成图（qq_send_generated_image）；若无匹配成图任务或被拦截，请告知用户具体情况，不要重新生图。\n\n';
  } else if (effectiveNeedsImageGen && studioCfg.provider === 'agy-native') {
    imageGenLine = `【AI 画图与改图（AGY 原生生图）】当有人让你画图、发自拍或参考图片二创时：若当前环境提供同步 \`generate_image\` 工具请优先同步生图（命中下方本地参考图时**必须**在 \`ImagePaths: [...]\` 参数中传入对应本地路径；画自己时外貌严格以「⭐本人」参考图为准，勿照抄冲突的角色卡外貌文字）；若使用 \`invoke_subagent(TypeName="image-generator")\` 异步生图，可先调 \`qq_send_message\` 回一句简短等待（如“稍等我画一下～”），若需要先自检，可调用 qq_send_generated_image 并传 previewOnly=true，仅预览、不发送。**确认成图后必须调用 \`qq_send_generated_image(key, imagePath, token, replyToMessageId?)\` 把图实际发到 QQ，绝对不能只口头回复“画好了”而不发图！**${proactiveImageHint}。\n\n`;
  } else if (hasStudioTool) {
    imageGenLine = `【AI 画图与改图】当有人让你用画图/生图，或参考群内某张图改图/二创时，直接调用 qq_codex_generate_image(key, prompt, token, referenceMessageIds?, aspect?, model?, resolution?, requestMessageId?, fallback?, replyToMessageId?) 即可一步生成并发出（宿主会自动挂载生图工作室参考图，无需再调 qq_send_generated_image）${proactiveImageHint}。${studioRouteHint}只调用一次，安全审核拦截或结果不明时明确告知用户，不要重试或换工具。\n\n`;
  }
  const compactStudioHint = hasStudioTool && isFlowStudio
    ? '用 qq_codex_generate_image，传 requestMessageId。按请求选 model、resolution，默认 nb2.1 1K，2K 用 nb3，指定时不降级。审核拦截或结果不明不重试。'
    : '';
  const turnRefs = !providerActive && effectiveNeedsImageGen && imageGenLine
    ? matchWakeImageReferences({ studioCfg, contextQuery, selfNameCandidates, refImageStore, agyDailySchedule, resolveSelfAvatarPath })
    : [];
  const hint = turnRefs.length ? buildRefImagePromptHint(turnRefs, { provider: studioCfg.provider }) : '';
  return { imageGenLine, compactStudioHint, turnRefs, refImageLine: hint ? `${hint}\n\n` : '' };
}
