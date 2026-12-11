import { validateConfig } from '../lib/config.js';
import { LarkMailboxRunner } from '../lib/source.js';

export function testConfig(overrides = {}) {
  return validateConfig({
    identityMode: 'bot',
    reconnectInitialMs: 1000,
    reconnectMaxMs: 30000,
    publishRetryMaxMs: 30000,
    ...overrides,
  });
}

export function botEvent(overrides = {}) {
  return {
    type: 'im.message.receive_v1',
    event_id: 'evt_delivery_1',
    message_id: 'om_message_1',
    chat_id: 'oc_chat_1',
    chat_type: 'group',
    sender_id: 'ou_alice',
    sender_type: 'user',
    create_time: '1700000000',
    message_type: 'text',
    content: 'build failed',
    thread_id: 'omt_thread_1',
    ...overrides,
  };
}

export function userMessage(overrides = {}) {
  return {
    message_id: 'om_user_message_1',
    chat_id: 'oc_chat_1',
    msg_type: 'text',
    create_time: '1700000000123',
    sender: { id: 'ou_alice', sender_type: 'user', name: 'Alice' },
    content: 'from user polling',
    thread_id: 'omt_user_thread',
    ...overrides,
  };
}

export class MockTransport {
  constructor(identity = 'bot', events = [], journal = []) {
    this.identity = identity;
    this.events = events;
    this.journal = journal;
    this.selfOpenId = identity === 'user' ? 'ou_self' : '';
    this.localHighWatermark = '';
    this.lastPollingCursor = undefined;
    this.skipped = [];
    this.closed = 0;
  }

  async run(onEvent) {
    for (const raw of this.events) await onEvent(raw);
  }

  commitLocalHighWatermark(raw, result) {
    this.localHighWatermark = raw.message_id || raw.id || '';
    this.journal.push(['local-high-watermark', this.localHighWatermark, result.status]);
  }

  commitPollingCursor(raw, result) {
    this.lastPollingCursor = { chatId: raw.chat_id, messageId: raw.message_id };
    this.journal.push(['polling-cursor', raw.message_id, result.status]);
  }

  markSkipped(raw, reason) {
    this.skipped.push([raw?.message_id || raw?.id || '', reason]);
  }

  async close() {
    this.closed += 1;
  }
}

export function makeRunner({ publish, config = testConfig(), sleep = async () => {}, selector, transportFactory, stopTimeoutMs } = {}) {
  const statuses = [];
  const source = {
    publish: publish || (async () => ({ status: 'accepted', mailId: 'mail_1', deliveryCount: 1 })),
    setStatus(status) { statuses.push(status); },
  };
  const runner = new LarkMailboxRunner({
    source,
    config,
    selector: selector || { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: transportFactory || (() => new MockTransport()),
    sleep,
    stopTimeoutMs,
  });
  return { runner, statuses, source };
}
