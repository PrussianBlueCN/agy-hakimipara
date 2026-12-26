import { parsePlatformKey } from '../platform-key.js';
import { SOCIAL_VIDEO_LINK_RE } from '../social-video-extractor.js';
import { classifyQqVideoRequest } from './qq-video-intent.js';

// An authenticated agent identifies a chat, not an instruction to post media.
// Keep the exact host-selected request in memory, off snapshots and disk.
const marker = Symbol('QQ video request');
const pending = new WeakMap();
const active = new WeakMap();
const idRE = /^(?:BV[a-zA-Z0-9]{10}|av[0-9]{1,18})$/i;
const linkRE = /https?:\/\/[^\s"'<>，。！？；、（）【】「」|｜\]\u3400-\u9fff]+/giu;
const deny = Object.freeze({ watch: false, send: false, bili: false });

function targetId(value, page = 0) {
  const raw = String(value ?? '').trim();
  const bili = (id, p) => 'bili:' + id.slice(0, 2).toLowerCase() + id.slice(2) + ':' + (Number(p) || 1);
  if (idRE.test(raw)) return bili(raw, page);
  if (!/^https?:\/\//i.test(raw)) return '';
  let u;
  try { u = new URL(raw); } catch { return ''; }
  if (u.username || u.password || u.port) return '';
  u.hash = '';
  if (/^(?:(?:www|m)\.)?bilibili\.com$/.test(u.hostname)) {
    const id = /^\/video\/([^/]+)\/?$/i.exec(u.pathname)?.[1];
    if (idRE.test(id || '')) return bili(id, page || u.searchParams.get('p'));
  }
  if (SOCIAL_VIDEO_LINK_RE.exec(u.href)?.index !== 0 && !/\.mp4$/i.test(u.pathname)) return '';
  return u.href;
}

function sources(message) {
  if (!message || message.kind || message.recalled || message.isSelf || message.hasForward) return [];
  const text = String(message.videoRequestText ?? message.plain ?? '').slice(0, 8000);
  // Card URLs are targets only. Their titles and descriptions are never commands.
  const cards = Array.isArray(message.videoRequestTargets) ? message.videoRequestTargets : [];
  const raw = [text, ...cards].join('\n');
  const targets = new Set();
  for (const m of raw.matchAll(linkRE)) {
    const target = targetId(m[0].replace(/[.,;:!?）)》]+$/g, ''));
    if (target) targets.add(target);
  }
  for (const id of raw.replace(linkRE, ' ').match(/(?<![A-Za-z0-9])(?:BV[a-zA-Z0-9]{10}|av[0-9]{1,18})(?![A-Za-z0-9])/gi) || []) {
    targets.add(targetId(id));
  }
  return [...targets].filter(Boolean);
}

// Reuse exactly the same URL and BVID rules for tool discovery, without
// exposing the active turn or granting watch/send permission.
export function qqVideoTargetsInText(text) {
  return sources({ videoRequestText: text });
}

function findSource(message, st) {
  if (sources(message).length) return message;
  const prev = [...(st.recentMessages || []), ...(st.unread || [])]
    .filter(m => m && !m.isSelf && !m.recalled && m.seq < message.seq);
  if (message.quotedMessageId) {
    return prev.findLast(m => String(m.messageId) === String(message.quotedMessageId));
  }
  // "帮我看看这个" after a separate link is valid only for the same sender.
  // Never pick an unrelated link across speakers or after a long gap.
  if (!/(?:视频|链接|原片|看看|看下|分析|总结|回传|省流|发群|发给我|什么梗)/u.test(message.videoRequestText || '')) return;
  if (/https?:\/\//i.test(message.videoRequestText || '')) return;
  const last = prev.findLast(m => m.seq === message.seq - 1);
  const gap = message.time - last?.time;
  if (last && last.userId === message.userId && gap >= 0 && gap <= 180_000) return last;
}

export function resolveQqVideoTurn({ key, st, snapshot, triggerSeq, selfNames = [] }) {
  const chat = parsePlatformKey(key);
  if (!chat || chat.platform === 'wechat') return null;
  if (!Number.isSafeInteger(triggerSeq) || triggerSeq <= 0) return deny;
  const rows = st?.unread?.filter(m => m?.seq === triggerSeq) || [];
  const shown = snapshot?.messages?.filter(m => m?.seq === triggerSeq) || [];
  const m = rows[0];
  if (rows.length !== 1 || shown.length !== 1 || m.isSelf !== false || m.kind || m.recalled
      || shown[0].recalled || shown[0].isSelf || !m.userId || !m.messageId
      || String(m.messageId) !== String(shown[0].messageId)
      || (shown[0].userId != null && String(m.userId) !== String(shown[0].userId))
      || !Object.hasOwn(m, 'videoRequestText') || typeof m.videoRequestText !== 'string') return deny;
  const source = findSource(m, st);
  const targets = sources(source);
  if (!targets.length) return deny;
  const { watch, send: wantsSend } = classifyQqVideoRequest({ message: m, selfNames, isPrivate: chat.kind === 'private', hasTarget: true });
  // A single request cannot say which of several links is safe to post.
  // Let the user confirm one link, even when a tool supplied the first URL.
  const send = wantsSend && targets.length === 1;
  if (wantsSend && !send) return { ...deny, ambiguous: true };
  if (!watch && !send) return deny;
  return {
    watch, send, bili: targets.some(t => /^(?:bili:|https?:\/\/(?:[^/]+\.)?(?:b23\.tv|bili2233\.cn|bilibili\.com)\/)/i.test(t)),
    key, st, request: m, source, token: st.agentToken, targets,
  };
}

export function attachQqVideoTurn(timing, turn, sessionId) {
  if (!timing || !sessionId || !turn?.token || !(turn.watch || turn.send)) return;
  const ticket = {};
  timing[marker] = ticket;
  pending.set(ticket, { ...turn, sessionId });
}

function current(entry, st) {
  if (!entry || entry.st !== st || entry.token !== st.agentToken) return false;
  return [entry.source, entry.request].every(m => !m.recalled && !m.isSelf &&
    (st.unread?.includes(m) || st.recentMessages?.includes(m)));
}

export function startQqVideoTurn(data, key, sessionId, st) {
  if (!st) return;
  active.delete(st);
  const ticket = data?.wakeTiming?.[marker];
  const entry = pending.get(ticket);
  if (!entry) return;
  pending.delete(ticket);
  if (!data.turnId || entry.key !== key || entry.sessionId !== sessionId || !current(entry, st)) return;
  const turn = { ...entry, turnId: data.turnId };
  active.set(st, turn);
  return turn;
}

export function discardQqVideoState(st) {
  active.delete(st);
}

export function endQqVideoTurn(turn, turnId) {
  if (turn && (!turnId || turn.turnId === turnId) && active.get(turn.st) === turn) active.delete(turn.st);
}

export function checkQqVideoTurn(st, { key, target, page, send = false }) {
  const turn = active.get(st);
  if (!current(turn, st) || key !== turn.key || !(send ? turn.send : turn.watch)) return false;
  const id = targetId(target, page);
  return !!id && turn.targets.includes(id);
}

// Revalidate the identical request at the point of delivery. Looking up
// permissions by chat + URL alone would let a later request revive this one.
export function captureQqVideoSend(st, scope) {
  const turn = active.get(st);
  if (!turn || !checkQqVideoTurn(st, scope)) return null;
  return () => active.get(st) === turn && checkQqVideoTurn(st, scope);
}

export function qqVideoGuide(turn, key, tokenArg, enabled, digest) {
  if (enabled && turn?.ambiguous) return '【本轮视频链接】有多个候选视频，请对方单独发一条要回传的链接。不要直接发送。\n\n';
  if (!enabled || !turn || (!turn.watch && !turn.send)) return '';
  const watch = turn.watch && !turn.bili
    ? '调用 qq_extract_and_send_video(key="' + key + '", url="原链接"' + tokenArg
      + ', sendToChat=false) 仅准备观看副本。拿到 filePath 后用 read_file 观看。'
    : '';
  const send = turn.send && !digest
    ? '对方明确要求回传原视频。只用 qq_extract_and_send_video(key="' + key + '", url="原链接"' + tokenArg
      + ', sendToChat=true, throughSeq) 回传一次，不要重复发送。'
    : '';
  const limit = !turn.send ? '只回答问题，不要把 MP4 发回聊天或作为附件。' : '';
  return '【本轮视频链接】' + watch + send + limit + '无法读取时说清原因，仅有标题或字幕时说明来源，不要假装看过画面。\n\n';
}
