import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HELIUM_LOW } from './chat-model-routing.js';
import { resolveEffectiveBotAgyHome, validateSafeBotAgyHomePath } from './bot-home-isolation.js';
import { resolveAgyBinary, validateSafeAgyBinaryPath } from './prompt-budget-and-preview.js';

const settings = JSON.stringify({ permissions: {
  deny: ['command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'read_file(*)', 'write_file(*)', 'generate_image(*)'],
} });
const maxBuffer = 256 * 1024;
const modelKeys = ['model', 'model_id', 'model_name', 'modelId', 'modelName'];
const textSteps = new Set(['agent_response', 'assistant', 'user_input', 'thinking']);
const envKeys = ['PATH', 'LANG', 'LC_ALL', 'USER', 'HOME', 'LOGNAME', 'SSL_CERT_FILE', 'TZ', 'TERM', 'SHELL'];
if (process.platform === 'win32') {
  envKeys.push('SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATHEXT');
}

// Start from an allowlist. Chat's environment also carries bridge capabilities,
// workspace paths, API credentials and proxy overrides that this turn must not use.
function subscriptionEnv(agyConfig, dataDir) {
  const env = Object.create(null);
  for (const key of envKeys) if (process.env[key] !== undefined) env[key] = process.env[key];
  if (process.platform === 'win32') env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  const home = resolveEffectiveBotAgyHome(agyConfig, { dataDir });
  if (!home.enabled) return env;
  const check = validateSafeBotAgyHomePath(home.customPath || home.effectiveHome, {
    dataDir, workspaceDir: dataDir ? path.join(dataDir, 'cat-workspace') : '',
  });
  if (!check.ok || check.value !== home.effectiveHome) return null;
  const dir = home.effectiveHome;
  env.HOME = env.USERPROFILE = env.AGY_HOME = env.BOT_AGY_HOME = dir;
  env.XDG_CONFIG_HOME = path.join(dir, '.config');
  env.XDG_DATA_HOME = path.join(dir, '.local', 'share');
  if (process.platform === 'win32') {
    env.APPDATA = path.join(dir, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(dir, 'AppData', 'Local');
  }
  return env;
}

function finalResponse(stdout) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > maxBuffer) return '';
  let id, confirmedModel = false, response;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (response !== undefined || !['init', 'step_update', 'result'].includes(msg?.event)) return '';
    const body = msg[msg.event] ?? (msg.event === 'init' ? {} : null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
    if (msg.event === 'init') {
      if (id) return '';
      id = msg.conversation_id ?? body.conversation_id;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) return '';
    }
    if (!id) return '';
    // The CLI can put the ID and model on the envelope or the event payload.
    for (const part of [msg, body, msg.usage, body.usage].filter(Boolean)) {
      if (part.conversation_id != null && part.conversation_id !== id) return '';
      if (part.error || /^(?:ERROR|FAILED|CANCELLED|ABORTED)$/i.test(part.state ?? part.status)) return '';
      if (part.step_type && !textSteps.has(part.step_type)) return '';
      // init advertises capabilities even when no tools are used.
      for (const key of Object.keys(part)) {
        if (msg.event === 'init' && ['tools', 'tool_names', 'mcp_servers'].includes(key)) continue;
        if (part[key] && /^(?:tool|function_?call|call_mcp|mcp)/i.test(key)) return '';
      }
      for (const key of modelKeys) {
        if (part[key] == null) continue;
        if (part[key] !== HELIUM_LOW) return '';
        confirmedModel = true;
      }
    }
    if (msg.event === 'result') {
      if ((body.conversation_id ?? msg.conversation_id) !== id || body.status !== 'SUCCESS' ||
          typeof body.response !== 'string' || body.response.length > 4096 || !body.response.trim()) return '';
      response = body.response;
    }
  }
  return confirmedModel && response ? response : '';
}

// One disposable subscription turn. Never enter the chat router, reuse an ID,
// relay partial text or include the CLI's prompt-bearing errors in diagnostics.
export async function runWishLow({ prompt, agyConfig = {}, dataDir, signal, execFileImpl = execFile } = {}) {
  if (signal?.aborted || typeof prompt !== 'string' || prompt.length > 16000 ||
      !prompt.trim() || prompt.includes('\0')) return '';
  try {
    const candidate = resolveAgyBinary(agyConfig.binaryPath, { dataDir });
    const bin = validateSafeAgyBinaryPath(candidate, { checkExists: true });
    if (!bin.ok || !bin.value || /\.cmd$/i.test(bin.value) ||
        (/[\\/:]/.test(bin.value) && !path.isAbsolute(bin.value)) ||
        path.basename(bin.value) !== path.win32.basename(bin.value)) return '';
    const env = subscriptionEnv(agyConfig, dataDir);
    if (!env) return '';
    const args = ['--no-server', '--settings', settings, '--disable-slash-commands',
      '--model', HELIUM_LOW, '--output-format', 'stream-json', '--print-timeout', '45s', '--print=' + prompt];
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-wish-'));
    try {
      const stdout = await new Promise(resolve => {
        const child = execFileImpl(bin.value, args, {
          cwd, env, signal, timeout: 50_000, killSignal: 'SIGKILL', maxBuffer,
          encoding: 'utf8', windowsHide: true, shell: false,
        }, (error, output) => resolve(error ? '' : output));
        child?.stdin?.end();
      });
      return signal?.aborted ? '' : finalResponse(stdout);
    } finally {
      // Windows may release the child's cwd handle just after an abort callback.
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  } catch {
    return '';
  }
}
