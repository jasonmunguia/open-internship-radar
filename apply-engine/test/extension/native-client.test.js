import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeClient } from '../../extension/native-client.js';
import { fakeChrome, flush } from './fake-chrome.js';

test('native requests use fixed host, unique correlation IDs and no secret storage', async () => {
  const fake = fakeChrome(), client = createNativeClient(fake.chrome);
  const first = client.sendNative('GET_PASSWORD', {}), second = client.sendNative('PING', {});
  const [a, b] = fake.ports[0].messages; assert.notEqual(a.id, b.id);
  fake.ports[0].onMessage.emit({ id: b.id, result: { pong: true }, error: null });
  fake.ports[0].onMessage.emit({ id: 'unknown', result: { password: 'decoy' }, error: null });
  fake.ports[0].onMessage.emit({ id: a.id, result: { password: 'SECRET' }, error: null });
  assert.deepEqual(await second, { pong: true }); assert.deepEqual(await first, { password: 'SECRET' });
  assert.deepEqual(fake.data, {}); assert.equal(JSON.stringify(fake.calls).includes('SECRET'), false);
  assert.deepEqual(fake.calls[0], ['connectNative', 'com.internship_radar.apply']); client.dispose();
});
test('disconnect rejects uncertain request, reconnects with bounded backoff only while needed, and never replays', async () => {
  const fake = fakeChrome(), timers = [], client = createNativeClient(fake.chrome, { setTimer: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer; }, clearTimer: timer => { timer.cancelled = true; }, reconnectBaseMs: 10, reconnectMaxMs: 20 });
  client.setNeeded(true);
  const pending = client.sendNative('START_RUN', {}); const rejected = assert.rejects(pending, { code: 'NATIVE_DISCONNECTED', uncertain: true });
  fake.ports[0].remoteDisconnect(); await rejected;
  assert.equal(timers.at(-1).delay, 10); timers.at(-1).fn(); await flush();
  assert.equal(fake.ports.length, 2); assert.equal(fake.ports[1].messages.length, 0);
  fake.ports[1].remoteDisconnect(); assert.equal(timers.at(-1).delay, 20);
  client.setNeeded(false); assert.equal(timers.at(-1).cancelled, true); client.dispose();
});
test('missing native host is a definitive sanitized failure and does not reconnect', async () => {
  const fake = fakeChrome(), timers = [];
  const client = createNativeClient(fake.chrome, {
    setTimer: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer; },
    clearTimer: timer => { timer.cancelled = true; }
  });
  client.setNeeded(true);
  const pending = client.sendNative('START_RUN', {});
  fake.ports[0].remoteDisconnect('Specified native messaging host not found.');
  await assert.rejects(pending, error => error.code === 'NATIVE_HOST_NOT_FOUND'
    && error.uncertain === false
    && !error.message.includes('Specified native messaging host'));
  assert.deepEqual(timers.map(timer => [timer.delay, timer.cancelled]), [[30000, true]]);
  client.dispose();
});
test('times out without replay and sanitizes native errors and connection errors', async () => {
  const fake = fakeChrome(), client = createNativeClient(fake.chrome, { requestTimeoutMs: 5 });
  await assert.rejects(client.sendNative('START_RUN', {}), { code: 'NATIVE_TIMEOUT', uncertain: true });
  const pending = client.sendNative('PING', {}); const message = fake.ports.at(-1).messages.at(-1);
  fake.ports.at(-1).onMessage.emit({ id: message.id, result: null, error: { message: 'SECRET', code: 'SECRET' } });
  await assert.rejects(pending, error => error.code === 'NATIVE_REJECTED' && !error.message.includes('SECRET'));
  client.dispose(); fake.chrome.connectError = true;
  await assert.rejects(createNativeClient(fake.chrome).sendNative('PING', {}), { code: 'NATIVE_UNAVAILABLE', uncertain: false });
});

test('allows model and mailbox operations to outlive the short status timeout', async () => {
  const fake = fakeChrome(), timers = [];
  const client = createNativeClient(fake.chrome, {
    requestTimeoutMs: 30,
    longRequestTimeoutMs: 120,
    setTimer: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer; },
    clearTimer: timer => { timer.cancelled = true; }
  });
  const status = client.sendNative('GET_RUN_STATUS', {}).catch(error => error);
  const prepare = client.sendNative('PREPARE_PAGE', {}).catch(error => error);
  const verification = client.sendNative('GET_VERIFICATION', {}).catch(error => error);
  // PREPARE_PAGE (resume selection + tailoring) gets no timer at all.
  assert.deepEqual(timers.map(timer => timer.delay), [30, 120]);
  client.dispose();
  await Promise.all([status, prepare, verification]);
});

test('malformed correlated native replies keep side-effect outcomes uncertain', async () => {
  const fake = fakeChrome(), client = createNativeClient(fake.chrome);
  const pending = client.sendNative('START_RUN', {}), request = fake.ports[0].messages[0];
  fake.ports[0].onMessage.emit({ id: request.id, password: 'SECRET' });
  await assert.rejects(pending, { code: 'NATIVE_PROTOCOL_ERROR', uncertain: true }); client.dispose();
});

test('local stop clears its port even without onDisconnect and the next run connects fresh', async () => {
  const fake = fakeChrome(), client = createNativeClient(fake.chrome);
  client.setNeeded(true); const first = fake.ports[0]; client.setNeeded(false);
  assert.equal(first.disconnected, true); client.setNeeded(true);
  assert.equal(fake.ports.length, 2);
  const pending = client.sendNative('PING', {}), second = fake.ports[1];
  second.onMessage.emit({ id: second.messages[0].id, result: { pong: true }, error: null });
  assert.deepEqual(await pending, { pong: true }); client.dispose();
});
test('unneeded ports close after their last response or timeout, and dispose rejects pending calls', async () => {
  for (const outcome of ['response', 'timeout', 'dispose']) {
    const fake = fakeChrome(), client = createNativeClient(fake.chrome, { requestTimeoutMs: 5 });
    client.setNeeded(true); const pending = client.sendNative('PING', {}), port = fake.ports[0];
    client.setNeeded(false); assert.equal(port.disconnected, false);
    if (outcome === 'response') { port.onMessage.emit({ id: port.messages[0].id, result: {}, error: null }); await pending; }
    else { const rejected = assert.rejects(pending, { code: outcome === 'timeout' ? 'NATIVE_TIMEOUT' : 'NATIVE_DISCONNECTED' }); if (outcome === 'dispose') client.dispose(); await rejected; }
    assert.equal(port.disconnected, true); client.dispose();
  }
});
