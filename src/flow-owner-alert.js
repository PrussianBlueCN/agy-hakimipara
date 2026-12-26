// The Flow bridge can report only session state. Recipient and command are
// resolved here from local admin configuration, never from chats or model output.
import http from 'node:http';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './bridge/bootstrap-fs-and-lock.js';

export function renewalText(host) {
  if (typeof host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(host)) return '';
  return [
    'Google Flow 需要重新登录。',
    '在自己电脑的 PowerShell 运行下面这行，保持终端打开。打开终端显示的本机网址，用临时桌面密码连接，再完成 Google 验证。请勿把密码或验证码发到 QQ。',
    '',
    'ssh -t -o ExitOnForwardFailure=yes -L 127.0.0.1:16087:127.0.0.1:16087 ' + host +
      ' "sudo -n /opt/hakimi-flow/login.sh --renew"',
  ].join('\n');
}

export function readSession(socketPath = process.env.HAKIMI_FLOW_SOCKET || '/run/hakimi-flow/bridge.sock') {
  if (!path.isAbsolute(socketPath) || socketPath.includes('\0')) return Promise.resolve(null);
  return new Promise(resolve => {
    const req = http.request({
      socketPath, path:'/session/check', method:'POST', agent:false,
      headers:{'Content-Length':0}, signal:AbortSignal.timeout(48_000),
    }, async res => {
      try {
        if (res.statusCode !== 200) return resolve(null);
        let raw = '';
        for await (const chunk of res) {
          if (raw.length + chunk.length > 1024) return resolve(null);
          raw += chunk;
        }
        const {ok,state,lastActiveAt} = JSON.parse(raw);
        if (ok !== true || !['expired','active'].includes(state) ||
            !Number.isSafeInteger(lastActiveAt) || lastActiveAt < 0 || lastActiveAt > Date.now()) return resolve(null);
        resolve({state,lastActiveAt});
      } catch { resolve(null); }
      finally { res.destroy(); }
    });
    req.once('error', () => resolve(null));
    req.end();
  });
}

export function createFlowOwnerAlert({
  host = process.env.HAKIMI_FLOW_SSH_HOST, stateDir, getOwner, bot, enabled, log,
  check = readSession, now = Date.now,
}) {
  const message = renewalText(host);
  if (!message) return null;
  const file = path.join(stateDir, 'flow-login-notice.json');
  let running;
  function owner() {
    const s = String(getOwner() ?? '').trim();
    return /^[1-9]\d{4,14}$/.test(s) ? Number(s) : 0;
  }
  async function poll() {
    if (!bot?.isConnected || !owner() || !enabled()) return;
    const status = await check();
    if (!status) return;
    const old = readJsonSafe(file, null);
    if (status.state === 'active') {
      if (old?.attemptAt) atomicWriteJson(file, {});
      return;
    }
    const recipient = owner();
    if (status.state !== 'expired' || !recipient || !bot.isConnected || !enabled()) return;
    const at = now();
    const same = old?.recipient === recipient && old.attemptAt >= status.lastActiveAt;
    if (same && (!old.retryAt || at < old.retryAt)) return;

    // Reserve before sending. A dropped acknowledgement or restart must not
    // broadcast the same alert again. Only a definite rejection allows retry.
    const notice = {recipient, attemptAt:at};
    atomicWriteJson(file, notice);
    try {
      await bot.call('send_private_msg', {user_id:recipient, message, auto_escape:true}, {timeoutMs:15000});
      log('[flow-login] 已向主人 QQ 私聊发送重新登录提示');
    } catch (error) {
      if (error?._notSentOverWs || error?.name === 'OneBotApiError') {
        const failures = (same ? old.failures || 0 : 0) + 1;
        const minutes = [1,5,30,120][Math.min(failures-1,3)];
        atomicWriteJson(file, {...notice,failures,retryAt:now() + minutes * 60_000});
        log('[flow-login] 主人私聊被拒绝或未发出，稍后重试');
      } else {
        log('[flow-login] 私聊送达状态不明，为避免重复提醒已停止重发');
      }
    }
  }
  function tick() {
    if (!running) running = poll()
      .catch(() => log('[flow-login] 本次检查未完成'))
      .finally(() => { running = undefined; });
    return running;
  }
  return {tick};
}
