import { parsePlatformKey } from '../platform-key.js';
import { captureQqVideoSend, checkQqVideoTurn } from './qq-video-turn.js';

// Apply once at the shared HTTP boundary, before the native and external tools
// reach the fetcher or the OneBot sender. Keep all existing route checks.
export async function authorizeVideoRoute(ctx, req, url, helpers) {
  const extract = req.method === 'POST' && url.pathname === '/api/socialV2/extract-and-send-video';
  const digest = req.method === 'POST' && url.pathname === '/api/socialV2/send-bili-digest-forward';
  const read = req.method === 'GET' && url.pathname === '/api/bili/agent/video';
  if (!extract && !digest && !read) return helpers;
  const body = read ? null : (await helpers.readBody()) || {};
  const next = read ? helpers : { ...helpers, readBody: async () => body };
  const token = String(req.headers?.['x-agent-token'] ?? body?.token ?? '').trim();
  if (read && !token) return helpers; // The console and desktop have their own authorization.
  const blocked = error => {
    helpers.sendJson({ ok: false, error, code: 'qq_video_request_required' }, 403);
    return null;
  };
  const ident = ctx.resolveAgentTokenIdentity?.(token);
  if (!ident?.valid) return blocked('当前会话身份无效。');
  const chat = parsePlatformKey(ident.key);
  if (chat?.platform === 'wechat' || (!chat && read && ident.kind?.startsWith('bili-'))) return next;
  if (!chat) return blocked('无法确定当前 QQ 会话。');
  if (!read) {
    const requested = parsePlatformKey(body.key);
    if (!requested || requested.platform === 'wechat' || requested.bareKey !== chat.bareKey) {
      return blocked('视频请求与当前会话不匹配。');
    }
    if (digest && String(body.taskId || '').trim()) return next; // Poll only. The endpoint checks task ownership.
  }
  const st = ctx.socialV2?.conversations?.get(ident.key);
  const target = read
    ? url.searchParams.get('target') || url.searchParams.get('bvid') || url.searchParams.get('url')
    : (extract ? body.url ?? body.videoUrl : body.target ?? body.url ?? body.bvid);
  const page = read ? url.searchParams.get('page') : 0;
  const send = extract ? body.sendToChat === true : digest && (body.includeVideo === true || body.videoOnly === true);
  if (digest && body.videoOnly === true && body.includeVideo !== undefined && body.includeVideo !== true) {
    return blocked('仅补发原视频与不附视频的要求冲突，未发送。');
  }
  if (!checkQqVideoTurn(st, { key: ident.key, target, page, send })) {
    return blocked(send
      ? '本轮没有针对该链接的明确回传请求。请勿重试或换工具发送原视频。'
      : '当前没有针对该链接的观看请求。群聊请点名并说明要看什么。');
  }
  if (read) return next;
  const normalized = extract ? { ...body, sendToChat: send } : { ...body, includeVideo: send };
  const guard = captureQqVideoSend(st, { key: ident.key, target, page, send });
  const videoSendGuard = () => {
    if (ctx.socialV2?.conversations?.get(ident.key) !== st || !guard?.()) {
      const error = new Error('本轮视频请求已撤回或过期，取消发送。');
      error._notSentOverWs = true;
      throw error;
    }
  };
  return { ...next, readBody: async () => normalized, videoSendGuard };
}
