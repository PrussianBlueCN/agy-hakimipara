export const imageLimitDefaults = Object.freeze({
  maxImagesPerMinute: 0,
  maxImagesPerHour: 0,
  ownerMaxImagesPerMinute: null,
  ownerMaxImagesPerHour: null,
});

export function validImageLimit(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export class ImageRateLimitError extends Error {
  constructor(period, limit, retryAfterSeconds) {
    super(`生图和网图共用发送额度（每${period}最多 ${limit} 张），请在 ${retryAfterSeconds} 秒后重试。`);
    this.retryAfterSeconds = retryAfterSeconds;
    this._notSentOverWs = true;
  }
}

// A null owner limit inherits the session setting. An explicit zero overrides it.
export function resolveImageSendLimits(send = {}, owner = false) {
  const limit = (key, override) => owner && validImageLimit(override) ? override
    : validImageLimit(send[key]) ? send[key] : imageLimitDefaults[key];
  return {
    minute: limit('maxImagesPerMinute', send.ownerMaxImagesPerMinute),
    hour: limit('maxImagesPerHour', send.ownerMaxImagesPerHour),
  };
}

// Success times are chronological. If limits were lowered, more than one
// entry may need to expire. Both sliding windows must be clear before retry.
export function checkImageRateLimit(times, send = {}, owner = false, now = Date.now()) {
  const { minute, hour } = resolveImageSendLimits(send, owner);
  const wait = (count, windowMs) => count && times.length >= count
    ? times[times.length - count] + windowMs - now : 0;
  const minWait = wait(minute, 60_000);
  const hourWait = wait(hour, 3_600_000);
  const seconds = Math.ceil(Math.max(minWait, hourWait) / 1000);
  if (seconds > 0) {
    const hourly = hourWait > minWait;
    throw new ImageRateLimitError(hourly ? '小时' : '分钟', hourly ? hour : minute, seconds);
  }
}
