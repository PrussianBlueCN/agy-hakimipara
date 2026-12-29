import { runWishLow } from '../agy/wish-low.js';

// One dedicated, tool-free subscription turn. Never inherit the current QQ
// conversation, its permissions, a per-task model or an external API route.
export function createOwnerWishRuntime({ cfg, dataDir, socialV2, ownerContext, allowed, busy, run = runWishLow }) {
  const enabled = key => {
    const owner = String(cfg.ownerQQ ?? '').trim();
    const channel = String(cfg.agy?.backendMode || 'auto').toLowerCase();
    return /^[1-9]\d{4,23}$/.test(owner) && key === 'qq:private:' + owner
      && cfg.socialV2?.enabled !== false && cfg.socialV2?.memoryV2?.enabled !== false
      && !socialV2.paused && !ownerContext?.isTargetKey?.(key) && !ownerContext?.isTargetKey?.(key.slice(3))
      && (channel === 'auto' || channel === 'agy-cli') && cfg.agy?.quotaRouting?.policy !== 'api-only'
      && allowed(key) === true;
  };
  return {
    enabled,
    busy(key) {
      const st = socialV2.conversations.get(key) || socialV2.conversations.get(key.slice(3));
      return !!st && (!!st.unread?.length || !!st.ownerProactive?.pendingProactiveTurn || busy(key, st));
    },
    run({ scope, prompt, signal }) {
      if (signal?.aborted || !enabled(scope)) return '';
      return run({ prompt, agyConfig: cfg.agy, dataDir, signal });
    },
  };
}
