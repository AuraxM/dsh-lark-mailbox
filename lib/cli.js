import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { bounded, isoWithOffset, safeError } from './util.js';

export class LarkCliError extends Error {
  constructor(message, { code = 'cli_error', exitCode = null } = {}) {
    super(message);
    this.name = 'LarkCliError';
    this.code = code;
    this.exitCode = exitCode;
    this.safeMessage = bounded(message, 300);
  }
}

export function resolveCliTarget({ cliPath = 'lark-cli', platform = process.platform, env = process.env, fileExists = existsSync } = {}) {
  if (cliPath !== 'lark-cli') return { command: cliPath, prefix: [] };
  if (platform === 'win32') {
    const native = path.join(env.APPDATA || '', 'npm', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe');
    if (env.APPDATA && fileExists(native)) return { command: native, prefix: [] };
    return { command: 'lark-cli.exe', prefix: [] };
  }
  return { command: 'lark-cli', prefix: [] };
}

function parseJson(source) {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

function cliFailure(stderr, exitCode, signal) {
  const envelope = parseJson(stderr.trim());
  const detail = envelope?.error;
  if (detail && typeof detail === 'object') {
    const code = bounded([detail.type, detail.subtype].filter(Boolean).join(':') || 'cli_error', 100);
    const message = bounded(detail.message || 'lark-cli command failed', 220);
    return new LarkCliError(`${code}: ${message}`, { code, exitCode });
  }
  return new LarkCliError(`lark-cli exited with code ${exitCode ?? 'unknown'}${signal ? ` (${signal})` : ''}`, { code: 'process_exit', exitCode });
}

/**
 * Some lark-cli read commands (notably whoami) return a success object
 * without `ok`; only an explicit false/error marks failure. Accepting the
 * command-specific success shape avoids reporting a healthy identity as exit 1.
 */
export function decodeCliEnvelope(stdout, stderr = '') {
  const envelope = parseJson(String(stdout || '').trim());
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new LarkCliError('lark-cli returned non-JSON output', { code: 'invalid_output' });
  }
  if (envelope.ok === false || envelope.error !== undefined) {
    throw cliFailure(stderr || JSON.stringify(envelope), 1, null);
  }
  return envelope;
}

function boundedCollector(maxBytes, onOverflow) {
  let value = '';
  let size = 0;
  let overflow = false;
  return {
    append(chunk) {
      if (overflow) return;
      const source = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      const bytes = Buffer.byteLength(source, 'utf8');
      if (size + bytes > maxBytes) {
        overflow = true;
        onOverflow();
        return;
      }
      value += source;
      size += bytes;
    },
    value: () => value,
    overflow: () => overflow,
  };
}

/** Spawn one bounded, read-only CLI command without a shell. */
export function executeProcess(target, args, {
  env = process.env,
  signal,
  timeoutMs = 30000,
  maxOutputBytes = 4 * 1024 * 1024,
  stopGraceMs = 5000,
  spawnImpl = spawn,
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(target.command, [...target.prefix, ...args], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
      });
    } catch (error) {
      reject(new LarkCliError(safeError(error), { code: 'spawn_failed' }));
      return;
    }
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let overflow = false;
    let killTimer;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    };
    const terminate = () => {
      if (child.exitCode !== null || child.signalCode) return;
      try { child.kill('SIGTERM'); } catch { /* process already exited */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* process already exited */ }
      }, stopGraceMs);
    };
    const abort = () => {
      aborted = true;
      terminate();
    };
    const onOverflow = () => {
      overflow = true;
      terminate();
    };
    const stdout = boundedCollector(maxOutputBytes, onOverflow);
    const stderr = boundedCollector(maxOutputBytes, onOverflow);
    child.stdout?.on('data', stdout.append);
    child.stderr?.on('data', stderr.append);
    child.once('error', (error) => finish(new LarkCliError(safeError(error), { code: 'spawn_failed' })));
    child.once('close', (exitCode, processSignal) => {
      if (aborted || signal?.aborted) {
        finish(new LarkCliError('lark-cli command aborted', { code: 'aborted', exitCode }));
      } else if (timedOut) {
        finish(new LarkCliError(`lark-cli command timed out after ${timeoutMs}ms`, { code: 'timeout', exitCode }));
      } else if (overflow) {
        finish(new LarkCliError(`lark-cli output exceeded ${maxOutputBytes} bytes`, { code: 'output_limit', exitCode }));
      } else if (exitCode !== 0) {
        finish(cliFailure(stderr.value(), exitCode, processSignal));
      } else {
        finish(undefined, { stdout: stdout.value(), stderr: stderr.value(), exitCode });
      }
    });
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

export class LarkCli {
  constructor(options = {}) {
    this.options = options;
    this.profile = options.profile || '';
    this.executor = options.executor;
  }

  target() {
    return resolveCliTarget(this.options);
  }

  args(args) {
    return this.profile ? ['--profile', this.profile, ...args] : args;
  }

  async execute(args, options = {}) {
    if (this.executor) return this.executor(this.args(args), options);
    const result = await executeProcess(this.target(), this.args(args), {
      ...this.options,
      ...options,
    });
    return decodeCliEnvelope(result.stdout, result.stderr);
  }

  async probeBot({ signal } = {}) {
    const envelope = await this.execute(['event', 'consume', 'im.message.receive_v1', '--as', 'bot', '--dry-run'], { signal });
    const decision = envelope.data?.decision;
    if (decision?.identity !== 'bot' || decision?.status !== 'ready') {
      throw new LarkCliError('bot event dry-run did not reach ready status', { code: 'bot_not_ready' });
    }
    const failed = (decision.preconditions || []).find((entry) => entry.status !== 'ok');
    if (failed) throw new LarkCliError(`bot precondition failed: ${bounded(failed.name, 80)}`, { code: 'bot_not_ready' });
    return { identity: 'bot', detail: 'bot event dry-run ready' };
  }

  async whoami(identity, { signal } = {}) {
    const envelope = await this.execute(['whoami', '--as', identity], { signal });
    if (envelope.available !== true || envelope.identity !== identity) {
      const tokenStatus = bounded(envelope.tokenStatus || '', 64);
      throw new LarkCliError(`${identity} identity is not available${tokenStatus ? ` (token: ${tokenStatus})` : ''}`, { code: 'identity_unavailable' });
    }
    return {
      identity,
      appId: bounded(envelope.appId || '', 128),
      selfOpenId: bounded(envelope.onBehalfOf?.openId || '', 512),
      displayName: bounded(envelope.onBehalfOf?.name || envelope.onBehalfOf?.userName || '', 128),
      tokenStatus: bounded(envelope.tokenStatus || '', 64),
      detail: `${identity} identity ready`,
    };
  }

  /**
   * Resolve this app's own bot open_id. Receive events carry only an open_id per
   * sender while whoami exposes appId for the bot identity; the bot member entry
   * of any chat the bot belongs to carries the app_id/member_id pair.
   */
  async resolveBotOpenId(appId, { signal, chatId = '' } = {}) {
    const ownAppId = bounded(appId || '', 128);
    if (!ownAppId) return { openId: '', chatId: '' };
    let target = bounded(chatId || '', 256);
    if (!target) {
      const chats = await this.execute(['im', '+chat-list', '--as', 'bot', '--page-size', '1', '--format', 'json'], { signal });
      const first = Array.isArray(chats.data?.chats) ? chats.data.chats[0] : undefined;
      target = bounded(first?.chat_id || first?.open_chat_id || '', 256);
    }
    if (!target) return { openId: '', chatId: '' };
    const members = await this.execute([
      'im', '+chat-members-list', '--as', 'bot', '--chat-id', target,
      '--member-types', 'bot', '--format', 'json',
    ], { signal });
    const bots = Array.isArray(members.data?.bots) ? members.data.bots : [];
    const self = bots.find((entry) => bounded(entry?.app_id || '', 128) === ownAppId);
    return { openId: bounded(self?.member_id || '', 512), chatId: target };
  }

  async listChats({ query = '', pageToken = '', pageSize = 100, signal } = {}) {
    const searching = String(query || '').trim() !== '';
    const size = Math.max(1, Math.min(100, Number.isSafeInteger(pageSize) ? pageSize : 100));
    const args = searching
      ? ['im', '+chat-search', '--as', 'user', '--query', bounded(String(query).trim(), 64), '--sort', 'update_time', '--exclude-muted', '--page-size', String(size), '--format', 'json']
      : ['im', '+chat-list', '--as', 'user', '--types', 'p2p,group', '--sort', 'active_time', '--exclude-muted', '--page-size', String(size), '--format', 'json'];
    if (pageToken) args.push('--page-token', pageToken);
    const envelope = await this.execute(args, { signal });
    const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};
    return {
      chats: Array.isArray(data.chats) ? data.chats.map((chat) => ({
        chatId: bounded(chat?.chat_id || chat?.open_chat_id || '', 256),
        name: bounded(chat?.name || chat?.chat_name || '', 256),
        description: bounded(chat?.description || chat?.chat_mode || '', 256),
      })).filter((chat) => chat.chatId) : [],
      hasMore: data.has_more === true,
      nextToken: bounded(data.page_token || envelope.meta?.pagination?.next_token || '', 512),
      searching,
    };
  }

  async listMessages({ chatId, startMs, order = 'asc', pageToken = '', pageSize = 50, signal }) {
    const args = [
      'im', '+chat-messages-list', '--as', 'user', '--chat-id', chatId,
      '--order', order, '--page-size', String(pageSize), '--no-reactions', '--format', 'json',
    ];
    if (startMs) args.push('--start', isoWithOffset(startMs));
    if (pageToken) args.push('--page-token', pageToken);
    const envelope = await this.execute(args, { signal });
    const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};
    return {
      messages: Array.isArray(data.messages) ? data.messages : [],
      hasMore: data.has_more === true,
      nextToken: typeof data.page_token === 'string' ? data.page_token : '',
    };
  }
}
