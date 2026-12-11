import { isSelfMessage, normalizeMessage, passesAllowlists } from './normalize.js';
import { BoundedSet, abortableDelay, bounded, safeError } from './util.js';

/** Observe both outcomes even after a timeout so late rejections are handled. */
async function settlesWithin(promise, milliseconds) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), milliseconds); });
  const completion = Promise.resolve(promise).then(() => true);
  try {
    return await Promise.race([completion, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class IdentitySelector {
  constructor(cli, config) {
    this.cli = cli;
    this.config = config;
    this.autoPreferred = 'bot';
    this.autoReason = '';
  }

  noteTransportFailure(identity, error) {
    if (this.config.identityMode !== 'auto') return;
    this.autoPreferred = identity === 'bot' ? 'user' : 'bot';
    this.autoReason = `${identity} transport failed (${safeError(error, 120)})`;
  }

  async user(signal, prefix = '') {
    if (!this.config.conversationAllowlist.length) {
      throw new Error(`${prefix}user polling requires conversationAllowlist; receive events are bot-only`);
    }
    const identity = await this.cli.whoami('user', { signal });
    if (!identity.selfOpenId) throw new Error('user identity has no open_id for self-message suppression');
    return {
      identity: 'user',
      selfOpenId: identity.selfOpenId,
      detail: `${prefix}user polling degraded: no receive-event support; thread-root messages only`,
    };
  }

  /**
   * Bot identity: real-time events, plus this app's own open_id so that only
   * self-sent messages are suppressed and other bots remain deliverable.
   */
  async bot(signal, prefix = '') {
    // Probe credentials/scopes before opening a long-running consumer.
    await this.cli.probeBot({ signal });
    let selfAppId = '';
    let selfOpenId = '';
    try {
      const identity = await this.cli.whoami('bot', { signal });
      selfAppId = bounded(identity.appId || '', 128);
      if (selfAppId) selfOpenId = bounded((await this.cli.resolveBotOpenId(selfAppId, { signal })).openId || '', 512);
    } catch (error) {
      if (signal?.aborted) throw error;
      selfAppId = '';
      selfOpenId = '';
    }
    const detail = selfOpenId
      ? `${prefix}bot real-time events; own bot messages suppressed`
      : `${prefix}bot real-time events; own bot open_id unresolved so own messages are not suppressed`;
    return { identity: 'bot', selfOpenId, selfAppId, detail };
  }

  async select(signal) {
    if (this.config.identityMode === 'bot') return this.bot(signal);
    if (this.config.identityMode === 'user') return this.user(signal);
    if (this.config.identityMode === 'auto') {
      const first = this.autoPreferred;
      const candidates = [first, first === 'bot' ? 'user' : 'bot'];
      const errors = [];
      for (const identity of candidates) {
        if (identity === 'user' && !this.config.conversationAllowlist.length) {
          errors.push('user=conversationAllowlist is empty');
          continue;
        }
        try {
          const selected = identity === 'bot'
            ? await this.bot(signal, 'auto: ')
            : await this.user(signal, 'auto: user polling fallback; ');
          this.autoPreferred = identity;
          if (errors.length) selected.detail = `auto: ${identity === 'user' ? 'bot' : 'user'} unavailable (${errors.join('; ')}); ${selected.detail}`;
          if (this.autoReason) selected.detail = `${this.autoReason}; ${selected.detail}`;
          this.autoReason = '';
          return selected;
        } catch (error) {
          if (signal?.aborted) throw error;
          errors.push(`${identity}=${safeError(error, 120)}`);
        }
      }
      throw new Error(`auto found no listener: ${errors.join('; ')}`);
    }
    throw new Error(`unsupported identityMode: ${this.config.identityMode}`);
  }
}

export class LarkMailboxRunner {
  constructor({ source, config, selector, transportFactory, sleep = abortableDelay, now = Date.now, accountAllowlists, stopTimeoutMs }) {
    this.source = source;
    this.config = config;
    this.selector = selector;
    this.transportFactory = transportFactory;
    this.sleep = sleep;
    this.now = now;
    // Each configured layer is an independent restriction. Empty layers do
    // not erase another layer; two non-empty layers therefore have the same
    // semantics as their intersection, including a deny-all empty overlap.
    this.accountAllowlists = (accountAllowlists || [config.accountAllowlist]).map((entries) => new Set(entries));
    this.conversations = new Set(config.conversationAllowlist);
    this.allConversations = config.identityMode === 'bot';
    this.conversationFilter = this.allConversations ? new Set() : this.conversations;
    this.messageTypes = new Set(config.messageTypeAllowlist);
    this.rateMinute = -1;
    this.rateCount = 0;
    this.rateDropped = 0;
    this.typeFiltered = 0;
    this.allowlistFiltered = 0;
    this.controller = new AbortController();
    this.activeTransport = undefined;
    this.closingTransports = new WeakSet();
    this.task = undefined;
    this.stopPromise = undefined;
    this.stopTimeoutMs = Number.isFinite(stopTimeoutMs)
      ? Math.max(1, Math.trunc(stopTimeoutMs))
      : Math.max(1000, config.processStopGraceMs * 2 + 250);
    this.errors = [];
    this.rejectedEventIds = new BoundedSet(2000);
  }

  get signal() {
    return this.controller.signal;
  }

  setStatus(status) {
    try {
      const payload = { state: status.state, detail: bounded(status.detail || '', 300) };
      if (typeof status.deliveryReady === 'boolean') payload.deliveryReady = status.deliveryReady;
      this.source.setStatus(payload);
    } catch {
      // The core disposes source status during Host teardown.
    }
  }

  recordError(kind, detail) {
    this.errors.push({ kind, detail: bounded(detail, 300) });
    if (this.errors.length > 20) this.errors.splice(0, this.errors.length - 20);
  }

  consumeRateSlot() {
    const minute = Math.floor(this.now() / 60000);
    if (minute !== this.rateMinute) {
      this.rateMinute = minute;
      this.rateCount = 0;
    }
    if (this.rateCount >= this.config.maxEventsPerMinute) {
      this.rateDropped += 1;
      if (this.rateDropped === 1) {
        this.setStatus({ state: 'degraded', detail: `event budget exceeded (${this.config.maxEventsPerMinute}/min); dropping until the next minute` });
      }
      return false;
    }
    this.rateCount += 1;
    return true;
  }

  async processEvent(raw, transport) {
    if (this.signal.aborted) return 'aborted';
    if (raw?.deleted === true || isSelfMessage(raw, transport.identity, transport.selfOpenId, transport.selfAppId)) {
      await transport.markSkipped?.(raw, 'self-or-deleted');
      return 'filtered';
    }
    const messageType = String(raw.message_type || raw.msg_type || 'unknown').toLowerCase();
    if (!this.messageTypes.has(messageType)) {
      this.typeFiltered += 1;
      await transport.markSkipped?.(raw, 'message-type');
      return 'filtered';
    }
    let envelope;
    try {
      envelope = normalizeMessage(raw, {
        identityMode: transport.identity,
        maxTextBytes: this.config.maxTextBytes,
      });
    } catch (error) {
      this.recordError('normalization', safeError(error));
      this.setStatus({ state: 'degraded', detail: `discarded malformed Lark message: ${safeError(error)}` });
      await transport.markSkipped?.(raw, 'malformed');
      return 'rejected';
    }
    const accountAllowed = this.accountAllowlists.every((accounts) => accounts.size === 0 || accounts.has(envelope.actor.externalId));
    if (!accountAllowed || !passesAllowlists(envelope, [], this.conversationFilter)) {
      this.allowlistFiltered += 1;
      await transport.markSkipped?.(raw, 'allowlist');
      return 'filtered';
    }
    if (this.rejectedEventIds.has(envelope.eventId)) {
      await transport.markSkipped?.(raw, 'already-rejected');
      return 'rejected';
    }
    if (!this.consumeRateSlot()) {
      await transport.markSkipped?.(raw, 'rate-limit');
      return 'filtered';
    }
    let delay = this.config.reconnectInitialMs;
    while (!this.signal.aborted) {
      let result;
      try {
        result = await this.source.publish(envelope);
      } catch (error) {
        result = { status: 'retryable', code: 'publish_exception', message: safeError(error) };
      }
      if (result?.status === 'accepted' || result?.status === 'duplicate') {
        // These names intentionally distinguish platform capabilities. Bot
        // stdout has no external ack; user has a real local polling cursor.
        if (transport.identity === 'bot') await transport.commitLocalHighWatermark(raw, result);
        else await transport.commitPollingCursor(raw, result);
        this.setStatus(transport.identity === 'bot'
          ? { state: 'connected', detail: this.config.identityMode === 'bot' ? 'bot real-time NDJSON; all bot-visible conversations; local-high-watermark only' : 'bot real-time NDJSON; selected conversations; local-high-watermark only', deliveryReady: true }
          : { state: 'degraded', detail: 'user polling active (not real-time); thread-root messages only; publish-gated cursor', deliveryReady: true });
        return result.status;
      }
      if (result?.status === 'rejected') {
        const code = bounded(result.code || 'rejected', 100);
        this.rejectedEventIds.add(envelope.eventId);
        this.recordError('rejected', `${envelope.eventId}: ${code}: ${safeError(result.message || 'Mailbox rejected event')}`);
        this.setStatus({ state: 'degraded', detail: `Mailbox rejected ${envelope.eventId}: ${code}; original event will not be retried` });
        await transport.markSkipped?.(raw, code);
        return 'rejected';
      }
      const retryable = result?.status === 'retryable';
      const code = bounded(retryable ? result.code || 'retryable' : 'invalid_publish_result', 100);
      const message = retryable ? result.message : 'Mailbox returned an unknown result';
      this.recordError('retryable', `${envelope.eventId}: ${code}: ${safeError(message || 'retryable')}`);
      this.setStatus({ state: 'degraded', detail: `Mailbox ${code}; retrying ${envelope.eventId} without advancing` });
      const hint = retryable && Number.isFinite(result.retryAfterMs) ? Math.max(0, result.retryAfterMs) : 0;
      await this.sleep(Math.min(this.config.publishRetryMaxMs, Math.max(delay, hint)), this.signal);
      delay = Math.min(this.config.publishRetryMaxMs, delay * 2);
    }
    return 'aborted';
  }

  async closeTransport(transport) {
    if (!transport || this.closingTransports.has(transport)) return;
    this.closingTransports.add(transport);
    const closed = await settlesWithin(
      Promise.resolve().then(() => transport.close()),
      this.stopTimeoutMs,
    );
    if (!closed) this.recordError('close', `transport close exceeded ${this.stopTimeoutMs}ms; continuing bounded teardown`);
  }

  async runTransport(transport, onStable = () => {}) {
    this.activeTransport = transport;
    try {
      await transport.run((raw) => this.processEvent(raw, transport), {
        signal: this.signal,
        onStatus: (status) => {
          if (status.state === 'connected' || /polling active/.test(status.detail || '')) onStable();
          this.setStatus(status);
        },
      });
    } finally {
      try { await this.closeTransport(transport); } finally {
        if (this.activeTransport === transport) this.activeTransport = undefined;
      }
    }
  }

  async loop() {
    let reconnectDelay = this.config.reconnectInitialMs;
    while (!this.signal.aborted) {
      let selection;
      try {
        selection = await this.selector.select(this.signal);
      } catch (error) {
        if (this.signal.aborted) break;
        this.recordError('identity', safeError(error));
        this.setStatus({ state: 'degraded', detail: `identity probe failed; reconnecting in ${reconnectDelay}ms: ${safeError(error)}`, deliveryReady: false });
        await this.sleep(reconnectDelay, this.signal);
        reconnectDelay = Math.min(this.config.reconnectMaxMs, reconnectDelay * 2);
        continue;
      }
      if (this.signal.aborted) break;
      if (selection.identity === 'user') this.setStatus({ state: 'degraded', detail: selection.detail });
      const transport = this.transportFactory(selection);
      try {
        await this.runTransport(transport, () => {
          reconnectDelay = this.config.reconnectInitialMs;
        });
        if (!this.signal.aborted) throw new Error('transport ended unexpectedly');
      } catch (error) {
        if (this.signal.aborted) break;
        this.selector.noteTransportFailure?.(transport.identity, error);
        this.recordError('disconnect', safeError(error));
        this.setStatus({ state: 'degraded', detail: `transport disconnected; reconnecting in ${reconnectDelay}ms: ${safeError(error)}`, deliveryReady: false });
      }
      if (this.signal.aborted) break;
      await this.sleep(reconnectDelay, this.signal);
      reconnectDelay = Math.min(this.config.reconnectMaxMs, reconnectDelay * 2);
    }
  }

  start() {
    if (!this.task) {
      this.task = this.loop().catch((error) => {
        if (!this.signal.aborted) {
          this.recordError('fatal', safeError(error));
          this.setStatus({ state: 'degraded', detail: `source loop stopped: ${safeError(error)}`, deliveryReady: false });
        }
      });
    }
    return this.task;
  }

  async stop() {
    if (!this.stopPromise) {
      this.stopPromise = (async () => {
        this.controller.abort();
        try {
          await this.closeTransport(this.activeTransport);
        } catch (error) {
          this.recordError('close', safeError(error));
        }
        if (this.task) {
          const stopped = await settlesWithin(this.task, this.stopTimeoutMs);
          if (!stopped) this.recordError('stop', `runner task exceeded ${this.stopTimeoutMs}ms after abort; it remains unable to publish or reconnect`);
        }
      })();
    }
    return this.stopPromise;
  }
}
