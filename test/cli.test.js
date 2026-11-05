import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCliEnvelope, LarkCli, resolveCliTarget } from '../lib/cli.js';

test('Windows default resolves the native CLI executable, not a shell wrapper', () => {
  const target = resolveCliTarget({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\Example\\AppData\\Roaming' },
    fileExists: (candidate) => candidate.endsWith('lark-cli.exe'),
  });
  assert.ok(target.command.endsWith('bin\\lark-cli.exe'));
  assert.deepEqual(target.prefix, []);
});

test('user polling command is read-only and uses offset ISO without resource downloads', async () => {
  let invocation;
  const cli = new LarkCli({
    profile: 'profile_1',
    executor: async (args) => {
      invocation = args;
      return { ok: true, data: { messages: [], has_more: false, page_token: '' } };
    },
  });
  await cli.listMessages({ chatId: 'oc_1', startMs: 1700000000000, pageToken: 'opaque+/=' });
  assert.deepEqual(invocation.slice(0, 5), ['--profile', 'profile_1', 'im', '+chat-messages-list', '--as']);
  assert.ok(invocation.includes('--no-reactions'));
  assert.ok(invocation.includes('2023-11-14T22:13:20+00:00'));
  assert.ok(invocation.includes('opaque+/='));
  assert.equal(invocation.includes('--download-resources'), false);
  assert.equal(invocation.includes('--page-all'), false);
});

test('chat candidates are ordered by recent activity', async () => {
  const calls = [];
  const cli = new LarkCli({
    executor: async (args) => {
      calls.push(args);
      return { ok: true, data: { chats: [], has_more: false, page_token: '' } };
    },
  });
  await cli.listChats({});
  await cli.listChats({ query: 'build' });
  assert.ok(calls[0].includes('active_time'));
  assert.ok(calls[0].includes('p2p,group'));
  assert.ok(calls[1].includes('update_time'));
});

test('bot probe requires an actually ready dry-run decision', async () => {
  const cli = new LarkCli({ executor: async () => ({
    ok: true,
    data: { decision: { identity: 'bot', status: 'ready', preconditions: [{ name: 'credentials_available', status: 'ok' }] } },
  }) });
  assert.equal((await cli.probeBot()).identity, 'bot');
  const notReady = new LarkCli({ executor: async () => ({ ok: true, data: { decision: { identity: 'bot', status: 'blocked' } } }) });
  await assert.rejects(notReady.probeBot(), /ready/);
});

test('whoami success envelope without ok is accepted while explicit errors fail', () => {
  const whoami = decodeCliEnvelope(JSON.stringify({
    identity: 'user',
    available: true,
    tokenStatus: 'ready',
    onBehalfOf: { openId: 'ou_hidden' },
  }));
  assert.equal(whoami.available, true);
  assert.equal(whoami.identity, 'user');
  assert.throws(
    () => decodeCliEnvelope(JSON.stringify({ ok: false, error: { type: 'auth', message: 'expired' } })),
    /auth: expired/,
  );
  assert.throws(() => decodeCliEnvelope('not json'), /non-JSON/);
});
