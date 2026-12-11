import { spawn } from 'node:child_process';
import { BoundedSet, abortableDelay, bounded, linkedSignal, messageTime, safeError } from './util.js';

/** Yield bounded NDJSON records without retaining an unbounded long line. */
export async function* ndjsonRecords(stream, { maxBytes = 1048576 } = {}) {
  let pending = Buffer.alloc(0);
  let discarding = false;
  let reportedDiscard = false;
  for await (const chunkValue of stream) {
    const chunk = Buffer.isBuffer(chunkValue) ? chunkValue : Buffer.from(String(chunkValue));
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let newline;
    while ((newline = pending.indexOf(0x0a)) !== -1) {
      let line = pending.subarray(0, newline);
      pending = pending.subarray(newline + 1);
      if (line.length && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
      if (discarding) {
        discarding = false;
        reportedDiscard = false;
        continue;
      }
      if (!line.length) continue;
      if (line.length > maxBytes) {
        yield { error: `NDJSON event exceeded ${maxBytes} bytes` };
        continue;
      }
      yield { line: line.toString('utf8') };
    }
    if (pending.length > maxBytes && !discarding) {
      pending = Buffer.alloc(0);
      discarding = true;
      if (!reportedDiscard) {
        reportedDiscard = true;
        yield { error: `NDJSON event exceeded ${maxBytes} bytes` };
      }
    }
  }
  if (pending.length && !discarding) {
    if (pending.length > maxBytes) yield { error: `NDJSON event exceeded ${maxBytes} bytes` };
    else yield { line: pending.toString('utf8') };
  }
}

export class BotEventTransport {
  identity = 'bot';

  constructor(cli, options = {}) {
    this.cli = cli;
    this.options = options;
    this.spawnImpl = options.spawnImpl || spawn;
    this.env = options.env || process.env;
    this.selfOpenId = options.selfOpenId || '';
    this.selfAppId = options.selfAppId || '';
    this.controller = new AbortController();
    this.child = undefined;
    this.stopTimers = [];
    this.localHighWatermark = '';
    this.lastSkipped = '';
  }

  args() {
    return this.cli.args(['event', 'consume', 'im.message.receive_v1', '--as', 'bot']);
  }

  stopChild() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode || this.stopTimers.length) return;
    // lark-cli specifies stdin EOF or SIGTERM as graceful shutdown. SIGKILL is
    // only a last-resort Host cleanup guard, never the normal disconnect path.
    try { child.stdin?.end(); } catch { /* already closed */ }
    const grace = this.options.processStopGraceMs || 5000;
    this.stopTimers.push(setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
    }, grace));
    this.stopTimers.push(setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }, grace * 2));
  }

  async run(onEvent, { signal, onStatus = () => {} } = {}) {
    const linked = linkedSignal(signal, this.controller.signal);
    const target = this.cli.target();
    let child;
    try {
      child = this.spawnImpl(target.command, [...target.prefix, ...this.args()], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...this.env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
      });
    } catch (error) {
      linked.dispose();
      throw error;
    }
    this.child = child;
    let stderrTail = '';
    let stderrPending = '';
    let ready = false;
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, processSignal) => resolve({ exitCode, processSignal }));
    });
    const abort = () => this.stopChild();
    if (linked.signal.aborted) abort();
    else linked.signal.addEventListener('abort', abort, { once: true });
    child.stderr?.setEncoding('utf8');
    const handleStderrLine = (line) => {
      if (line.includes('[event] ready event_key=im.message.receive_v1')) {
        ready = true;
        onStatus({ state: 'connected', detail: 'bot real-time NDJSON; local-high-watermark only', deliveryReady: true });
      } else if (/drop|dropped|WARN/i.test(line)) {
        onStatus({ state: 'degraded', detail: bounded(`lark-cli event diagnostic: ${safeError(line)}`, 240), deliveryReady: true });
      }
    };
    child.stderr?.on('data', (chunk) => {
      stderrTail = bounded(stderrTail + chunk, 4000);
      const lines = (stderrPending + String(chunk)).split(/\r?\n/);
      stderrPending = bounded(lines.pop() || '', 1000);
      for (const line of lines) handleStderrLine(line);
    });
    child.stderr?.on('end', () => {
      if (stderrPending) handleStderrLine(stderrPending);
      stderrPending = '';
    });
    try {
      for await (const record of ndjsonRecords(child.stdout, { maxBytes: this.options.maxEventBytes || 1048576 })) {
        if (linked.signal.aborted) break;
        if (record.error) {
          onStatus({ state: 'degraded', detail: record.error, deliveryReady: true });
          continue;
        }
        let raw;
        try {
          raw = JSON.parse(record.line);
        } catch {
          onStatus({ state: 'degraded', detail: 'discarded malformed lark-cli NDJSON event', deliveryReady: true });
          continue;
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw.type && raw.type !== 'im.message.receive_v1')) {
          onStatus({ state: 'degraded', detail: 'discarded unexpected lark-cli event shape', deliveryReady: true });
          continue;
        }
        await onEvent(raw);
      }
      const outcome = await exited;
      if (linked.signal.aborted) return;
      const suffix = stderrTail.trim() ? ': lark-cli reported an error' : '';
      throw new Error(`bot event stream disconnected (exit ${outcome.exitCode ?? 'unknown'})${suffix}`);
    } finally {
      linked.dispose();
      linked.signal.removeEventListener('abort', abort);
      this.stopChild();
      this.child = undefined;
      for (const timer of this.stopTimers) clearTimeout(timer);
      this.stopTimers = [];
      if (!ready && !linked.signal.aborted) {
        // The caller reports the disconnect; no connected status was fabricated.
      }
    }
  }

  /** Bot has no CLI/Lark cursor acknowledgement; this is local bookkeeping only. */
  commitLocalHighWatermark(raw) {
    this.localHighWatermark = raw.message_id || raw.id || '';
    return this.localHighWatermark;
  }

  markSkipped(raw) {
    this.lastSkipped = raw?.message_id || raw?.id || '';
  }

  async close() {
    this.controller.abort();
    this.stopChild();
  }
}

export class UserPollingTransport {
  identity = 'user';

  constructor(cli, options = {}) {
    this.cli = cli;
    this.options = options;
    this.selfOpenId = options.selfOpenId || '';
    this.controller = new AbortController();
    this.cursors = new Map();
    this.delay = options.delay || abortableDelay;
    this.now = options.now || Date.now;
    this.startedAt = 0;
    this.lastPollingCursor = undefined;
  }

  state(chatId) {
    let state = this.cursors.get(chatId);
    if (!state) {
      state = {
        cursorMs: this.startedAt,
        baselineIds: new Set(),
        baselineReady: false,
        seen: new BoundedSet(this.options.seenLimit || 2000),
        continuation: undefined,
      };
      this.cursors.set(chatId, state);
    }
    return state;
  }

  async baseline(chatId, signal) {
    const state = this.state(chatId);
    const baselineIds = new Set();
    const usedTokens = new Set(['']);
    const pageLimit = this.options.pollPageLimit || 4;
    let latest = 0;
    let pageToken = '';
    let pages = 0;
    let confirmed = false;
    while (pages < pageLimit && !signal.aborted) {
      const page = await this.cli.listMessages({
        chatId, order: 'desc', pageToken, pageSize: 50, signal,
      });
      pages += 1;
      const messages = page.messages.map((raw) => {
        const id = raw?.message_id;
        const time = messageTime(raw);
        if (!id || !time) throw new Error(`baseline contains an invalid message for ${bounded(chatId, 80)}`);
        return { id, time };
      });
      if (!latest && messages.length) latest = Math.max(...messages.map((message) => message.time));
      let reachedOlder = false;
      for (const message of messages) {
        if (message.time > latest) throw new Error(`baseline is not ordered by create_time for ${bounded(chatId, 80)}`);
        if (message.time === latest) baselineIds.add(message.id);
        else reachedOlder = true;
      }
      if (reachedOlder || !page.hasMore) {
        confirmed = true;
        break;
      }
      const nextToken = page.nextToken;
      if (!nextToken || usedTokens.has(nextToken)) {
        throw new Error(`baseline pagination token missing or repeated for ${bounded(chatId, 80)}; cursor is uncertain`);
      }
      usedTokens.add(nextToken);
      pageToken = nextToken;
    }
    if (!confirmed) {
      // Starting asc polling now could turn same-cursor history into new Mail.
      // Throw before changing state so the runner marks degraded and retries.
      throw new Error(`baseline uncertain for ${bounded(chatId, 80)} after ${pages} pages; refusing to publish backlog`);
    }
    state.cursorMs = latest || this.startedAt;
    state.baselineIds = baselineIds;
    state.seen = new BoundedSet(this.options.seenLimit || 2000);
    for (const id of baselineIds) state.seen.add(id);
    state.continuation = undefined;
    state.baselineReady = true;
  }

  async pollChat(chatId, onEvent, signal, onStatus) {
    const state = this.state(chatId);
    const query = state.continuation || {
      startMs: state.cursorMs,
      pageToken: '',
      usedTokens: new Set(['']),
    };
    // Persist before the first request. A page cap never discards the token or
    // restarts the same asc query from page one on the next polling round.
    state.continuation = query;
    const pageLimit = this.options.pollPageLimit || 4;
    let pages = 0;
    while (pages < pageLimit && !signal.aborted) {
      const page = await this.cli.listMessages({
        chatId,
        startMs: query.startMs,
        order: 'asc',
        pageToken: query.pageToken,
        pageSize: 50,
        signal,
      });
      pages += 1;
      const messages = [...page.messages].sort((left, right) => {
        const difference = messageTime(left) - messageTime(right);
        return difference || String(left?.message_id || '').localeCompare(String(right?.message_id || ''));
      });
      for (const raw of messages) {
        if (signal.aborted) return;
        const id = raw?.message_id;
        const time = messageTime(raw);
        if (!id || !time || time < query.startMs || time < state.cursorMs || state.baselineIds.has(id) || state.seen.has(id)) continue;
        if (raw.deleted === true) {
          this.markSkipped(raw, 'deleted');
          continue;
        }
        await onEvent(raw);
      }
      if (!page.hasMore) {
        state.continuation = undefined;
        return;
      }
      const nextToken = page.nextToken;
      if (!nextToken || query.usedTokens.has(nextToken)) {
        // Keep the current token so a transient bad response is retried safely;
        // never clear continuation and silently rescan or skip a page.
        onStatus({ state: 'degraded', detail: `polling continuation token missing or repeated for ${bounded(chatId, 80)}; retaining position`, deliveryReady: true });
        return;
      }
      query.usedTokens.add(nextToken);
      query.pageToken = nextToken;
    }
  }

  async run(onEvent, { signal, onStatus = () => {} } = {}) {
    const linked = linkedSignal(signal, this.controller.signal);
    this.startedAt = this.now();
    const conversations = this.options.conversationAllowlist || [];
    const initiallyFailed = new Set();
    const readyCount = () => conversations.reduce((count, chatId) => count + (this.state(chatId).baselineReady ? 1 : 0), 0);
    try {
      onStatus({ state: 'degraded', detail: 'user has no receive-event support; establishing latest polling baselines independently (no backfill)' });
      for (const chatId of conversations) {
        if (linked.signal.aborted) return;
        try {
          await this.baseline(chatId, linked.signal);
        } catch (error) {
          if (linked.signal.aborted) return;
          initiallyFailed.add(chatId);
          onStatus({
            state: 'degraded',
            detail: `baseline failed for ${bounded(chatId, 80)}; other conversations continue; retrying next round: ${safeError(error)}`,
            deliveryReady: readyCount() > 0,
          });
        }
      }
      const ready = readyCount();
      onStatus({
        state: 'degraded',
        detail: ready
          ? `user polling active (not real-time); ${ready}/${conversations.length} conversation baselines ready; thread-root messages only; publish-gated cursor`
          : 'user polling waiting for conversation baselines; no backlog will be published; retrying independently',
        deliveryReady: ready > 0,
      });
      while (!linked.signal.aborted) {
        for (const chatId of conversations) {
          if (linked.signal.aborted) return;
          // Initial failures get one polling-interval delay before their retry.
          if (initiallyFailed.delete(chatId)) continue;
          const state = this.state(chatId);
          const wasReady = state.baselineReady;
          try {
            if (!wasReady) await this.baseline(chatId, linked.signal);
            await this.pollChat(chatId, onEvent, linked.signal, onStatus);
            if (!wasReady) {
              onStatus({
                state: 'degraded',
                detail: `user polling active for ${bounded(chatId, 80)} after baseline recovery; other conversations remain independent`,
                deliveryReady: true,
              });
            }
          } catch (error) {
            if (linked.signal.aborted) return;
            const phase = state.baselineReady ? 'polling' : 'baseline';
            onStatus({
              state: 'degraded',
              detail: `${phase} failed for ${bounded(chatId, 80)}; other conversations continue; retrying next round: ${safeError(error)}`,
              deliveryReady: readyCount() > 0,
            });
          }
        }
        await this.delay(this.options.pollIntervalMs || 15000, linked.signal);
      }
    } finally {
      linked.dispose();
    }
  }

  /** Advance the actual user polling cursor only after Mailbox accepted/duplicate. */
  commitPollingCursor(raw) {
    const chatId = raw.chat_id;
    const time = messageTime(raw);
    const id = raw.message_id;
    if (!chatId || !time || !id) throw new Error('cannot commit an invalid polling cursor');
    const state = this.state(chatId);
    state.seen.add(id);
    if (time > state.cursorMs) {
      state.cursorMs = time;
      state.baselineIds.clear();
    }
    this.lastPollingCursor = { chatId, messageId: id, createTimeMs: state.cursorMs };
    return this.lastPollingCursor;
  }

  /**
   * A terminal filter/rejection/rate-limit drop is safe to advance past once
   * its id and timestamp are known. Asc queries include startMs and `seen`
   * suppresses that exact id, so other unprocessed same-time records remain
   * eligible. Retryable or aborted records never call this method.
   */
  markSkipped(raw) {
    const chatId = raw?.chat_id;
    const id = raw?.message_id;
    if (!chatId || !id) return;
    if (messageTime(raw)) this.commitPollingCursor(raw);
    else this.state(chatId).seen.add(id);
  }

  async close() {
    this.controller.abort();
  }
}

