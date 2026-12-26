// Match structured provider errors and the final CLI message, never the submitted prompt.
export function isImageModeration(text) {
  const message = String(text || '');
  return /moderation_blocked|image_safety|responsible_ai_violation|content_policy_violation|PROHIBITED_CONTENT/i.test(message)
    || /(?:blockReason|finishReason)\\?["']?\s*:\s*\\?["']?SAFETY/i.test(message)
    || /(?:blocked|rejected|filtered|violat\w*).{0,45}(?:safety|moderation|content polic)/i.test(message)
    || /(?:safety|content polic|policy violation).{0,40}(?:block|reject|violat|filter)/i.test(message)
    || /(?:安全系统|安全审核|安全策略|内容审核|内容安全|安全过滤).{0,16}(?:拦截|拒绝|未通过|阻止|禁止|限制|过滤)/.test(message)
    || /(?:违反|未通过|触发).{0,12}(?:内容政策|安全|审核)/.test(message);
}

export function moderationError(engine) {
  return Object.assign(new Error(engine + ' 生图请求被安全审核拦截，已停止，不要重试或切换引擎。'), {
    code: 'moderation_blocked', retryable: false,
  });
}
