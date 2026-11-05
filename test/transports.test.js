import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { BotEventTransport, ndjsonRecords, UserPollingTransport } from '../lib/transports.js';
import { botEvent, userMessage } from './helpers.js';
import { LarkCli } from '../lib/cli.js';

test('user polling establishes a latest baseline without publishing backlog', async () => {
  const old = userMessage({ message_id: 'om_old', create_time: '1699999999' });
  const latest = userMessage({ message_id: 'om_latest', create_time: '1700000000' });
  const fresh = userMessage({ message_id: 'om_fresh', create_time: '1700000001' });
  const calls = [];
  const cli = {
    async listMessages(args) {
      calls.push(args);
      if (args.order === 'desc') return { messages: [latest, old], hasMore: false, nextToken: '' };
      return { messages: [latest, fresh], hasMore: false, nextToken: '' };
    },
  };
  const emitted = [];
  let transport;
  transport = new UserPollingTransport(cli, {
    conversationAllowlist: ['oc_chat_1'],
    now: () => 1699999990000,
    delay: async () => transport.controller.abort(),
  });
  await transport.run(async (raw) => {
    emitted.push(raw.message_id);
    transport.commitPollingCursor(raw);
  });
  assert.deepEqual(emitted, ['om_fresh']);
  assert.equal(calls[0].order, 'desc');
  assert.equal(calls[0].startMs, undefined);
  assert.equal(calls[1].order, 'asc');
  assert.equal(calls[1].startMs, 1700000000000);
  assert.equal(transport.lastPollingCursor.createTimeMs, 1700000001000);
});

test('baseline pages collect every same-cursor ID before any new message is emitted', async () => {
  const time = '1700000000';
  const baseline = Array.from({ length: 51 }, (_, index) => userMessage({ message_id: `om_base_${index}`, create_time: time }));
  const older = userMessage({ message_id: 'om_older', create_time: '1699999999' });
  const fresh = userMessage({ message_id: 'om_fresh', create_time: '1700000001' });
  const calls = [];
  const cli = {
    async listMessages(args) {
      calls.push(args);
      if (args.order === 'desc' && !args.pageToken) return { messages: baseline.slice(0, 50), hasMore: true, nextToken: 'baseline-2' };
      if (args.order === 'desc') return { messages: [baseline[50], older], hasMore: true, nextToken: 'baseline-3' };
      return { messages: [...baseline, older, fresh], hasMore: false, nextToken: '' };
    },
  };
  const emitted = [];
  let transport;
  transport = new UserPollingTransport(cli, {
    conversationAllowlist: ['oc_chat_1'],
    delay: async () => transport.controller.abort(),
  });
  await transport.run(async (raw) => {
    assert.equal(transport.state('oc_chat_1').baselineIds.size, 51, 'all 51 same-time IDs are known before publish');
    emitted.push(raw.message_id);
    transport.commitPollingCursor(raw);
  });
  assert.deepEqual(emitted, ['om_fresh']);
  assert.equal(calls.filter((call) => call.order === 'desc').length, 2);
  assert.equal(calls[1].pageToken, 'baseline-2');
  assert.equal(calls[2].startMs, 1700000000000);
});

test('uncertain same-time baseline is rejected before polling can publish backlog', async () => {
  const calls = [];
  const cli = {
    async listMessages(args) {
      calls.push(args);
      return {
        messages: [userMessage({ message_id: 'om_same_time', create_time: '1700000000' })],
        hasMore: true,
        nextToken: 'still-same-time',
      };
    },
  };
  let published = 0;
  const transport = new UserPollingTransport(cli, {
    conversationAllowlist: ['oc_chat_1'],
    pollPageLimit: 1,
  });
  await assert.rejects(transport.run(async () => { published += 1; }), /baseline uncertain/);
  assert.equal(published, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].order, 'desc');
});

test('asc continuation survives the per-round page limit and eventually drains later messages', async () => {
  const latest = userMessage({ message_id: 'om_latest', create_time: '1700000000' });
  const first = userMessage({ message_id: 'om_first', create_time: '1700000001' });
  const second = userMessage({ message_id: 'om_second', create_time: '1700000002' });
  const calls = [];
  const cli = {
    async listMessages(args) {
      calls.push(args);
      if (args.order === 'desc') return { messages: [latest], hasMore: false, nextToken: '' };
      if (!args.pageToken) return { messages: [first], hasMore: true, nextToken: 'asc-page-2' };
      assert.equal(args.pageToken, 'asc-page-2');
      return { messages: [second], hasMore: false, nextToken: '' };
    },
  };
  const emitted = [];
  let rounds = 0;
  let transport;
  transport = new UserPollingTransport(cli, {
    conversationAllowlist: ['oc_chat_1'],
    pollPageLimit: 1,
    delay: async () => {
      rounds += 1;
      if (rounds === 2) transport.controller.abort();
    },
  });
  await transport.run(async (raw) => {
    emitted.push(raw.message_id);
    transport.commitPollingCursor(raw);
  });
  assert.deepEqual(emitted, ['om_first', 'om_second']);
  const ascCalls = calls.filter((call) => call.order === 'asc');
  assert.equal(ascCalls.length, 2);
  assert.equal(ascCalls[0].pageToken, '');
  assert.equal(ascCalls[1].pageToken, 'asc-page-2');
  assert.equal(ascCalls[1].startMs, ascCalls[0].startMs, 'continuation keeps the original query start');
  assert.equal(transport.state('oc_chat_1').continuation, undefined);
});

test('invalid continuation token stays degraded without restarting or skipping the query', async () => {
  const latest = userMessage({ message_id: 'om_latest', create_time: '1700000000' });
  const transport = new UserPollingTransport({
    async listMessages(args) {
      if (args.order === 'desc') return { messages: [latest], hasMore: false, nextToken: '' };
      return { messages: [], hasMore: true, nextToken: args.pageToken || '' };
    },
  }, { conversationAllowlist: ['oc_chat_1'] });
  await transport.baseline('oc_chat_1', new AbortController().signal);
  const statuses = [];
  await transport.pollChat('oc_chat_1', async () => {}, new AbortController().signal, (status) => statuses.push(status));
  const state = transport.state('oc_chat_1');
  assert.equal(state.continuation.startMs, 1700000000000);
  assert.equal(state.continuation.pageToken, '');
  assert.ok(statuses.some((status) => status.state === 'degraded' && /retaining position/.test(status.detail)));
});

test('user skipped messages do not advance the real polling time cursor', async () => {
  const latest = userMessage({ message_id: 'om_latest', create_time: '1700000000' });
  const cli = { async listMessages() { return { messages: [latest], hasMore: false, nextToken: '' }; } };
  const transport = new UserPollingTransport(cli, { conversationAllowlist: ['oc_chat_1'] });
  await transport.baseline('oc_chat_1', new AbortController().signal);
  const before = transport.state('oc_chat_1').cursorMs;
  transport.markSkipped(userMessage({ message_id: 'om_rejected', create_time: '1700000002' }));
  assert.equal(transport.state('oc_chat_1').cursorMs, before);
  assert.equal(transport.lastPollingCursor, undefined);
});

test('bounded NDJSON parser reports oversized records and resumes at the next line', async () => {
  const stream = Readable.from([
    Buffer.from(`{"message_id":"${'x'.repeat(100)}"}\n`),
    Buffer.from('{"message_id":"om_ok"}\n'),
  ]);
  const records = [];
  for await (const record of ndjsonRecords(stream, { maxBytes: 32 })) records.push(record);
  assert.ok(records[0].error);
  assert.deepEqual(JSON.parse(records[1].line), { message_id: 'om_ok' });
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.kill = (signal) => {
    child.kills.push(signal);
    child.signalCode = signal;
    child.stdout.end();
    child.emit('close', null, signal);
    return true;
  };
  return child;
}

test('real bot transport spawns without a shell, parses NDJSON and observes ready', async () => {
  const child = fakeChild();
  let invocation;
  const cli = new LarkCli({ profile: 'profile_1' });
  const transport = new BotEventTransport(cli, {
    spawnImpl(command, args, options) {
      invocation = { command, args, options };
      return child;
    },
  });
  const events = [];
  const statuses = [];
  const pending = transport.run(async (raw) => { events.push(raw); }, { onStatus: (status) => statuses.push(status) });
  child.stderr.write('[event] ready event_key=im.message.receive_v1\n');
  child.stdout.write(JSON.stringify(botEvent()) + '\n');
  child.stdout.end();
  child.exitCode = 1;
  setImmediate(() => child.emit('close', 1, null));
  await assert.rejects(pending, /disconnected/);
  assert.equal(events[0].message_id, 'om_message_1');
  assert.ok(statuses.some((status) => status.state === 'connected' && /local-high-watermark/.test(status.detail)));
  assert.equal(invocation.options.shell, false);
  assert.deepEqual(invocation.args.slice(0, 5), ['--profile', 'profile_1', 'event', 'consume', 'im.message.receive_v1']);
  assert.equal(invocation.options.stdio[0], 'pipe', 'unbounded consume stdin stays open');
});

test('bot close uses graceful stdin EOF and cleans up without an immediate kill', async () => {
  const child = fakeChild();
  child.stdin.on('finish', () => {
    child.exitCode = 0;
    child.stdout.end();
    setImmediate(() => child.emit('close', 0, null));
  });
  const transport = new BotEventTransport(new LarkCli(), {
    processStopGraceMs: 10000,
    spawnImpl: () => child,
  });
  const pending = transport.run(async () => {});
  await new Promise((resolve) => setImmediate(resolve));
  await transport.close();
  await pending;
  assert.deepEqual(child.kills, []);
  assert.equal(transport.child, undefined);
  assert.equal(transport.stopTimers.length, 0);
});
