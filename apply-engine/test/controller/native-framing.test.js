import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { encodeNativeMessage, decodeNativeMessages } from '../../src/controller/native-framing.js';
import { redactDiagnostic, runNativeHost } from '../../src/controller/native-host.js';

async function decode(chunks) {
  const values = [];
  for await (const value of decodeNativeMessages(Readable.from(chunks))) values.push(value);
  return values;
}
test('native frames use four-byte little-endian lengths and handle split/coalesced messages', async () => {
  const message = { id: '1', type: 'PING', payload: {} };
  const frame = encodeNativeMessage(message);
  assert.equal(frame.readUInt32LE(0), frame.length - 4);
  assert.deepEqual(await decode([frame.subarray(0, 2), frame.subarray(2, 7), Buffer.concat([frame.subarray(7), frame])]), [message, message]);
});
test('native framing rejects malformed, truncated and oversized frames without echoing input', async () => {
  for (const bytes of [Buffer.from([0, 0, 0, 0]), Buffer.from([255, 255, 255, 255]), Buffer.from([1, 0]), Buffer.from([9, 0, 0, 0, 123]), Buffer.from([1, 0, 0, 0, 123])]) {
    await assert.rejects(decode([bytes]), /Native frame/);
  }
  assert.throws(() => encodeNativeMessage({ x: 'a'.repeat(1024 * 1024) }), /Native frame/);
});
test('native host frames every reply and keeps secret exceptions off stderr and stdout', async () => {
  const output = [], diagnostics = [];
  const sink = chunks => new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  const requests = [1, 2, 3].map(id => ({ id: String(id), type: 'PING', payload: {} }));
  await runNativeHost({ input: Readable.from([Buffer.concat(requests.map(encodeNativeMessage))]), output: sink(output), diagnostics: sink(diagnostics), service: { async handle(message) { if (message.id === '2') throw new Error('secret body'); return { pong: true }; } } });
  const replies = await decode(output);
  assert.deepEqual(replies.map(reply => reply.id), ['1', '2', '3']);
  assert.equal(replies[1].error.code, 'REQUEST_FAILED');
  assert.equal(Buffer.concat([...output, ...diagnostics]).includes('secret body'), false);
});

test('native executable PING works without loading real application services', async () => {
  const { spawn } = await import('node:child_process');
  const child = spawn(new URL('../../src/controller/native-host.js', import.meta.url).pathname, [], { env: { ...process.env, APPLICATION_POLICY_PATH: '/does-not-exist/native-test-policy' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = [], diagnostics = [];
  child.stdout.on('data', bytes => output.push(bytes));
  child.stderr.on('data', bytes => diagnostics.push(bytes));
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  child.stdin.end(encodeNativeMessage({ id: 'probe', type: 'PING', payload: {} }));
  assert.equal(await closed, 0);
  assert.deepEqual(await decode(output), [{ id: 'probe', result: { pong: true }, error: null }]);
  assert.equal(Buffer.concat(diagnostics).toString(), '');
});

test('native transport failure still reconciles the service without printing the write error', async () => {
  let disconnected = false;
  const diagnostics = [];
  const output = new Writable({ write(_chunk, _encoding, callback) { setImmediate(() => callback(new Error('sensitive write failure'))); } });
  const result = await runNativeHost({ input: Readable.from([encodeNativeMessage({ id: '1', type: 'PING', payload: {} })]), output, diagnostics: new Writable({ write(chunk, _encoding, callback) { diagnostics.push(chunk); callback(); } }), service: { handle: async () => ({ pong: true }), disconnect: async () => { disconnected = true; } } });
  assert.equal(result, 1);
  assert.equal(disconnected, true);
  assert.equal(Buffer.concat(diagnostics).includes('sensitive'), false);
});

test('native malformed envelopes preserve valid correlation ids', async () => {
  const output = [];
  const messages = [
    { id: 'bad-payload', type: 'PING', payload: null },
    { id: 'extra-key', type: 'PING', payload: {}, unexpected: true },
    { id: '', type: 'PING', payload: {} },
    { id: 'x'.repeat(257), type: 'PING', payload: {} },
    { type: 'PING', payload: {} }
  ];
  await runNativeHost({ input: Readable.from([Buffer.concat(messages.map(encodeNativeMessage))]), output: new Writable({ write(chunk, _encoding, callback) { output.push(chunk); callback(); } }), diagnostics: new Writable({ write(_chunk, _encoding, callback) { callback(); } }), service: { handle: async () => assert.fail('invalid envelope reached handler') } });
  const replies = await decode(output);
  assert.deepEqual(replies.map(reply => reply.id), ['bad-payload', 'extra-key', null, null, null]);
  assert.ok(replies.every(reply => reply.error?.code === 'REQUEST_FAILED'));
});

test('host log lines scrub addresses and token-shaped strings and never exceed 200 chars', () => {
  const scrubbed = redactDiagnostic(new Error('Credential for alex@example.test rejected: token ab12CD34ef56GH78 ' + 'x'.repeat(300)));
  assert.equal(scrubbed.includes('alex@example.test'), false);
  assert.equal(scrubbed.includes('ab12CD34ef56GH78'), false);
  assert.ok(scrubbed.includes('<email>') && scrubbed.includes('<token>'));
  assert.ok(scrubbed.length <= 200);
  assert.equal(redactDiagnostic(new TypeError('Resume selection binding failed.')), 'Resume selection binding failed.');
});

test('a slow request does not hold back the reply to a fast one', async () => {
  const output = [];
  const sink = new Writable({ write(chunk, _encoding, callback) { output.push(Buffer.from(chunk)); callback(); } });
  const requests = [{ id: 'slow', type: 'PREPARE_PAGE', payload: {} }, { id: 'fast', type: 'GET_RUN_STATUS', payload: {} }];
  await runNativeHost({
    input: Readable.from([Buffer.concat(requests.map(encodeNativeMessage))]),
    output: sink,
    diagnostics: new Writable({ write(_chunk, _encoding, callback) { callback(); } }),
    service: { async handle(message) { if (message.id === 'slow') await new Promise(resolve => setTimeout(resolve, 50)); return { id: message.id }; } }
  });
  const replies = await decode(output);
  assert.deepEqual(replies.map(reply => reply.id), ['fast', 'slow']);
});
