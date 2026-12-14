import { generateImageWithCodex } from './codex-imagegen.js';
import { detectRefImageMime, generateImageViaComfyUi, generateImageViaOpenAiCompat } from './ref-image-lib.js';

// Only the selected engine may receive the prompt and images. AGY native is
// invoked by the chat agent and has no direct generation endpoint here.
export async function generateStudioImage(config, { referenceImages = [], ...options }) {
  const references = referenceImages.slice(0, 3).map(item => {
    const buffer = Buffer.isBuffer(item) ? item : item?.buffer;
    const mimeType = detectRefImageMime(buffer);
    if (!mimeType) throw new Error('参考图无效，请使用 PNG、JPG 或 WebP。未发起生图。');
    return { buffer, mimeType, label: item.label, note: item.note };
  });
  const input = { ...options, referenceImages: references };
  switch (config?.provider) {
    case 'codex':
      return { ...await generateImageWithCodex({ ...input, timeoutMs: 135_000 }), engineLabel: 'Codex CLI' };
    case 'openai-compat':
      if (!config.apiBaseUrl || !config.apiKey) throw new Error('请先保存 OpenAI 兼容接口地址和密钥。');
      return { ...await generateImageViaOpenAiCompat({
        ...input, baseUrl: config.apiBaseUrl, authToken: config.apiKey,
        model: config.model || 'gpt-image-1', timeoutMs: 90_000,
      }), engineLabel: 'OpenAI 兼容接口' };
    case 'comfyui':
      if (!config.comfyuiBaseUrl) throw new Error('请先设置本地 ComfyUI 地址。');
      if (references.length && !/\{\{REF_IMAGE\}\}|"LoadImage"/.test(config.comfyuiWorkflowJson || '')) {
        throw new Error('请先保存带 LoadImage 节点或 {{REF_IMAGE}} 的 ComfyUI 工作流。默认工作流只支持文生图。');
      }
      return { ...await generateImageViaComfyUi({
        ...input, baseUrl: config.comfyuiBaseUrl, checkpoint: config.comfyuiCheckpoint || '',
        negativePrompt: config.comfyuiNegativePrompt, steps: config.comfyuiSteps, cfg: config.comfyuiCfg,
        workflowJson: config.comfyuiWorkflowJson || '', timeoutMs: 180_000,
      }), engineLabel: '本地 ComfyUI' };
    default:
      throw new Error('AGY 原生生图需要在聊天中调用。控制台试画和提取服饰请先选择并保存其他接口。');
  }
}
