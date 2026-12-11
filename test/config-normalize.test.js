import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, RUNTIME_DEFAULTS, checkConfig, checkRuntimeConfig, validateConfig } from '../lib/config.js';
import { hasForbiddenEnvelopeFields, normalizeMessage, passesAllowlists } from '../lib/normalize.js';
import { LARK_SETTINGS } from '../lib/settings.js';
import { botEvent, userMessage } from './helpers.js';

test('Config is a dependency-free Standard Schema with safe defaults', () => {
  const result = Config['~standard'].validate({});
  assert.equal(result.issues, undefined);
  assert.equal(result.value.identityMode, 'auto');
  assert.equal(result.value.sourceInstance, 'main');
  assert.deepEqual(result.value.accountAllowlist, []);
  assert.equal(result.value.maxTextBytes, 32768);
});

test('config rejects secret fields, malformed identities and duplicate allowlists', () => {
  assert.ok(checkConfig({ appSecret: 'do-not-accept' }).issues);
  assert.ok(checkConfig({ identityMode: 'sideways' }).issues);
  assert.ok(checkConfig({ enabled: true, identityMode: 'user' }).issues);
  assert.ok(checkConfig({ accountAllowlist: ['ou_a', 'ou_a'] }).issues);
  assert.ok(checkConfig({ reconnectInitialMs: 2000, reconnectMaxMs: 1000 }).issues);
  assert.equal(validateConfig({ identityMode: 'user', conversationAllowlist: ['oc_1'] }).identityMode, 'user');
});

test('flat bot events use message_id and convert epoch seconds to offset ISO', () => {
  const envelope = normalizeMessage(botEvent(), { identityMode: 'bot', maxTextBytes: 1024 });
  assert.equal(envelope.eventId, 'om_message_1');
  assert.equal(envelope.occurredAt, '2023-11-14T22:13:20+00:00');
  assert.equal(envelope.attributes['lark.deliveryEventId'], 'evt_delivery_1');
  assert.equal(envelope.attributes['lark.identityMode'], 'bot');
  assert.equal(envelope.actor.externalId, 'ou_alice');
  assert.equal(envelope.conversation.threadId, 'omt_thread_1');
  assert.equal(envelope.actionRef, 'om_message_1');
  assert.equal(hasForbiddenEnvelopeFields(envelope), false);
  assert.throws(() => normalizeMessage(botEvent({ message_id: '', id: '' }), { identityMode: 'bot' }), /message_id/);
});

test('user history messages normalize to the same envelope with millisecond time and sender name', () => {
  const envelope = normalizeMessage(userMessage(), { identityMode: 'user', maxTextBytes: 1024 });
  assert.equal(envelope.eventId, 'om_user_message_1');
  assert.equal(envelope.occurredAt, '2023-11-14T22:13:20.123+00:00');
  assert.equal(envelope.actor.displayName, 'Alice');
  assert.equal(envelope.content.text, 'from user polling');
  assert.equal(envelope.attributes['lark.threadRootOnly'], true);
  assert.equal(hasForbiddenEnvelopeFields(envelope), false);
});

test('ISO occurredAt is normalized and UTF-8 text is truncated within its byte budget', () => {
  const iso = normalizeMessage(userMessage({ create_time: '2026-11-05T12:20:00+08:00' }), { identityMode: 'user' });
  assert.equal(iso.occurredAt, '2026-11-05T04:20:00+00:00');
  const envelope = normalizeMessage(botEvent({ content: '编译失败'.repeat(20) }), { identityMode: 'bot', maxTextBytes: 64 });
  assert.equal(envelope.attributes['lark.truncated'], true);
  assert.ok(Buffer.byteLength(envelope.content.text, 'utf8') <= 64);
  assert.ok(!envelope.content.text.endsWith('\uFFFD'));
});

test('allowlists are ANDed and empty lists do not restrict bot events', () => {
  const envelope = normalizeMessage(botEvent(), { identityMode: 'bot' });
  assert.equal(passesAllowlists(envelope, [], []), true);
  assert.equal(passesAllowlists(envelope, ['ou_alice'], ['oc_chat_1']), true);
  assert.equal(passesAllowlists(envelope, ['ou_other'], ['oc_chat_1']), false);
  assert.equal(passesAllowlists(envelope, ['ou_alice'], ['oc_other']), false);
});

test('runtime source config is disabled and closed by default', () => {
  assert.equal(RUNTIME_DEFAULTS.enabled, false);
  const result = checkRuntimeConfig({});
  assert.equal(result.issues, undefined);
  assert.equal(result.value.enabled, false);
  assert.deepEqual(result.value.conversationAllowlist, []);
});

test('bot identity accepts an empty conversation list while user/auto still require one', () => {
  const bot = checkRuntimeConfig({ enabled: true, identityMode: 'bot' });
  assert.equal(bot.issues, undefined);
  assert.deepEqual(bot.value.conversationAllowlist, []);
  const user = checkRuntimeConfig({ enabled: true, identityMode: 'user' });
  assert.ok(user.issues.some((entry) => /conversationAllowlist/.test(entry.path?.[0] || entry.message)));
  const auto = checkRuntimeConfig({ enabled: true, identityMode: 'auto' });
  assert.ok(auto.issues.some((entry) => /conversationAllowlist/.test(entry.path?.[0] || entry.message)));
  const valid = checkRuntimeConfig({
    enabled: true,
    identityMode: 'bot',
    conversationAllowlist: ['oc_allowed'],
    messageTypeAllowlist: ['text'],
  });
  assert.equal(valid.issues, undefined);
  assert.equal(valid.value.conversationAllowlist[0], 'oc_allowed');
});

test('runtime source config rejects secret and static fields plus empty message types', () => {
  assert.ok(checkRuntimeConfig({ appSecret: 'no', enabled: false }).issues);
  assert.ok(checkRuntimeConfig({ enabled: false, messageTypeAllowlist: [] }).issues);
  assert.ok(checkRuntimeConfig({ enabled: false, cliPath: 'somewhere' }).issues);
});

test('legacy oversized text budgets clamp to the Mailbox 65536-byte ceiling everywhere', () => {
  const staticResult = checkConfig({ maxTextBytes: 1048576 });
  const runtimeResult = checkRuntimeConfig({ maxTextBytes: 1048576 });
  assert.equal(staticResult.issues, undefined);
  assert.equal(runtimeResult.issues, undefined);
  assert.equal(staticResult.value.maxTextBytes, 65536);
  assert.equal(runtimeResult.value.maxTextBytes, 65536);
  const field = LARK_SETTINGS.groups.flatMap((group) => group.fields).find((entry) => entry.key === 'maxTextBytes');
  assert.equal(field.max, 65536);
  const envelope = normalizeMessage(botEvent({ content: 'x'.repeat(70000) }), { identityMode: 'bot', maxTextBytes: 1048576 });
  assert.ok(Buffer.byteLength(envelope.content.text, 'utf8') <= 65536);
  assert.equal(envelope.attributes['lark.truncated'], true);
});
