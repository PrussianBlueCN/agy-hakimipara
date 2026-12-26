import { extractForwardIds } from '../forward.js';
import { parseCqCodeToSegments } from '../onebot-client.js';
import { parsePlatformKey } from '../platform-key.js';
import { parseRemoteTaskCommand } from '../remote-task/command-and-prompt.js';

const idText = value => (typeof value === 'string' || Number.isSafeInteger(value)) ? String(value).trim() : '';

// Only the OneBot envelope and the sender's top-level text can issue a QQ
// command. The rendered chat view can also contain names, quotes and ASR.
function qqTaskInput({ kind, id, event, prep, cfg }) {
  const target = parsePlatformKey(prep.key);
  const self = idText(event.self_id);
  const user = idText(event.user_id);
  const messageId = idText(event.message_id ?? event.msg_id);
  if (target?.platform !== 'qq' || target.kind !== kind || target.id !== idText(id)
    || event.post_type !== 'message' || event.message_type !== kind || event.anonymous
    || (event._channel != null && event._channel !== 'qq')
    || (kind === 'group' && event.sub_type != null && event.sub_type !== 'normal')
    || !/^[1-9]\d*$/.test(self) || !/^[1-9]\d*$/.test(user) || self === user
    || (event.sender?.user_id != null && idText(event.sender.user_id) !== user)
    || (kind === 'group' ? idText(event.group_id) : user) !== target.id
    || !messageId || (prep.messageRef && idText(prep.messageRef) !== messageId)) return null;

  const segments = typeof event.message === 'string' ? parseCqCodeToSegments(event.message) : event.message;
  if (!Array.isArray(segments)) return null;
  let replyId = '';
  let lastWasText = false;
  const blocks = [];
  for (const segment of segments) {
    const data = segment?.data;
    if (segment?.type === 'at' && idText(data?.qq) !== self) return null;
    if (segment?.type === 'reply') {
      if (replyId || !idText(data?.id)) return null;
      if ([data.qq, data.user_id].some(author => author != null && idText(author) !== self)) return null;
      replyId = idText(data.id);
    }
    if (segment?.type === 'text') {
      if (typeof data?.text !== 'string') return null;
      if (lastWasText) blocks[blocks.length - 1] += data.text;
      else blocks.push(data.text);
    }
    lastWasText = segment?.type === 'text';
  }
  if (prep.quotedMessageId != null && idText(prep.quotedMessageId) !== replyId) return null;
  // A recent bot message may no longer be retrievable. The runner alone
  // verifies that a reply ID belongs to a task in this user's current chat.
  if (replyId && prep.quotedMetaList?.some(q => (q?.messageId != null && idText(q.messageId) !== replyId)
    || (q?.userId != null && idText(q.userId) !== self))) return null;
  const text = blocks.join(' ').trim();
  if (!text || text.startsWith('@')) return null;
  const command = /^[\/#!！]/u.test(text) && parseRemoteTaskCommand(text);
  if (!command && (!replyId || /^[\/#!！.。]/u.test(text))) return null;
  // Do not manufacture a command by removing a non-text segment from its prefix.
  if (command && blocks.length > 1 && !parseRemoteTaskCommand(blocks.find(b => b.trim()))) return null;
  return {
    plainContent: text, quotedMessageId: replyId || null, segments,
    isOwner: prep.isOwner === true && user === idText(cfg?.ownerQQ),
  };
}

function remoteInput(context) {
  const { event, prep } = context;
  if (prep.incomingChannel === 'qq') return qqTaskInput(context);
  if (prep.incomingChannel === 'wechat' && (event._channel == null || event._channel === 'wechat')
    && parsePlatformKey(prep.key)?.platform === 'wechat') {
    return { plainContent: prep.plainContent, quotedMessageId: prep.quotedMessageId ?? null,
      isOwner: prep.isOwner, segments: event.message };
  }
  // Legacy callers without a transport may probe routing, never dispatch.
  if (prep.incomingChannel == null) {
    return { plainContent: '', quotedMessageId: null, isOwner: false, segments: event.message };
  }
  return null;
}

// Remote tasks and join requests have first refusal before ordinary slash commands.
export function createPriorityCommands({ remoteTaskRunner, joinRequestManager, handleAdminSlashCommand }) {
  return async function handlePriorityCommands({ kind, id, event, cfg, prep }) {
    const { key, incomingChannel, plainContent, isOwner, roleState, quotedForwardIds,
      quoteTargetIsSelf, mediaList } = prep;
    const input = remoteTaskRunner && remoteInput({ kind, id, event, cfg, prep });
    if (input) {
      const allForwardIdsPre = [...new Set([...extractForwardIds(input.segments), ...(quotedForwardIds || [])])];
      const hasReplySeg = Array.isArray(input.segments) && input.segments.some((s) => s?.type === 'reply' && s?.data?.id != null);
      const quotedNonOwner = Boolean(hasReplySeg && !quoteTargetIsSelf && kind === 'group');
      const rtRes = await remoteTaskRunner.tryHandleIncomingMessage({
        key,
        kind,
        incomingChannel,
        userId: event.user_id,
        plainContent: input.plainContent,
        isOwner: input.isOwner,
        forwardIds: allForwardIdsPre,
        quotedNonOwner,
        quotedMessageId: input.quotedMessageId,
        hasMedia: Array.isArray(mediaList) && mediaList.length > 0,
        cfg,
      });
      if (rtRes?.handled) {
        return true;
      }
    }

    if (joinRequestManager) {
      const jrRes = await joinRequestManager.tryHandleIncomingOwnerCommand({
        key,
        kind,
        id,
        incomingChannel,
        userId: event.user_id,
        plainContent,
        rawSegments: event.message ?? [],
        isOwner,
      });
      if (jrRes?.handled) {
        return true;
      }
    }

    return handleAdminSlashCommand({ key, kind, id, incomingChannel, plainContent, isOwner, roleState, cfg });
  };
}
