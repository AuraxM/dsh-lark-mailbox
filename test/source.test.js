import test from 'node:test';
import assert from 'node:assert/strict';
import { IdentitySelector, LarkMailboxRunner } from '../lib/source.js';
import { botEvent, makeRunner, MockTransport, testConfig, userMessage } from './helpers.js';

test('accepted bot publish commits only the local high-watermark', async () => {
  const { runner } = makeRunner();
  const transport = new MockTransport('bot');
  assert.equal(await runner.processEvent(botEvent(), transport), 'accepted');
  assert.equal(transport.localHighWatermark, 'om_message_1');
  assert.equal(transport.lastPollingCursor, undefined);
});

test('accepted user publish commits the polling cursor', async () => {
  const { runner } = makeRunner();
  const transport = new MockTransport('user');
  assert.equal(await runner.processEvent(userMessage(), transport), 'accepted');
  assert.deepEqual(transport.lastPollingCursor, { chatId: 'oc_chat_1', messageId: 'om_user_message_1' });
  assert.equal(transport.localHighWatermark, '');
});

test('bot self events and current-user poll messages are filtered before publish', async () => {
  let publishes = 0;
  const { runner } = makeRunner({ publish: async () => { publishes += 1; return { status: 'accepted' }; } });
  const bot = new MockTransport('bot');
  bot.selfOpenId = 'ou_own_bot';
  await runner.processEvent(botEvent({ sender_type: 'bot', sender_id: 'ou_own_bot' }), bot);
  assert.equal(bot.localHighWatermark, '');
  const user = new MockTransport('user');
  await runner.processEvent(userMessage({ sender: { id: 'ou_self', sender_type: 'user', name: 'Self' } }), user);
  assert.equal(user.lastPollingCursor, undefined);
  assert.equal(publishes, 0);
  assert.equal(bot.skipped.length + user.skipped.length, 2);
});

test('other bots stay deliverable while only this app is suppressed', async () => {
  const published = [];
  const { runner } = makeRunner({
    publish: async (envelope) => {
      published.push(envelope.actor.externalId);
      return { status: 'accepted', mailId: 'mail_1', deliveryCount: 1 };
    },
  });
  const bot = new MockTransport('bot');
  bot.selfOpenId = 'ou_own_bot';
  bot.selfAppId = 'cli_self';
  const other = botEvent({ message_id: 'om_other_bot', sender_type: 'bot', sender_id: 'ou_other_bot' });
  assert.equal(await runner.processEvent(other, bot), 'accepted');
  assert.equal(await runner.processEvent(botEvent({ message_id: 'om_self', sender_type: 'bot', sender_id: 'ou_own_bot' }), bot), 'filtered');
  assert.equal(await runner.processEvent(botEvent({ message_id: 'om_self_app', sender_type: 'bot', sender_id: 'cli_self' }), bot), 'filtered');
  assert.deepEqual(published, ['ou_other_bot']);
  assert.deepEqual(bot.skipped, [['om_self', 'self-or-deleted'], ['om_self_app', 'self-or-deleted']]);
});

test('an unresolved own bot open_id suppresses no bot sender and says so', async () => {
  const published = [];
  const { runner } = makeRunner({
    publish: async (envelope) => {
      published.push(envelope.actor.externalId);
      return { status: 'accepted', mailId: 'mail_1', deliveryCount: 1 };
    },
  });
  const bot = new MockTransport('bot');
  assert.equal(await runner.processEvent(botEvent({ sender_type: 'bot', sender_id: 'ou_unknown_bot' }), bot), 'accepted');
  assert.deepEqual(published, ['ou_unknown_bot']);
});

test('account and conversation allowlists run before publish', async () => {
  let publishes = 0;
  const { runner } = makeRunner({
    config: testConfig({ identityMode: 'auto', accountAllowlist: ['ou_alice'], conversationAllowlist: ['oc_allowed'] }),
    publish: async () => { publishes += 1; return { status: 'accepted' }; },
  });
  const transport = new MockTransport('bot');
  await runner.processEvent(botEvent({ chat_id: 'oc_blocked' }), transport);
  await runner.processEvent(botEvent({ chat_id: 'oc_allowed', sender_id: 'ou_blocked' }), transport);
  assert.equal(publishes, 0);
  await runner.processEvent(botEvent({ chat_id: 'oc_allowed' }), transport);
  assert.equal(publishes, 1);
});

test('bot identity publishes every bot-visible conversation without an allowlist', async () => {
  let publishes = 0;
  const { runner } = makeRunner({
    config: testConfig({ identityMode: 'bot', conversationAllowlist: [] }),
    publish: async () => { publishes += 1; return { status: 'accepted' }; },
  });
  const transport = new MockTransport('bot');
  assert.equal(await runner.processEvent(botEvent({ chat_id: 'oc_not_selected' }), transport), 'accepted');
  assert.equal(publishes, 1);
  assert.equal(runner.conversationFilter.size, 0);
  assert.equal(runner.allConversations, true);
});

test('redelivered message_id stays stable while diagnostic event_id may change', async () => {
  const envelopes = [];
  const { runner } = makeRunner({ publish: async (envelope) => { envelopes.push(envelope); return { status: 'duplicate', mailId: 'mail_1', deliveryCount: 1 }; } });
  const transport = new MockTransport('bot');
  await runner.processEvent(botEvent({ event_id: 'evt_a' }), transport);
  await runner.processEvent(botEvent({ event_id: 'evt_b' }), transport);
  assert.equal(envelopes.length, 2);
  assert.equal(envelopes[0].eventId, envelopes[1].eventId);
  assert.notEqual(envelopes[0].attributes['lark.deliveryEventId'], envelopes[1].attributes['lark.deliveryEventId']);
  assert.equal(transport.localHighWatermark, 'om_message_1');
});

test('publish completion precedes high-watermark commit', async () => {
  const journal = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { runner } = makeRunner({ publish: async () => {
    journal.push('publish-start');
    await gate;
    journal.push('publish-finish');
    return { status: 'accepted' };
  } });
  const transport = new MockTransport('bot', [], journal);
  const pending = runner.processEvent(botEvent(), transport);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(journal, ['publish-start']);
  assert.equal(transport.localHighWatermark, '');
  release();
  await pending;
  assert.deepEqual(journal, ['publish-start', 'publish-finish', ['local-high-watermark', 'om_message_1', 'accepted']]);
});

test('retryable keeps the same eventId, waits, and never advances early', async () => {
  const ids = [];
  const delays = [];
  let attempt = 0;
  const { runner } = makeRunner({
    publish: async (envelope) => {
      ids.push(envelope.eventId);
      attempt += 1;
      return attempt === 1 ? { status: 'retryable', code: 'busy', retryAfterMs: 1200 } : { status: 'accepted' };
    },
    sleep: async (milliseconds) => { delays.push(milliseconds); },
  });
  const transport = new MockTransport('bot');
  assert.equal(await runner.processEvent(botEvent(), transport), 'accepted');
  assert.deepEqual(ids, ['om_message_1', 'om_message_1']);
  assert.deepEqual(delays, [1200]);
  assert.equal(transport.localHighWatermark, 'om_message_1');
});

test('rejected is bounded, skipped, and does not advance either cursor', async () => {
  let calls = 0;
  const { runner, statuses } = makeRunner({ publish: async () => { calls += 1; return { status: 'rejected', code: 'invalid', message: 'bad envelope' }; } });
  const bot = new MockTransport('bot');
  assert.equal(await runner.processEvent(botEvent(), bot), 'rejected');
  assert.equal(bot.localHighWatermark, '');
  const user = new MockTransport('user');
  assert.equal(await runner.processEvent(userMessage(), user), 'rejected');
  assert.equal(user.lastPollingCursor, undefined);
  assert.equal(calls, 2);
  assert.equal(bot.skipped[0][1], 'invalid');
  assert.ok(statuses.some((status) => /will not be retried/.test(status.detail)));
  assert.ok(runner.errors.length <= 20);
});

test('a redelivered rejected message_id is not published as an original retry', async () => {
  let calls = 0;
  const { runner } = makeRunner({ publish: async () => { calls += 1; return { status: 'rejected', code: 'invalid' }; } });
  const transport = new MockTransport('bot');
  await runner.processEvent(botEvent({ event_id: 'evt_first' }), transport);
  await runner.processEvent(botEvent({ event_id: 'evt_redelivery' }), transport);
  assert.equal(calls, 1);
  assert.equal(transport.localHighWatermark, '');
  assert.equal(transport.skipped.at(-1)[1], 'already-rejected');
});

test('publish exceptions use the retryable branch and recover without a new eventId', async () => {
  let calls = 0;
  const ids = [];
  const { runner } = makeRunner({ publish: async (envelope) => {
    calls += 1;
    ids.push(envelope.eventId);
    if (calls === 1) throw new Error('temporary storage failure');
    return { status: 'accepted' };
  } });
  const transport = new MockTransport('bot');
  await runner.processEvent(botEvent(), transport);
  assert.equal(calls, 2);
  assert.deepEqual(ids, ['om_message_1', 'om_message_1']);
  assert.equal(transport.localHighWatermark, 'om_message_1');
});

test('transport disconnect always closes owned resources', async () => {
  const transport = new MockTransport('bot');
  transport.run = async () => { throw new Error('disconnect'); };
  const { runner } = makeRunner();
  await assert.rejects(runner.runTransport(transport), /disconnect/);
  assert.equal(transport.closed, 1);
  assert.equal(runner.activeTransport, undefined);
});

test('reconnect uses exponential backoff and stop aborts the loop', async () => {
  const delays = [];
  const transports = [];
  let runner;
  ({ runner } = makeRunner({
    transportFactory: () => {
      const transport = new MockTransport('bot');
      transport.run = async () => { throw new Error('offline'); };
      transports.push(transport);
      return transport;
    },
    sleep: async (milliseconds) => {
      delays.push(milliseconds);
      if (delays.length === 3) runner.controller.abort();
    },
  }));
  await runner.start();
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.deepEqual(transports.map((transport) => transport.closed), [1, 1, 1]);
});

test('auto falls back to user after a probed bot stream actually fails', async () => {
  const calls = [];
  const cli = {
    async probeBot() { calls.push('probe-bot'); return { identity: 'bot' }; },
    async whoami(identity) {
      calls.push(`whoami-${identity}`);
      return identity === 'bot' ? { identity, appId: 'cli_self' } : { identity, selfOpenId: 'ou_self' };
    },
    async resolveBotOpenId(appId) { calls.push(`bot-open-id-${appId}`); return { openId: 'ou_own_bot', chatId: 'oc_1' }; },
  };
  const config = testConfig({ identityMode: 'auto', conversationAllowlist: ['oc_1'] });
  const selector = new IdentitySelector(cli, config);
  const identities = [];
  let runner;
  ({ runner } = makeRunner({
    config,
    selector,
    transportFactory: (selection) => {
      identities.push(selection.identity);
      const transport = new MockTransport(selection.identity);
      transport.run = async () => {
        if (selection.identity === 'bot') throw new Error('bot stream failed after ready probe');
        runner.controller.abort();
      };
      return transport;
    },
  }));
  await runner.start();
  assert.deepEqual(identities, ['bot', 'user']);
  assert.deepEqual(calls, ['probe-bot', 'whoami-bot', 'bot-open-id-cli_self', 'whoami-user'], 'fallback must not require a second bot probe failure');
});

test('a user transport failure lets auto probe bot again', async () => {
  const calls = [];
  const client = {
    async probeBot() { calls.push('probe-bot'); return { identity: 'bot' }; },
    async whoami(identity) {
      calls.push(`whoami-${identity}`);
      return identity === 'bot' ? { identity, appId: 'cli_self' } : { identity, selfOpenId: 'ou_self' };
    },
    async resolveBotOpenId(appId) { calls.push(`bot-open-id-${appId}`); return { openId: 'ou_own_bot', chatId: 'oc_1' }; },
  };
  const selector = new IdentitySelector(client, testConfig({ identityMode: 'auto', conversationAllowlist: ['oc_1'] }));
  selector.noteTransportFailure('bot', new Error('bot offline'));
  assert.equal((await selector.select()).identity, 'user');
  selector.noteTransportFailure('user', new Error('polling offline'));
  assert.equal((await selector.select()).identity, 'bot');
  assert.deepEqual(calls, ['whoami-user', 'probe-bot', 'whoami-bot', 'bot-open-id-cli_self']);
});

test('connected activity resets reconnect backoff after earlier failures', async () => {
  const delays = [];
  let attempts = 0;
  let runner;
  ({ runner } = makeRunner({
    transportFactory: () => {
      attempts += 1;
      const transport = new MockTransport('bot');
      transport.run = async (_onEvent, { onStatus }) => {
        // Deterministic sequence: fail, fail, connected-fail, fail.
        if (attempts === 3) onStatus({ state: 'connected', detail: 'ready' });
        throw new Error('offline');
      };
      return transport;
    },
    sleep: async (milliseconds) => {
      delays.push(milliseconds);
      if (delays.length === 4) runner.controller.abort();
    },
  }));
  await runner.start();
  assert.deepEqual(delays, [1000, 2000, 1000, 2000]);
});

test('message type allowlist filters before normalize and publish', async () => {
  let publishes = 0;
  const { runner } = makeRunner({
    config: testConfig({ messageTypeAllowlist: ['text'] }),
    publish: async () => { publishes += 1; return { status: 'accepted' }; },
  });
  const transport = new MockTransport('bot');
  assert.equal(await runner.processEvent(botEvent({ message_type: 'image' }), transport), 'filtered');
  assert.equal(publishes, 0);
  assert.equal(runner.typeFiltered, 1);
  assert.deepEqual(transport.skipped.at(-1), ['om_message_1', 'message-type']);
});

test('per-minute event budget drops excess before publish and reports degraded', async () => {
  const published = [];
  const statuses = [];
  const source = {
    async publish(envelope) { published.push(envelope.eventId); return { status: 'accepted' }; },
    setStatus(status) { statuses.push(status); },
  };
  const runner = new LarkMailboxRunner({
    source,
    config: testConfig({ maxEventsPerMinute: 1 }),
    selector: { async select() { return { identity: 'bot' }; } },
    transportFactory: () => new MockTransport(),
    now: () => 1700000000000,
  });
  const transport = new MockTransport('bot');
  assert.equal(await runner.processEvent(botEvent({ message_id: 'om_budget_1' }), transport), 'accepted');
  assert.equal(await runner.processEvent(botEvent({ message_id: 'om_budget_2' }), transport), 'filtered');
  assert.deepEqual(published, ['om_budget_1']);
  assert.equal(runner.rateDropped, 1);
  assert.ok(statuses.some((status) => status.state === 'degraded' && /event budget/.test(status.detail)));
  assert.deepEqual(transport.skipped.at(-1), ['om_budget_2', 'rate-limit']);
});

test('user polling filters real app sender id types without filtering other users', async () => {
  const published = [];
  const { runner } = makeRunner({
    config: testConfig({ identityMode: 'user', conversationAllowlist: ['oc_chat_1'] }),
    publish: async (envelope) => { published.push(envelope.eventId); return { status: 'accepted' }; },
  });
  const transport = new MockTransport('user');
  for (const idType of ['app_id', 'open_bot_id']) {
    const raw = userMessage({
      message_id: `om_app_${idType}`,
      sender: { id: 'cli_self_app', id_type: idType, sender_type: 'app', name: 'Lark app' },
    });
    assert.equal(await runner.processEvent(raw, transport), 'filtered');
  }
  const otherUser = userMessage({
    message_id: 'om_other_user',
    sender: { id: 'ou_other', id_type: 'open_id', sender_type: 'user', name: 'Other user' },
  });
  assert.equal(await runner.processEvent(otherUser, transport), 'accepted');
  assert.deepEqual(published, ['om_other_user']);
});

test('stop is bounded when transport run and close never settle, and late rejection is handled', async () => {
  let rejectRun;
  const transport = new MockTransport('bot');
  transport.run = () => new Promise((_, reject) => { rejectRun = reject; });
  transport.close = () => new Promise(() => {});
  const { runner } = makeRunner({
    transportFactory: () => transport,
    stopTimeoutMs: 5,
  });
  runner.start();
  await new Promise((resolve) => setImmediate(resolve));
  const outcome = await Promise.race([
    runner.stop().then(() => 'stopped'),
    new Promise((resolve) => setTimeout(() => resolve('timed-out'), 100)),
  ]);
  assert.equal(outcome, 'stopped');
  rejectRun(new Error('late transport failure'));
  await new Promise((resolve) => setImmediate(resolve));
});
