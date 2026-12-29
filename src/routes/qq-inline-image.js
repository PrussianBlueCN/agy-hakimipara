import { watchWakeMessages } from '../bridge/message-intake.js';
import { currentQqInlineImageRequest } from '../imagegen-guard.js';
import { detectRefImageMime } from '../ref-image-lib.js';
import { decodeReferenceImages } from '../studio-image.js';
import { imageRequestConversation } from './social-v2-wechat-file.js';

// Check the original object as well as the live conversation. A recall can
// replace its row while the image is downloaded, generated or in the QQ queue.
function watchInlineRequest(ctx, { key, canonicalKey, agentToken, requestId, checkRequest }) {
  const conversation = imageRequestConversation(ctx, canonicalKey);
  const inline = currentQqInlineImageRequest(conversation, requestId);
  const signal = inline && watchWakeMessages([inline]);
  function assertCurrent() {
    checkRequest?.();
    if (signal?.aborted || inline?.recalled) {
      throw Object.assign(new Error('改图请求已撤回，已停止后续处理。'),
        { code: 'image_request_recalled', retryable: false, status: 403, _notSentOverWs: true });
    }
    if (!inline || conversation !== imageRequestConversation(ctx, canonicalKey)
      || currentQqInlineImageRequest(conversation, requestId) !== inline || !ctx.agentTokenOk(key, agentToken)) {
      throw Object.assign(new Error('原改图请求已失效，已停止处理。'),
        { code: 'invalid_image_request_message', retryable: false, status: 403, _notSentOverWs: true });
    }
  }
  return { inline, assertCurrent };
}

export async function prepareImageReferences(ctx, { key, canonicalKey, platform, imageBody, request, agentToken, checkRequest }) {
  const requestId = String(imageBody.requestMessageId ?? '').trim();
  const sameId = platform !== 'wechat' && requestId && Array.isArray(imageBody.referenceMessageIds)
    && imageBody.referenceMessageIds.some(ref => String(ref).trim() === requestId);
  const { inline, assertCurrent } = sameId
    ? watchInlineRequest(ctx, { key, canonicalKey, agentToken, requestId, checkRequest })
    : { assertCurrent: checkRequest ?? (() => {}) };
  assertCurrent();
  const refBuffers = [];
  let inlineLoaded = false;
  for (const refId of request.referenceMessageIds) {
    // Never fall back to a matching sequence number or a cached photo for an inline edit.
    const own = sameId && refId === requestId;
    const mediaItems = own ? inline.media.filter(item => item?.kind === 'image') : ctx.findMessageMedia(canonicalKey, refId);
    if (!mediaItems.length) continue;
    const fetchedList = await ctx.fetchMediaData(mediaItems.slice(0, 2));
    const refs = decodeReferenceImages(fetchedList, 3 - refBuffers.length);
    if (own) inlineLoaded = refs.length > 0 && refs.every(ref => detectRefImageMime(ref.buffer));
    refBuffers.push(...refs);
    if (refBuffers.length >= 3) break;
  }
  if (sameId && !inlineLoaded) {
    throw Object.assign(new Error('无法读取本次改图消息里的图片，未提交生图。'),
      { code: 'image_reference_unavailable', retryable: false });
  }
  return { refBuffers, assertCurrent, beforeImageSend: sameId ? assertCurrent : checkRequest };
}
