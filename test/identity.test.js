import test from 'node:test';
import assert from 'node:assert/strict';
import { IdentitySelector } from '../lib/source.js';
import { testConfig } from './helpers.js';

function cli({ botError, userError, calls = [] } = {}) {
  return {
    calls,
    async probeBot() {
      calls.push('probe-bot');
      if (botError) throw new Error(botError);
      return { identity: 'bot' };
    },
    async whoami(identity) {
      calls.push(`whoami-${identity}`);
      if (userError) throw new Error(userError);
      return { identity, selfOpenId: 'ou_self' };
    },
  };
}

test('explicit user selects degraded polling without probing bot', async () => {
  const client = cli();
  const selector = new IdentitySelector(client, testConfig({ identityMode: 'user', conversationAllowlist: ['oc_1'] }));
  const selected = await selector.select();
  assert.equal(selected.identity, 'user');
  assert.equal(selected.selfOpenId, 'ou_self');
  assert.match(selected.detail, /degraded/);
  assert.deepEqual(client.calls, ['whoami-user']);
});

test('explicit bot probes real-time prerequisites', async () => {
  const client = cli();
  const selector = new IdentitySelector(client, testConfig({ identityMode: 'bot' }));
  assert.equal((await selector.select()).identity, 'bot');
  assert.deepEqual(client.calls, ['probe-bot']);
});

test('auto prefers bot and never delegates identity choice to CLI auto', async () => {
  const client = cli();
  const selector = new IdentitySelector(client, testConfig({ identityMode: 'auto' }));
  assert.equal((await selector.select()).identity, 'bot');
  assert.deepEqual(client.calls, ['probe-bot']);
});

test('auto falls back to allowlisted user polling with a visible reason', async () => {
  const client = cli({ botError: 'missing bot scope' });
  const selector = new IdentitySelector(client, testConfig({ identityMode: 'auto', conversationAllowlist: ['oc_1'] }));
  const selected = await selector.select();
  assert.equal(selected.identity, 'user');
  assert.match(selected.detail, /bot unavailable/);
  assert.deepEqual(client.calls, ['probe-bot', 'whoami-user']);
});

test('auto reports a real degradation when neither identity can listen', async () => {
  const noChats = new IdentitySelector(cli({ botError: 'no bot' }), testConfig({ identityMode: 'auto' }));
  await assert.rejects(noChats.select(), /no listener/);
  const noUser = new IdentitySelector(cli({ botError: 'no bot', userError: 'no user' }), testConfig({ identityMode: 'auto', conversationAllowlist: ['oc_1'] }));
  await assert.rejects(noUser.select(), /no listener/);
});
