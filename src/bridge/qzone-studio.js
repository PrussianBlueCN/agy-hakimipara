import fs from 'node:fs';
import path from 'node:path';
import { resolveStudioRequest } from '../flow-options.js';
import { isAllowedQzoneImagePath } from '../qzone-client.js';
import { normalizeStudioConfig } from '../ref-image-lib.js';
import { generateStudioImage } from '../studio-image.js';

function selfReferences(store) {
  try {
    const self = typeof store?.getSelfEntry === 'function'
      ? store.getSelfEntry()
      : store?.list?.().find(item => item?.isSelf && item.enabled !== false && !item.missing);
    if (!self?.id || self.enabled === false || self.missing) return [];
    const file = store.readFileBuffer?.(self.id);
    return file?.buffer
      ? [{ buffer: file.buffer, mimeType: file.mimeType || 'image/png', label: self.name, note: self.note }]
      : [];
  } catch {
    // A deleted self portrait should never cause a different person's image to be attached.
    return [];
  }
}

export function createQzoneImageResolver({
  ROOT, getCfg, refImageStore, resolveSelfAvatarPath, pickGalleryQzoneImage, log,
}, generateImage = generateStudioImage) {
  return async function resolveDynamicQzoneImages({
    qCfg, content = '', imagePrompt = '', forceDynamic = false, slot = {}, studioText = '', roleName = '',
  } = {}) {
    const cfg = getCfg();
    // A stale post request (including an explicit prompt) cannot re-enable the account.
    if (cfg?.qzone?.enabled !== true || qCfg?.enabled === false) return [];
    const post = qCfg ?? cfg.qzone;
    const mode = forceDynamic ? 'dynamic'
      : String(post.postImageMode || (post.linkStudioSelfie === false ? 'none' : 'dynamic')).toLowerCase();
    if (mode === 'none') return [];
    if (mode === 'selfie') {
      try {
        const selfie = resolveSelfAvatarPath?.();
        if (selfie && fs.existsSync(selfie)) return [selfie];
      } catch {}
      return [];
    }
    if (mode === 'gallery') {
      const picked = pickGalleryQzoneImage({ content, slot, roleName });
      return picked ? [picked] : [];
    }
    if (mode !== 'dynamic') return [];

    const guard = refImageStore?.imagegenGuard;
    let reservation;
    try {
      const studio = normalizeStudioConfig(refImageStore?.getStudioConfig?.({ maskSecret: false }) ?? cfg.studioImage);
      const prompt = [
        imagePrompt || '日常朋友圈生活照，契合说说内容：「' + String(content || '').slice(0, 100) + '」',
        slot?.scene ? '场景：' + slot.scene : '',
        slot?.mood ? '氛围情绪：' + slot.mood : '',
        studioText ? '人物外观参考：' + studioText.slice(0, 100) : '',
        '自然构图，高质量无水印，无文字气泡。',
      ].filter(Boolean).join('，');
      // A caption is not a QQ model-selection instruction. Use the studio's default request.
      const { options } = resolveStudioRequest({}, { provider: studio.provider, promptText: prompt });
      const quota = guard?.reserve?.({ sessionKey: 'qzone:post' });
      if (quota && !quota.allowed) {
        log?.('[qzone] 工作室限额或白名单禁止本次动态配图。');
        return [];
      }
      reservation = quota?.reservation;
      const result = await generateImage(studio, {
        ...options, prompt, agyConfig: cfg.agy, dataDir: ROOT,
        referenceImages: studio.autoSelfRefInImages ? selfReferences(refImageStore) : [],
        outputDir: path.join(ROOT, 'cat-workspace', 'codex-out'),
      });
      if (!isAllowedQzoneImagePath(result?.outputPath, { rootDir: ROOT })) {
        throw Object.assign(new Error('未获得可发布的图片'), { code: 'outcome_unknown' });
      }
      if (getCfg()?.qzone?.enabled !== true) return [];
      log?.('[qzone] 已按说说文案动态生成配图。');
      return [result.outputPath];
    } catch (error) {
      if (reservation) guard.rollback?.(reservation);
      // Only the studio can decide whether another provider is safe to try.
      const reason = error?.code === 'moderation_blocked' ? '审核拦截'
        : error?.code === 'outcome_unknown' ? '结果未确认' : '生成失败';
      log?.('[qzone] 动态配图' + reason + '，停止配图。');
      return [];
    }
  };
}
