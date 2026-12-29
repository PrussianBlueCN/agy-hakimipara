import { handleGlobalHelpCommand, resolveHeartCommand } from '../command-hub.js';
import { parsePlatformKey } from '../platform-key.js';
import { parseCqCodeToSegments } from '../onebot-client.js';
import { hasOnlyTextSegments } from './incoming-preprocess.js';

const groupHeartActions = new Set(['状态', '本群开启', '开启', '暂停', '撤销', '停用', '恢复', '清空']);
const heartActionsWithItem = new Set(['撤销', '停用', '恢复', '清空', '完成', '放下', '免打扰']);

// OneBot forwards message_sent echoes to the chat pipeline too. Their user_id
// can name the recipient, so never count them as that person's own words.
export function matchesIncomingSender(kind, id, event, { incomingChannel, key }) {
  const target = parsePlatformKey(key);
  const idText = v => typeof v === 'string' || Number.isSafeInteger(v) ? String(v) : '';
  const user = idText(event.user_id);
  if (!user || !target || target.platform !== incomingChannel || target.kind !== kind || target.id !== idText(id)
    || (kind === 'private' ? user : idText(event.group_id)) !== target.id
    || (event._channel != null && event._channel !== incomingChannel)
    || (event.post_type != null && event.post_type !== 'message')
    || (event.message_type != null && event.message_type !== kind)
    || (event.sender?.user_id != null && idText(event.sender.user_id) !== user)
    || event.anonymous || user === idText(event.self_id)) return false;
  return incomingChannel !== 'qq' || (/^[1-9]\d*$/.test(user) && /^[1-9]\d*$/.test(idText(event.self_id))
    && (kind !== 'group' || event.sub_type == null || event.sub_type === 'normal'));
}

function isOwnerHeartInput(kind, id, event, cfg, prep) {
  // QQ's generic isOwner also includes delegated admins. Only the primary
  // owner may read, authorize or erase a profile, including a group one.
  if (!prep.isOwner || !matchesIncomingSender(kind, id, event, prep)) return false;
  if (prep.incomingChannel === 'qq' && (String(event.user_id) !== String(cfg.ownerQQ ?? '').trim()
    || event.post_type !== 'message' || event.message_type !== kind)) return false;
  const segments = kind === 'private' && typeof event.message === 'string'
    ? parseCqCodeToSegments(event.message) : event.message;
  return hasOnlyTextSegments(segments)
    && segments.map(seg => seg.data.text).join('').trim() === prep.plainContent.trim();
}

// A denied command is consumed too: never forward private control text to plugins or the model.
export async function handleBuiltinCommands({
  plainContent, cfg, extensionManager, kind, id, key, isOwner, event, ownerContext,
  sqliteMemory, sendToQQ, appendActivity, incomingChannel, remoteTaskRunner, receivedAt,
  ticket, isSessionAllowedInCurrentMode,
}) {
  const globalHelpRes = handleGlobalHelpCommand(plainContent, { cfg, extensionManager, kind, sessionKey: key, isOwner });
  if (globalHelpRes?.handled) {
    if (globalHelpRes.reply) {
      const remoteHint = incomingChannel === 'qq' && /^\/help(?:\s+简版)?$/i.test(plainContent.trim())
        && remoteTaskRunner?.isAuthorizedAdmin?.({ userId: event.user_id, channel: 'qq', cfg });
      await sendToQQ(key, globalHelpRes.reply + (remoteHint ? '\n/agyhelp  远程派活指令速查' : ''));
    }
    appendActivity?.(`${key} [help] 0-Token 全局命令总览：${plainContent.slice(0, 40)}`);
    return true;
  }

  const heart = resolveHeartCommand(plainContent, extensionManager);
  if (heart) {
    if (!ticket || ticket.recalled || ticket.staleQuote || !event || !isSessionAllowedInCurrentMode?.(key)
      || ownerContext?.isTargetKey?.(key)
      || !isOwnerHeartInput(kind, id, event, cfg, { isOwner, incomingChannel, key, plainContent })) return true;
    const [, action = '状态', item = '', extra] = heart.split(/\s+/, 4);
    let reply;
    if (kind === 'group' && !groupHeartActions.has(action)) {
      reply = '群里只能管理本群成长档案。私聊功能和全局设置请在主人私聊中使用。';
    } else if (kind === 'private' && action === '本群开启') {
      reply = '请在要开启的群里发送 /心 本群开启。';
    } else if (extra || (item && !heartActionsWithItem.has(action))) {
      reply = '指令参数过多，请一次只操作当前会话的一项内容。';
    } else if (action === '清空' && item !== '确认') {
      reply = '仅清空当前会话的成长档案，请发送 /心 清空 确认。';
    } else if (cfg.socialV2?.memoryV2?.enabled === false && !['暂停', '断开', '清空', '关闭主动'].includes(action)) {
      reply = '请先开启长期记忆。';
    } else {
      reply = sqliteMemory?.growth?.command?.(key, action, item, receivedAt);
    }
    await sendToQQ(key, reply || '成长模块暂不可用。');
    return true;
  }
  return false;
}
