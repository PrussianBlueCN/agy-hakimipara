import path from 'node:path';
import { QuotaRouting } from '../quota-routing.js';
import { AgyApiClient, resolveEffectiveContextGuard } from '../agy-client.js';
import { createAgySessionResolvers } from './lifecycle-and-whale-wiring.js';

// The bridge builds these services in stages. Read the active mode, prompt and
// role lazily at a channel switch so a queued turn sees the current context.
export function createRoutedChatClient({
  cfg, ROOT, STATE_DIR, startupBotAgyHome, log, rememberProtectedCredential,
  getMode, findSocialV2StateReadOnly, buildCarryoverDigestV2, currentRoleHintV2,
  formatInitialPromptV2, runtimeMetrics, reverse, learnerSessions,
  getSlangLearnerSessionId, getSocialV2State, biliRuntime, getBiliSessionToken, isGroupSessionKey,
}) {
  return new AgyApiClient({
    quotaRouting: new QuotaRouting({
      dir: STATE_DIR, config: cfg.agy?.quotaRouting, log, protect: rememberProtectedCredential,
      envKey: process.env.GEMINI_API_KEY || '',
    }),
    routeContext: key => {
      if (!key || getMode() !== 'reserved2') return '';
      const st = findSocialV2StateReadOnly(key);
      if (!st) return '';
      const guard = resolveEffectiveContextGuard(cfg.agy?.contextGuard, key);
      const history = buildCarryoverDigestV2(st, guard.carryoverMessages ?? 14);
      return ['', '【切换推理通道，以下仅供衔接上下文，请勿重复执行已完成操作】',
        currentRoleHintV2(key), formatInitialPromptV2(key), history].join('\n');
    },
    backendMode: cfg.agy?.backendMode || 'auto',
    performance: cfg.agy?.performance,
    recordPerformance: (...args) => runtimeMetrics.recordPerformance(...args),
    binaryPath: cfg.agy.binaryPath,
    dataDir: ROOT,
    botAgyHome: startupBotAgyHome,
    workspaceDir: cfg.agy.workspaceDir,
    stateFile: path.join(STATE_DIR, 'agy-sessions.json'),
    defaultModel: cfg.agy.model,
    defaultEffort: cfg.agy.effort,
    turnTimeoutMs: cfg.agy.turnTimeoutMs,
    maxThinkingMs: cfg.agy.maxThinkingMs,
    maxThinkingChars: cfg.agy.maxThinkingChars,
    toolStallTimeoutMs: cfg.agy.toolStallTimeoutMs,
    toolStallSlowTimeoutMs: cfg.agy.toolStallSlowTimeoutMs,
    warmIdleTtlMs: cfg.agy.warmIdleTtlMs,
    maxConcurrentTurns: cfg.agy?.maxConcurrentTurns ?? 2,
    contextGuard: cfg.agy.contextGuard,
    externalApi: cfg.agy?.externalApi,
    log,
    ...createAgySessionResolvers({
      reverse, learnerSessions, getSlangLearnerSessionId,
      findSocialV2StateReadOnly, getSocialV2State,
      biliRuntime, getBiliSessionToken,
      isGroupSessionKey, getCfg: () => cfg,
    }),
  });
}
