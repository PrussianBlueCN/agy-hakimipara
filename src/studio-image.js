import { generateImageWithCodex } from './codex-imagegen.js';
import { DEFAULT_STUDIO_CONFIG, detectRefImageMime, generateImageViaComfyUi, generateImageViaOpenAiCompat } from './ref-image-lib.js';
import { FLOW_LABELS } from './flow-options.js';
import { generateImageWithFlow } from './flow-imagegen.js';
import { generateImageWithAgy } from './agy-imagegen.js';

// Leave room in the OneBot request for delivery after generation.
// All attempts in a single call share the same start time, including the Flow queue.
const STUDIO_BUDGET_MS = 135_000;

// Decode only as many attachments as still fit in this request, preserving message order.
export function decodeReferenceImages(items, remaining) {
  const refs = [];
  for (const item of items) {
    if (refs.length >= remaining) break;
    if (!item?.data) continue;
    refs.push({
      buffer: Buffer.from(item.data, 'base64'),
      mimeType: item.mimeType || 'image/jpeg',
    });
  }
  return refs;
}

async function runCodex(input, codex, timeoutMs, start, fallbackUsed) {
  // Pass only Codex options. Flow presets and provider credentials do not apply here.
  const { prompt, referenceImages, shape, transparent, outputDir, codexBin } = input;
  const { model: _model, resolution: _resolution, ...image } = await codex({
    prompt, referenceImages, shape, transparent, outputDir, codexBin, timeoutMs,
  });
  return { ...image, elapsedMs: Date.now() - start, imageProvider: 'codex', fallbackUsed,
    engineLabel: fallbackUsed ? 'Codex CLI（Google Flow 不可用，兜底）' : 'Codex CLI' };
}

async function runFlow(input, flow, timeoutMs, start, fallbackUsed) {
  const { prompt, referenceImages, shape, transparent, outputDir, model, resolution, socketPath } = input;
  const image = await flow({ prompt, referenceImages, shape, transparent, outputDir,
    model, resolution, socketPath, timeoutMs });
  const detail = image.model ? ' · ' + FLOW_LABELS[image.model] + ' · ' + image.resolution : '';
  return { ...image, elapsedMs: Date.now() - start, imageProvider: 'flow', fallbackUsed,
    engineLabel: 'Google Flow' + detail + (fallbackUsed ? '（Codex 不可用，兜底）' : '') };
}

// A second provider gets only the time remaining in the original request.
function remainingBudget(start, error) {
  const remaining = STUDIO_BUDGET_MS - Math.max(0, Date.now() - start);
  if (remaining < 1000) throw error;
  return remaining;
}

// The unused third position preserves existing callers that inject a fourth-argument Codex engine.
export async function generateFlowFirst(input, flow = generateImageWithFlow, _agy, codex = generateImageWithCodex) {
  const start = Date.now();
  try {
    return await runFlow(input, flow, 120_000, start, false);
  } catch (error) {
    // A timeout or a missing download may still have created a Flow asset.
    if (error?.code !== 'flow_unavailable' || (input.fallback !== undefined && input.fallback !== true)) throw error;
    const remaining = remainingBudget(start, error);
    input.onFallback?.('flow', 'codex', error.reason === 'quota' ? 'quota' : 'flow_unavailable');
    return runCodex(input, codex, remaining, start, true);
  }
}

// Only resolveStudioRequest can authorize a second engine from the current QQ
// message. A generic tool fallback flag is never permission to leave Codex.
export async function generateCodexFirst(input, codex = generateImageWithCodex, flow = generateImageWithFlow) {
  const start = Date.now();
  try {
    return await runCodex(input, codex, STUDIO_BUDGET_MS, start, false);
  } catch (error) {
    const target = input.flowFallback;
    // Auth and quota text in CLI output alone does not prove the image wasn't made.
    const unavailable = error?.code === 'codex_unavailable' || (error?.notSubmitted === true
      && ['codex_auth_required', 'codex_rate_limit'].includes(error.code));
    if (!unavailable || !target || target.fallback !== false || input.transparent) throw error;
    const remaining = remainingBudget(start, error);
    input.onFallback?.('codex', 'flow', error.code);
    const { model, resolution, shape } = target;
    // Direct calls, not recursive dispatch. If Flow also fails, stop here.
    return runFlow({ ...input, model, resolution, shape }, flow, Math.min(120_000, remaining), start, true);
  }
}

export async function generateAgyFirst(input, agy = generateImageWithAgy, codex = generateImageWithCodex, start = Date.now()) {
  const timeoutMs = Math.min(55_000, STUDIO_BUDGET_MS - (Date.now() - start));
  if (timeoutMs < 1000) throw new Error('生图总时限已到，未提交后续请求。');
  try {
    return { ...await agy({ ...input, timeoutMs }), imageProvider:'agy-cli', engineLabel: 'AGY CLI' };
  } catch (error) {
    if (error.code !== 'agy_unavailable' || input.fallback === false) throw error;
    const remaining = STUDIO_BUDGET_MS - (Date.now() - start);
    if (remaining < 1000) throw error;
    try {
      const image = await codex({ ...input, timeoutMs: remaining });
      return { ...image, elapsedMs: Date.now() - start, imageProvider:'codex', engineLabel: 'Codex CLI（' + error.message + '，兜底）' };
    } catch (fallback) {
      if (fallback.code === 'moderation_blocked' || fallback.code === 'outcome_unknown' || fallback.retryable === false) throw fallback;
      throw new Error(error.message + '，Codex 兜底失败：' + fallback.message, { cause: fallback });
    }
  }
}

// The original agy-native mode is handled directly by the chat agent.
export async function generateStudioImage(config, { referenceImages = [], ...options }) {
  const references = referenceImages.slice(0, 3).map(item => {
    const buffer = Buffer.isBuffer(item) ? item : item?.buffer;
    const mimeType = detectRefImageMime(buffer);
    if (!mimeType) throw new Error('参考图无效，请使用 PNG、JPG 或 WebP。未发起生图。');
    return { buffer, mimeType, label: item.label, note: item.note };
  });
  const input = { ...options, referenceImages: references };
  switch (config?.provider) {
    case 'flow':
      return generateFlowFirst(input);
    case 'agy-cli':
      return generateAgyFirst(input);
    case 'codex':
      return generateCodexFirst(input);
    case 'openai-compat':
      if (!config.apiBaseUrl || !config.apiKey) throw new Error('请先保存 OpenAI 兼容接口地址和密钥。');
      return { ...await generateImageViaOpenAiCompat({
        ...input, baseUrl: config.apiBaseUrl, authToken: config.apiKey,
        model: config.model || DEFAULT_STUDIO_CONFIG.model, timeoutMs: 90_000,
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
