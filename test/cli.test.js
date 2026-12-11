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

test('bot self open_id is resolved from the app_id of the bot member entry', async () => {
  const calls = [];
  const cli = new LarkCli({
    executor: async (args) => {
      calls.push(args.join(' '));
      if (args.includes('+chat-list')) return { ok: true, data: { chats: [{ chat_id: 'oc_probe' }] } };
      return { ok: true, data: { bots: [{ app_id: 'cli_other', member_id: 'ou_other' }, { app_id: 'cli_self', member_id: 'ou_self' }] } };
    },
  });
  const resolved = await cli.resolveBotOpenId('cli_self');
  assert.deepEqual(resolved, { openId: 'ou_self', chatId: 'oc_probe' });
  assert.match(calls[0], /im \+chat-list --as bot --page-size 1/);
  assert.match(calls[1], /im \+chat-members-list --as bot --chat-id oc_probe --member-types bot/);
});

test('bot self open_id resolution degrades to empty when nothing matches', async () => {
  const cli = new LarkCli({
    executor: async (args) => (args.includes('+chat-list')
      ? { ok: true, data: { chats: [] } }
      : { ok: true, data: { bots: [] } }),
  });
  assert.deepEqual(await cli.resolveBotOpenId('cli_self'), { openId: '', chatId: '' });
  assert.deepEqual(await cli.resolveBotOpenId(''), { openId: '', chatId: '' });
});

test('whoami keeps the bot appId next to the user open_id', async () => {
  const cli = new LarkCli({
    executor: async () => ({ available: true, identity: 'bot', appId: 'cli_self', tokenStatus: 'ready' }),
  });
  const info = await cli.whoami('bot');
  assert.equal(info.appId, 'cli_self');
  assert.equal(info.selfOpenId, '');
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
