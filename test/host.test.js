import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, createRunner, inject } from '../index.js';
import { abortableDelay } from '../lib/util.js';
import { botEvent, MockTransport } from './helpers.js';

function host() {
  const registration = {};
  const effects = [];
  const listeners = [];
  let runtimeConfig = {
    enabled: true,
    identityMode: 'bot',
    conversationAllowlist: ['oc_test'],
    accountAllowlist: [],
    messageTypeAllowlist: ['text'],
    maxEventsPerMinute: 60,
    maxTextBytes: 32768,
    pollIntervalMs: 15000,
  };
  const source = {
    disposed: 0,
    statuses: [],
    async publish() { return { status: 'accepted' }; },
    setStatus(status) { this.statuses.push(status); },
    dispose() { this.disposed += 1; },
    getConfig() { return { ...runtimeConfig }; },
    onConfigChange(listener) { listeners.push(listener); return () => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1); }; },
  };
  const ctx = {
    agentMailbox: {
      registerSource(definition) {
        registration.definition = definition;
        return source;
      },
    },
    effect(registrar) {
      const dispose = registrar();
      if (typeof dispose === 'function') effects.push(dispose);
    },
  };
  return {
    ctx,
    registration,
    effects,
    source,
    setRuntimeConfig(next) { runtimeConfig = next; },
    async emitConfig(next) {
      runtimeConfig = next;
      for (const listener of [...listeners]) await listener({ ...runtimeConfig }, { revision: 1 });
    },
  };
}

test('Host registration is limited to the frozen Mailbox source contract', () => {
  const { ctx, registration } = host();
  const { runner } = createRunner(ctx, {}, {
    selector: { async select() { return { identity: 'bot' }; } },
    transportFactory: () => new MockTransport(),
  });
  assert.deepEqual(inject, ['agentMailbox']);
  assert.equal(registration.definition.sourceId, 'lark');
  assert.equal(registration.definition.instance, 'main');
  assert.deepEqual(registration.definition.capabilities, { reply: false, threadContext: false });
  for (const field of ['handling', 'targetSessionId', 'read', 'unread']) {
    assert.equal(Object.hasOwn(registration.definition, field), false);
  }
  return runner.stop();
});

test('Context teardown aborts the listener, closes transport and disposes source', async () => {
  const { ctx, effects, source } = host();
  const transport = new MockTransport('bot');
  transport.run = async (_onEvent, { signal }) => { await abortableDelay(60000, signal); };
  await apply(ctx, {}, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => transport,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(effects.length, 1);
  await effects[0]();
  assert.equal(transport.closed, 1);
  assert.equal(source.disposed, 1);
});

test('Host activation rejects unknown secret config before registration', async () => {
  const { ctx, registration } = host();
  await assert.rejects(() => apply(ctx, { appSecret: 'not-allowed' }), /unknown config field/);
  assert.equal(registration.definition, undefined);
});

test('disabled source config registers settings without starting a listener', async () => {
  const { ctx, effects, source, setRuntimeConfig, registration } = host();
  setRuntimeConfig({
    enabled: false,
    identityMode: 'auto',
    conversationAllowlist: [],
    accountAllowlist: [],
    messageTypeAllowlist: ['text'],
    maxEventsPerMinute: 60,
    maxTextBytes: 32768,
    pollIntervalMs: 15000,
  });
  await apply(ctx, {}, {
    selector: { async select() { throw new Error('must not select an identity while disabled'); } },
    transportFactory: () => { throw new Error('must not create a transport while disabled'); },
  });
  assert.equal(registration.definition.settings.version, 1);
  assert.equal(registration.definition.defaultConfig.enabled, false);
  assert.ok(source.statuses.some((status) => status.state === 'disconnected' && /disabled/.test(status.detail)));
  await effects[0]();
  assert.equal(source.disposed, 1);
});

test('subscription scope validates against configured Lark conversations', async () => {
  const { ctx, effects, setRuntimeConfig, registration } = host();
  setRuntimeConfig({
    enabled: false,
    identityMode: 'auto',
    conversationAllowlist: ['oc_allowed'],
    accountAllowlist: [],
    messageTypeAllowlist: ['text'],
    maxEventsPerMinute: 60,
    maxTextBytes: 32768,
    pollIntervalMs: 15000,
  });
  await apply(ctx, {}, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => { throw new Error('disabled source has no transport'); },
  });
  assert.equal(typeof registration.definition.validateSubscription, 'function');
  assert.doesNotThrow(() => registration.definition.validateSubscription({ sourceId: 'lark', conversationIds: ['oc_allowed'] }));
  assert.throws(() => registration.definition.validateSubscription({ sourceId: 'lark', conversationIds: ['oc_blocked'] }), /outside the Lark source scope/);
  assert.doesNotThrow(() => registration.definition.validateSubscription({ sourceId: 'lark' }));
  await effects[0]();
});

test('bot identity with an empty conversation list starts the all-conversation listener', async () => {
  const { ctx, effects, source, setRuntimeConfig, registration } = host();
  setRuntimeConfig({
    enabled: true,
    identityMode: 'bot',
    conversationAllowlist: [],
    accountAllowlist: [],
    messageTypeAllowlist: ['text'],
    maxEventsPerMinute: 60,
    maxTextBytes: 32768,
    pollIntervalMs: 15000,
  });
  const transports = [];
  await apply(ctx, {}, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => {
      const transport = new MockTransport('bot');
      transport.run = async (_onEvent, { signal }) => { await abortableDelay(60000, signal); };
      transports.push(transport);
      return transport;
    },
  });
  assert.equal(transports.length, 1);
  const fields = registration.definition.settings.groups.flatMap((group) => group.fields);
  const conversations = fields.find((field) => field.key === 'conversationAllowlist');
  assert.deepEqual(conversations.visibleWhen, { key: 'identityMode', in: ['user', 'auto'] });
  assert.ok(source.statuses.some((status) => /starting/.test(status.detail)));
  await effects[0]();
});

test('bot subscription scope accepts conversations outside the saved allowlist', async () => {
  const { ctx, effects, setRuntimeConfig, registration } = host();
  setRuntimeConfig({
    enabled: false,
    identityMode: 'bot',
    conversationAllowlist: [],
    accountAllowlist: [],
    messageTypeAllowlist: ['text'],
    maxEventsPerMinute: 60,
    maxTextBytes: 32768,
    pollIntervalMs: 15000,
  });
  await apply(ctx, {}, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => { throw new Error('disabled source has no transport'); },
  });
  assert.doesNotThrow(() => registration.definition.validateSubscription({ sourceId: 'lark', conversationIds: ['oc_any_bot_chat'] }));
  await effects[0]();
});

test('saving enabled settings starts a listener and saving disabled stops it', async () => {
  const { ctx, effects, source, setRuntimeConfig, emitConfig } = host();
  const disabled = {
    enabled: false,
    identityMode: 'bot',
    conversationAllowlist: [],
    accountAllowlist: [],
    messageTypeAllowlist: ['text'],
    maxEventsPerMinute: 60,
    maxTextBytes: 32768,
    pollIntervalMs: 15000,
  };
  setRuntimeConfig(disabled);
  const transports = [];
  await apply(ctx, {}, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => {
      const transport = new MockTransport('bot');
      transport.run = async (_onEvent, { signal }) => { await abortableDelay(60000, signal); };
      transports.push(transport);
      return transport;
    },
  });
  assert.equal(transports.length, 0);
  await emitConfig({ ...disabled, enabled: true, conversationAllowlist: ['oc_allowed'] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(transports.length, 1);
  assert.ok(source.statuses.some((status) => status.state === 'degraded' && /starting/.test(status.detail)));
  await emitConfig({ ...disabled, enabled: false, conversationAllowlist: ['oc_allowed'] });
  assert.equal(transports[0].closed, 1);
  assert.ok(source.statuses.at(-1).state === 'disconnected');
  await effects[0]();
  assert.equal(source.disposed, 1);
});

test('Lark auth and chat-discovery actions return safe data-only payloads', async () => {
  const { ctx, registration, effects, setRuntimeConfig } = host();
  setRuntimeConfig({
    enabled: false,
    identityMode: 'bot',
    conversationAllowlist: [],
    accountAllowlist: [],
    messageTypeAllowlist: ['text'],
    maxEventsPerMinute: 60,
    maxTextBytes: 32768,
    pollIntervalMs: 15000,
  });
  const fakeCli = {
    async whoami(identity) {
      if (identity === 'bot') throw new Error('bot token unavailable');
      return { identity, selfOpenId: 'ou_123456789', displayName: 'Alice', tokenStatus: 'ready', detail: 'user identity ready' };
    },
    async listChats(input) {
      assert.equal(input.query, 'build');
      return { chats: [{ chatId: 'oc_build', name: 'Build Group', description: 'group' }], hasMore: false, nextToken: '', searching: true };
    },
  };
  await apply(ctx, {}, { createCli: () => fakeCli });
  const auth = await registration.definition.actions.authStatus();
  assert.equal(auth.identities.find((entry) => entry.id === 'user').available, true);
  assert.equal(auth.identities.find((entry) => entry.id === 'bot').available, false);
  assert.equal(auth.identities.find((entry) => entry.id === 'user').account, 'Alice');
  const chats = await registration.definition.actions.listChats({ query: 'build' });
  assert.deepEqual(chats.items, [{ value: 'oc_build', label: 'Build Group', description: 'group' }]);
  await effects[0]();
});

test('Settings runtime defaults do not erase a static account allowlist', async () => {
  const { ctx, effects, source, setRuntimeConfig, emitConfig } = host();
  setRuntimeConfig({ ...source.getConfig(), enabled: false });
  const published = [];
  source.publish = async (envelope) => { published.push(envelope.actor.externalId); return { status: 'accepted' }; };
  let receive;
  const transport = new MockTransport('bot');
  transport.run = async (onEvent, { signal }) => {
    receive = onEvent;
    await abortableDelay(60000, signal);
  };
  await apply(ctx, { accountAllowlist: ['ou_alice'] }, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => transport,
  });
  await emitConfig({ ...source.getConfig(), enabled: true });
  try {
    await receive(botEvent({ message_id: 'om_alice', sender_id: 'ou_alice' }));
    await receive(botEvent({ message_id: 'om_mallory', sender_id: 'ou_mallory' }));
    assert.deepEqual(published, ['ou_alice']);
  } finally {
    await effects[0]();
  }
});

test('static and runtime account allowlists compose as a non-widening intersection', async () => {
  const { ctx, effects, source, setRuntimeConfig } = host();
  setRuntimeConfig({ ...source.getConfig(), accountAllowlist: ['ou_shared', 'ou_runtime'] });
  const published = [];
  source.publish = async (envelope) => { published.push(envelope.actor.externalId); return { status: 'accepted' }; };
  let receive;
  const transport = new MockTransport('bot');
  transport.run = async (onEvent, { signal }) => {
    receive = onEvent;
    await abortableDelay(60000, signal);
  };
  await apply(ctx, { accountAllowlist: ['ou_static', 'ou_shared'] }, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => transport,
  });
  try {
    for (const sender of ['ou_static', 'ou_shared', 'ou_runtime']) {
      await receive(botEvent({ message_id: `om_${sender}`, sender_id: sender }));
    }
    assert.deepEqual(published, ['ou_shared']);
  } finally {
    await effects[0]();
  }
});

test('an immediately delivered Settings revision is serialized after initial startup', async () => {
  const { ctx, effects, source } = host();
  let saved;
  const onConfigChange = source.onConfigChange.bind(source);
  source.onConfigChange = (listener) => {
    const off = onConfigChange(listener);
    saved = listener({ ...source.getConfig(), maxEventsPerMinute: 2 }, { revision: 2 });
    return off;
  };
  const transports = [];
  const applying = apply(ctx, {}, {
    selector: { async select() { return { identity: 'bot', detail: 'mock' }; } },
    transportFactory: () => {
      const transport = new MockTransport('bot');
      transport.run = (_onEvent, { signal }) => new Promise((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, { once: true });
      });
      transports.push(transport);
      return transport;
    },
  });
  await applying;
  await saved;
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.equal(transports.length, 2);
    assert.equal(transports.filter((transport) => transport.closed === 0).length, 1, 'only the latest runner may remain active');
    assert.equal(transports[0].closed, 1, 'the superseded initial runner is stopped');
  } finally {
    await effects[0]();
  }
  assert.ok(transports.every((transport) => transport.closed === 1), 'teardown leaves no orphaned runner');
});
