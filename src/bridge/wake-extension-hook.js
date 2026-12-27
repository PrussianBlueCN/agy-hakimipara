import { channelMessage } from '../channel-message.js';
import { createExtensionVoiceDeliveryTicket } from '../routes/route-guards.js';
import { ownerReplySource } from './reply-ticket.js';
import { mergeBuiltinHeartExtraPrompts } from '../memory/hakimi-heart-core.js';
import { isPrivateSessionKey } from '../platform-key.js';
import { capturePokeTrigger, executeControlledPokeBackV2 } from './wake-scheduler-helpers.js';
import { resolveQqPokeAction } from './qq-poke-dispatch.js';

// 向插件发送本轮快照，钩子选择跳过时在此完成受控动作，不再投递模型。
export async function runWakeExtensionHook(deps, {
  key, st, reason, retry, triggerSeqArg, pokeBatch, canWake, checkOwnerChat, isConversationBusyV2,
}) {
  const {
    cfg, sqliteMemory, ownerContext, companionState, extensionManager, isOwnerQqSessionKey, STATE_DIR = '',
    isSessionAllowedInCurrentMode, isGroupMutedNow, getSocialV2State, v2ToolEnabled, getBotForKey,
    captureSendGuard, botPermissions, saveSocialV2State, rollbackFactCheckAutoCooldown, log,
  } = deps;
  let replyDelivery;
  const trigger = reason === 'poke' ? capturePokeTrigger(st, retry?.triggerSeq || triggerSeqArg) : null;
  const recentUserText = (Array.isArray(st.unread) ? st.unread : []).filter(m => m && !m.isSelf).slice(-3)
    .map(m => String(m.plain || m.text || '').trim()).filter(Boolean).join('\n').slice(0, 300);
  const unified = sqliteMemory?.growth?.unified === true;
  const ownerWake = Boolean(typeof checkOwnerChat === 'function' && checkOwnerChat(key));
  const profile = !unified && ownerWake && isPrivateSessionKey(key) && cfg.socialV2?.memoryV2?.enabled !== false && !ownerContext?.isTargetKey?.(key)
    ? sqliteMemory?.growth?.snapshot?.(key, Date.now(), st.unread?.findLast(m => m && !m.isSelf)?.time) : null;
  let heartSnapshot = null;
  if (profile?.enabled && profile.linked) {
    const snap = companionState?.getSnapshot?.();
    const m = snap?.config?.moodEnabled === false ? null : snap?.mood;
    heartSnapshot = { ...profile, samples: m ? profile.samples : [], mood: m ? { name: m.label, v: m.valence, energy: m.arousal } : null,
      sleeping: Boolean(st.ownerProactive?.isSleeping || snap?.circadian?.phase === 'sleeping') };
  }
  const replySource = !retry && ownerWake && !ownerContext?.isTargetKey?.(key)
    ? ownerReplySource(key, st, isOwnerQqSessionKey?.(key)) : null;
  const livePort = Number(cfg?.consolePort || cfg?.port) || 3847;
  let voiceDelivery = null;
  if (key && !/^wechat:/i.test(String(key))) {
    try {
      const issued = createExtensionVoiceDeliveryTicket({ sessionKey: key, extensionId: 'wake_hook' });
      voiceDelivery = {
        callbackUrl: `http://127.0.0.1:${livePort}/api/socialV2/ext-deliver-voice`,
        deliveryTicket: issued.ticket,
        expiresAt: issued.expiresAt,
      };
    } catch {}
  }
  const wakeHook = await extensionManager.runHook('onBeforeWake', {
    sessionKey: key, reason, unreadCount: Array.isArray(st.unread) ? st.unread.length : 0,
    isOwnerSession: ownerWake, recentUserText,
    channelMessage: recentUserText ? channelMessage(key, recentUserText, 'recent') : null,
    ...(voiceDelivery ? { voiceDelivery } : {}),
  }, { heartSnapshot, replySource });
  if (replySource && typeof wakeHook?.replyDelivery === 'function') {
    replyDelivery = { source: replySource, deliver: wakeHook.replyDelivery };
  }
  if (wakeHook?.skip) {
    if (pokeBatch) {
      await resolveQqPokeAction(deps, pokeBatch, isConversationBusyV2, wakeHook);
      log(`[extensions] 扩展钩子跳过唤醒 ${key}（${reason}，合并群拍）`);
      return { skipped: true };
    }
    // 跳过模型唤醒和执行扩展动作是两个结果。失败保留未读，不自动重发或转交大模型。
    const requested = reason === 'poke' && wakeHook?.pokeBack === true;
    const canPokeBack = () => canWake() && isSessionAllowedInCurrentMode(key) && !isGroupMutedNow(key) && getSocialV2State(key) === st;
    const poked = requested && await executeControlledPokeBackV2({
      key, st, trigger, cfg, canPokeBack, v2ToolEnabled, getBotForKey, captureSendGuard, botPermissions, saveSocialV2State, log,
    });
    rollbackFactCheckAutoCooldown(key, reason);
    log(`[extensions] 扩展钩子跳过唤醒 ${key}（${reason}）${requested && !poked ? '，回戳未完成' : ''}`);
    return { skipped: true };
  }
  const extraPrompts = Array.isArray(wakeHook?.extraPrompts) ? wakeHook.extraPrompts : [];
  // The v4.9.10 JSON compatibility engine auto-creates a session on wake.
  // Only an existing, explicitly linked legacy profile may enter that path.
  const mergedExtra = !heartSnapshot
    ? extraPrompts.filter(p => p?.extensionId !== 'hakimi-heart').map(p => String(p?.text || '').trim()).filter(Boolean).join('\n\n').slice(0, 1200)
    : mergeBuiltinHeartExtraPrompts({ stateDir: STATE_DIR, log, key, ownerWake, isPrivate: isPrivateSessionKey(key), isTargetKey: Boolean(ownerContext?.isTargetKey?.(key)), reason, unreadCount: st.unread?.length || 0, recentUserText, heartSnapshot, extraPrompts });
  if (mergedExtra) st.pendingExtExtraPrompt = { text: mergedExtra, at: Date.now(), unified };
  return { replyDelivery };
}
