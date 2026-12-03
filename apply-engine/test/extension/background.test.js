import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackground } from '../../extension/background.js';
import { fakeChrome, flush } from './fake-chrome.js';
const sender = { id: 'fixture-extension', url: 'chrome-extension://fixture-extension/popup.html' };
const message = { type: 'START_APPLY', track: 'edu', tabId: 42, windowId: 1 };
function fixture(data) {
  const fake = fakeChrome(data); let state = 'preflighted';
  fake.chrome.respond = (request, port) => {
    const result = request.type === 'START_RUN' ? { runId: 'run-1', state, track: request.payload.track, employerHost: request.payload.employerHost, identity: { track: request.payload.track, email: 'selected@example.test' }, startedAt: '2026-09-13T08:00:00.000Z' } : { ...request.payload, state: request.type === 'STOP_RUN' ? 'exception' : state, identity: { track: request.payload.track, email: 'selected@example.test' }, startedAt: '2026-09-13T08:00:00.000Z', password: 'SECRET', answers: { email: 'SECRET' }, description: 'SECRET' };
    port.onMessage.emit({ id: request.id, result, error: null });
  };
  return Object.assign(fake, { setState: value => { state = value; } });
}
const background = (fake, options = {}) => createBackground(fake.chrome, { ...options, autoDrive: false });
const requests = fake => fake.ports.flatMap(port => port.messages);

test('strict popup envelopes and sender authorization reject before querying or starting', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready;
  for (const input of [null, [], { type: 'START_APPLY', track: 'both', tabId: 42, windowId: 1 }, { ...message, other: true }, { type: 'GET_STATUS', track: 'edu' }, { type: 'GET_PASSWORD' }]) {
    assert.equal((await worker.handleMessage(input, sender)).error, 'INVALID_MESSAGE');
  }
  assert.equal((await worker.handleMessage(message, {})).error, 'UNAUTHORIZED_SENDER');
  assert.equal(fake.calls.some(call => call[0] === 'tabs.query'), false); assert.equal(requests(fake).length, 0); worker.dispose();
});
test('one click binds exactly one selected track and tab, locks concurrent clicks, and stores no secrets or description', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready;
  const first = worker.handleMessage(message, sender);
  const second = await worker.handleMessage({ ...message, track: 'personal' }, sender);
  assert.equal(second.error, 'RUN_BUSY');
  const result = await first;
  assert.equal(result.status.runId, 'run-1'); assert.equal(result.status.track, 'edu'); assert.equal(result.status.state, 'preflighted');
  assert.equal(fake.calls.filter(call => call[0] === 'tabs.query').length, 0);
  assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 1);
  assert.equal(requests(fake)[0].payload.job.description, 'Fixture description');
  assert.equal(fake.tabs.get(43).windowId, 1);
  assert.equal(/SECRET|Fixture description|<html|answers|password/.test(JSON.stringify(fake.data)), false);
  fake.setActive(43); const status = await worker.handleMessage({ type: 'GET_STATUS' }, sender);
  assert.equal(status.status.busy, true); assert.equal(status.status.runId, undefined);
  assert.equal((await worker.handleMessage(message, sender)).error, 'RUN_BUSY'); worker.dispose();
});
test('launch uses the exact tab declared by the popup instead of whichever tab later becomes active', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready;
  fake.setActive(43);
  const result = await worker.handleMessage(message, sender);
  assert.equal(result.status.state, 'preflighted');
  assert.equal(fake.tabs.get(42).windowId, 7);
  assert.equal(fake.tabs.get(43).windowId, 1);
  assert.equal(requests(fake)[0].payload.job.url, 'https://jobs.example/123');
  worker.dispose();
});
test('launch rejects a stale popup tab-window binding before extraction or movement', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready;
  const result = await worker.handleMessage({ ...message, windowId: 999 }, sender);
  assert.equal(result.error, 'JOB_BINDING_MISMATCH');
  assert.equal(requests(fake).length, 0);
  assert.equal(fake.calls.some(call => call[0] === 'windows.create'), false);
  worker.dispose();
});
test('restart validates binding and queries existing native run without replaying START_RUN', async () => {
  const fake = fixture(); let worker = background(fake); await worker.ready; await worker.handleMessage(message, sender); worker.dispose();
  fake.setState('ready_for_user_submit'); worker = background(fake); await worker.ready; await flush();
  const result = await worker.handleMessage({ type: 'GET_STATUS' }, sender);
  assert.equal(result.status.state, 'ready_for_user_submit');
  assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 1);
  assert.ok(requests(fake).some(request => request.type === 'GET_RUN_STATUS')); worker.dispose();
});
test('tab close and moved/stale restored window stop pre-submit runs after authoritative status lookup', async () => {
  for (const reason of ['closed', 'moved', 'stale']) {
    const fake = fixture(); let worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
    if (reason === 'closed') { await Promise.all(fake.closeTab(42)); await flush(); }
    else { worker.dispose(); if (reason === 'moved') fake.tabs.get(42).windowId = 1; else fake.windows.delete(7); worker = background(fake); await worker.ready; }
    assert.ok(requests(fake).some(request => request.type === 'STOP_RUN'));
    assert.equal(fake.data.applicationRuns[0].state, 'exception'); worker.dispose();
  }
});
test('closed submitting tab stays reconciliation-bound and is never stopped or retried', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  fake.setState('user_submitting'); await Promise.all(fake.closeTab(42)); await flush();
  assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required');
  assert.equal(requests(fake).filter(request => request.type === 'STOP_RUN').length, 0);
  assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 1); worker.dispose();
});
test('uncertain START_RUN disconnect persists a blocking exception without replay on restart', async () => {
  const fake = fixture(); fake.chrome.respond = (request, port) => { if (request.type === 'START_RUN') port.remoteDisconnect(); };
  let worker = background(fake); await worker.ready; const result = await worker.handleMessage(message, sender);
  assert.equal(result.status.state, 'reconciliation_required'); assert.equal(result.status.exception, 'START_OUTCOME_UNKNOWN'); worker.dispose();
  worker = background(fake); await worker.ready;
  assert.equal((await worker.handleMessage(message, sender)).error, 'RUN_BUSY');
  assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 1); worker.dispose();
});
test('missing native host tells the user to restart Arc and allows an explicit retry on the same tab', async () => {
  const fake = fixture();
  let missing = true;
  const original = fake.chrome.respond;
  fake.chrome.respond = (request, port) => {
    if (request.type === 'START_RUN' && missing) port.remoteDisconnect('Specified native messaging host not found.');
    else original(request, port);
  };
  const worker = background(fake); await worker.ready;
  const failed = await worker.handleMessage(message, sender);
  assert.equal(failed.status.state, 'exception');
  assert.equal(failed.status.exception, 'RESTART_ARC_REQUIRED');
  assert.equal(failed.status.runId, undefined);
  missing = false;
  const retried = await worker.handleMessage({ ...message, windowId: 7 }, sender);
  assert.equal(retried.status.state, 'preflighted');
  assert.equal(retried.status.runId, 'run-1');
  assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 2);
  assert.equal(fake.data.applicationRuns.length, 1);
  worker.dispose();
});
test('disconnect with a known binding reconnects and queries status only', async () => {
  const fake = fixture(), worker = background(fake, { nativeOptions: { reconnectBaseMs: 1, reconnectMaxMs: 2 } });
  await worker.ready; await worker.handleMessage(message, sender); fake.ports.at(-1).remoteDisconnect(); await new Promise(resolve => setTimeout(resolve, 10)); await flush();
  assert.ok(fake.ports.length >= 2); assert.ok(fake.ports.at(-1).messages.some(request => request.type === 'GET_RUN_STATUS'));
  assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 1); worker.dispose();
});
test('HTTP and unsupported pages fail safely before movement or native start', async () => {
  for (const url of ['http://jobs.example/123', 'chrome://settings/']) {
    const fake = fixture(); fake.tabs.get(42).url = url; const worker = background(fake); await worker.ready;
    const result = await worker.handleMessage(message, sender); assert.ok(result.error);
    assert.equal(requests(fake).length, 0); assert.equal(fake.calls.some(call => call[0] === 'windows.create'), false); worker.dispose();
  }
});

test('run-bound native progress stores display metadata but never passwords, answers, or resume paths', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  fake.chrome.respond = (request, port) => port.onMessage.emit({ id: request.id, error: null, result: { ...request.payload, state: 'filling', password: 'SECRET', answers: { value: 'SECRET' }, resume: { path: '/SECRET/resume.pdf', sha256: 'a'.repeat(64) } } });
  const binding = { runId: 'run-1', track: 'edu', employerHost: 'jobs.example' };
  await worker.sendNative('PREPARE_PAGE', { ...binding, accountReady: true });
  await worker.sendNative('GET_PASSWORD', binding);
  const status = (await worker.handleMessage({ type: 'GET_STATUS' }, sender)).status;
  assert.deepEqual(status.resume, { filename: 'resume.pdf', sha256: 'a'.repeat(64) });
  assert.equal(/SECRET|answers|password|accountReady/.test(JSON.stringify(fake.data)), false); worker.dispose();
});
test('tab closing while START_RUN is pending gets stopped after the run ID arrives', async () => {
  const fake = fixture(), original = fake.chrome.respond; let reply;
  fake.chrome.respond = (request, port) => { if (request.type === 'START_RUN') reply = () => original(request, port); else original(request, port); };
  const worker = background(fake); await worker.ready; const start = worker.handleMessage(message, sender); await flush();
  await Promise.all(fake.closeTab(42)); reply(); await start;
  assert.ok(requests(fake).some(request => request.type === 'STOP_RUN')); assert.equal(fake.data.applicationRuns[0].state, 'exception'); worker.dispose();
});
test('storage failure prevents launch and navigation during extraction cannot change the selected job', async () => {
  const fake = fixture(); fake.chrome.storage.local.set = async () => { throw Error('SECRET'); };
  const worker = background(fake); await worker.ready;
  assert.equal((await worker.handleMessage(message, sender)).error, 'RUN_BUSY'); assert.equal(requests(fake).length, 0); worker.dispose();
  const moved = fixture(), worker2 = background(moved, { describeJob: async tab => { moved.tabs.get(tab.id).url = 'https://another.example/'; return { url: tab.url, employer: 'jobs.example', requisition: '123', title: 'Intern' }; } });
  await worker2.ready; const result = await worker2.handleMessage(message, sender);
  assert.ok(result.error); assert.equal(requests(moved).filter(request => request.type === 'START_RUN').length, 0); worker2.dispose();
});

test('dropped click observation latches before native send; closing cannot STOP or retry', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  fake.setState('ready_for_user_submit'); await worker.reconcile();
  const original = fake.chrome.respond;
  fake.chrome.respond = (request, port) => {
    if (request.type === 'OBSERVE_SUBMISSION') {
      assert.equal(fake.data.applicationRuns[0].clickObserved, true);
      assert.equal(fake.data.applicationRuns[0].state, 'user_submitting');
      port.remoteDisconnect();
    } else original(request, port);
  };
  await assert.rejects(worker.sendNative('OBSERVE_SUBMISSION', { runId: 'run-1', track: 'edu', employerHost: 'jobs.example', outcome: 'clicked' }));
  await Promise.all(fake.closeTab(42)); await worker.reconcile();
  assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required');
  assert.equal(requests(fake).filter(request => request.type === 'STOP_RUN').length, 0);
  fake.setActive(43); assert.equal((await worker.handleMessage(message, sender)).error, 'RUN_BUSY'); worker.dispose();
});
test('click latch survives restart and stale statuses; only submission confirmation advances it', async () => {
  const fake = fixture(); let worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  fake.setState('user_submitting'); await worker.sendNative('OBSERVE_SUBMISSION', { runId: 'run-1', track: 'edu', employerHost: 'jobs.example', outcome: 'clicked' }); worker.dispose();
  fake.setState('ready_for_user_submit'); worker = background(fake); await worker.ready;
  assert.equal(fake.data.applicationRuns[0].clickObserved, true); assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required');
  fake.setState('exception'); await worker.reconcile(); assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required');
  fake.tabs.get(42).windowId = 1; await worker.reconcile(); assert.equal(requests(fake).filter(request => request.type === 'STOP_RUN').length, 0);
  fake.setState('receipt_confirmed'); await worker.reconcile(); assert.equal(fake.data.applicationRuns[0].state, 'receipt_confirmed'); worker.dispose();
});
test('a stale GET_RUN_STATUS in flight before clicked cannot downgrade the synchronous latch', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  const original = fake.chrome.respond; let stale;
  fake.chrome.respond = (request, port) => {
    if (request.type === 'GET_RUN_STATUS' && !stale) stale = () => port.onMessage.emit({ id: request.id, error: null, result: { ...request.payload, state: 'ready_for_user_submit' } });
    else original(request, port);
  };
  const reconcile = worker.reconcile(); await flush();
  const clicked = worker.sendNative('OBSERVE_SUBMISSION', { runId: 'run-1', track: 'edu', employerHost: 'jobs.example', outcome: 'clicked' });
  const closed = Promise.all(fake.closeTab(42)); stale(); await Promise.all([clicked, reconcile, closed]);
  assert.equal(fake.data.applicationRuns[0].clickObserved, true); assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required');
  assert.equal(requests(fake).filter(request => request.type === 'STOP_RUN').length, 0); worker.dispose();
});

test('a completed stop closes the first native port and another selected tab starts through a fresh port', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  const first = fake.ports.at(-1);
  await worker.sendNative('STOP_RUN', { runId: 'run-1', track: 'edu', employerHost: 'jobs.example' });
  assert.equal(first.disconnected, true); fake.setActive(43);
  const result = await worker.handleMessage({ ...message, track: 'personal', tabId: 43 }, sender);
  assert.equal(result.status.state, 'preflighted'); assert.notEqual(fake.ports.at(-1), first);
  assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 2); worker.dispose();
});

const clickBinding = { runId: 'run-1', track: 'edu', employerHost: 'jobs.example' };
test('click during restoration is persisted independently before tab close and prevents STOP', async () => {
  const fake = fixture(); let worker = background(fake); await worker.ready; await worker.handleMessage(message, sender); worker.dispose();
  const get = fake.chrome.storage.local.get; let release;
  fake.chrome.storage.local.get = async key => key === 'applicationRuns' ? new Promise(resolve => { release = () => resolve({ applicationRuns: structuredClone(fake.data.applicationRuns) }); }) : get(key);
  worker = background(fake); await flush();
  const clicked = worker.sendNative('OBSERVE_SUBMISSION', { ...clickBinding, outcome: 'clicked' }).catch(error => error);
  await Promise.all(fake.closeTab(42)); await flush();
  assert.equal(fake.data.pendingClickObservations?.[0]?.runId, 'run-1');
  assert.deepEqual(Object.keys(fake.data.pendingClickObservations[0]).sort(), ['employerHost', 'runId', 'timestamp', 'track']);
  release(); await worker.ready; await clicked; await worker.reconcile();
  assert.equal(fake.data.applicationRuns[0].clickObserved, true); assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required');
  assert.equal(requests(fake).filter(request => request.type === 'STOP_RUN').length, 0); worker.dispose();
});
test('a crash after pending-click persistence recovers without replay and clears only after durable merge', async () => {
  const fake = fixture(); let worker = background(fake); await worker.ready; await worker.handleMessage(message, sender); worker.dispose();
  const get = fake.chrome.storage.local.get; let release;
  fake.chrome.storage.local.get = async key => key === 'applicationRuns' ? new Promise(resolve => { release = () => resolve({ applicationRuns: structuredClone(fake.data.applicationRuns) }); }) : get(key);
  worker = background(fake); await flush();
  const clicked = worker.sendNative('OBSERVE_SUBMISSION', { ...clickBinding, outcome: 'clicked' }).catch(error => error); await flush();
  assert.equal(fake.data.pendingClickObservations?.[0]?.runId, 'run-1');
  const recovered = fixture(structuredClone(fake.data)); recovered.tabs.delete(42);
  const set = recovered.chrome.storage.local.set; let releaseMerge;
  recovered.chrome.storage.local.set = async values => {
    if (values.applicationRuns?.[0]?.clickObserved && !releaseMerge) await new Promise(resolve => { releaseMerge = resolve; });
    await set(values);
  };
  const restarted = background(recovered); await flush();
  assert.equal(recovered.data.pendingClickObservations.length, 1);
  assert.equal(recovered.data.applicationRuns[0].clickObserved, undefined);
  releaseMerge(); await restarted.ready;
  assert.equal(recovered.data.applicationRuns[0].clickObserved, true);
  assert.equal(recovered.data.applicationRuns[0].state, 'reconciliation_required');
  assert.deepEqual(recovered.data.pendingClickObservations, []);
  assert.equal(requests(recovered).some(request => ['STOP_RUN', 'OBSERVE_SUBMISSION', 'START_RUN'].includes(request.type)), false);
  restarted.dispose(); worker.dispose(); release(); await worker.ready; await clicked;
});

test('a late click observation cancels another launch paused in job extraction', async () => {
  const fake = fixture(); let worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  await worker.sendNative('STOP_RUN', clickBinding); worker.dispose();
  let release;
  worker = background(fake, { describeJob: tab => new Promise(resolve => { release = () => resolve({ url: tab.url, employer: 'other.example', requisition: '456', title: 'Intern' }); }) });
  await worker.ready; fake.setActive(43); const start = worker.handleMessage({ ...message, track: 'personal', tabId: 43 }, sender); await flush();
  await worker.sendNative('OBSERVE_SUBMISSION', { ...clickBinding, outcome: 'clicked' });
  release(); const result = await start;
  assert.equal(result.error, 'RUN_BUSY'); assert.equal(requests(fake).filter(request => request.type === 'START_RUN').length, 1); worker.dispose();
});

test('a duplicate clicked notification during restore cannot replay a durable run latch with empty pending storage', async () => {
  const fake = fixture({ applicationRuns: [{ ...clickBinding, tabId: 42, windowId: 7, state: 'reconciliation_required', clickObserved: true, verifiedFieldCount: 0 }], pendingClickObservations: [], applicationWindow: { id: 7, incognito: false } });
  fake.windows.set(7, { id: 7, type: 'normal', incognito: false }); fake.tabs.get(42).windowId = 7;
  const get = fake.chrome.storage.local.get; let release;
  fake.chrome.storage.local.get = async key => key === 'applicationRuns' ? new Promise(resolve => { release = () => resolve({ applicationRuns: structuredClone(fake.data.applicationRuns) }); }) : get(key);
  const worker = background(fake); await flush();
  const duplicate = worker.sendNative('OBSERVE_SUBMISSION', { ...clickBinding, outcome: 'clicked' }).catch(error => error);
  await flush(); assert.equal(fake.data.pendingClickObservations[0].runId, 'run-1');
  release(); await worker.ready; const result = await duplicate;
  assert.equal(result.code, 'SUBMISSION_RECONCILIATION_REQUIRED');
  assert.equal(requests(fake).filter(request => request.type === 'OBSERVE_SUBMISSION' && request.payload.outcome === 'clicked').length, 0);
  assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required'); assert.equal(fake.data.applicationRuns[0].clickObserved, true);
  worker.dispose();
});

test('a selected run drives asynchronously to review and stores only the bounded report', async () => {
  const fake = fixture();
  let drove = 0;
  const report = {
    storageKey: 'applicationReviewReports', version: 1, runId: 'run-1',
    state: 'ready_for_user_submit', identityTrack: 'EDU'
  };
  const worker = createBackground(fake.chrome, {
    driverFactory(_chrome, options) {
      assert.equal(options.tabId, 42);
      assert.equal(options.identity.email, 'selected@example.test');
      assert.equal(Object.hasOwn(options.job, 'description'), false);
      return {
        registerSubmissionBinding: () => options.registerSubmissionBinding({
          runId: 'run-1', track: 'edu', employerHost: 'jobs.example',
          documentEpoch: 'd'.repeat(32), token: 'a'.repeat(64), label: 'Submit application'
        }),
        evidence() {
          return {
            verifiedFields: { 'identity.email': true },
            plan: { resume: { label: 'BA.pdf', sha256: 'a'.repeat(64), graduationYear: 2028 } },
            document: {
              documentEpoch: 'd'.repeat(32),
              fingerprint: 'f'.repeat(64),
              finalLabel: 'Submit application',
              submissionToken: 'a'.repeat(64)
            }
          };
        }
      };
    },
    orchestrate: async (run, driver) => {
      drove += 1;
      assert.match(run.identityEmailSha256, /^[a-f0-9]{64}$/);
      await driver.registerSubmissionBinding();
      return {
        state: 'ready_for_user_submit', adapter: 'workday', stage: 'review', rounds: 8,
        attachments: [{ semanticKey: 'resume', verified: true }],
        finalSubmit: { present: true, count: 1, enabledCount: 1 }
      };
    },
    buildReport: input => {
      assert.equal(input.clickCount, 0);
      assert.equal(input.result.state, 'ready_for_user_submit');
      return report;
    },
    clock: () => 1234
  });
  await worker.ready;
  const started = await worker.handleMessage(message, sender);
  assert.equal(started.status.state, 'preflighted');
  await worker.drain();
  assert.equal(drove, 1);
  assert.deepEqual(fake.data.applicationReviewReports, [report]);
  assert.equal(fake.data.applicationRuns[0].state, 'ready_for_user_submit');
  assert.equal(fake.data.applicationRuns[0].verifiedFieldCount, 1);
  assert.equal(/SECRET|Fixture description/.test(JSON.stringify(fake.data)), false);
  assert.equal(requests(fake).some(request => request.type === 'OBSERVE_SUBMISSION'), false);
  worker.dispose();
});

test('a review-report failure releases the native run and leaves a durable exception', async () => {
  const fake = fixture();
  const worker = createBackground(fake.chrome, {
    driverFactory() {
      return { evidence: () => ({ verifiedFields: { 'identity.email': true }, plan: {} }) };
    },
    orchestrate: async () => ({
      state: 'ready_for_user_submit', adapter: 'workday', stage: 'review', rounds: 8,
      attachments: [], finalSubmit: { present: true, count: 1, enabledCount: 1 }
    }),
    buildReport: () => { throw Object.assign(new Error('fixture'), { code: 'REPORT_EVIDENCE_INVALID' }); }
  });
  await worker.ready;
  await worker.handleMessage(message, sender);
  await worker.drain();
  assert.equal(requests(fake).filter(request => request.type === 'STOP_RUN').length, 1);
  assert.equal(fake.data.applicationRuns[0].state, 'exception');
  assert.equal(fake.data.applicationRuns[0].exception, 'REPORT_EVIDENCE_INVALID');
  assert.deepEqual(fake.data.applicationReviewReports ?? [], []);
  worker.dispose();
});

test('the driver binds a supported cross-host ATS target before mailbox use', async () => {
  const fake = fixture();
  const destination = 'https://tenant.wd5.myworkdayjobs.com/en-US/jobs/job/Intern/123/apply?token=private';
  const worker = createBackground(fake.chrome, {
    driverFactory(_chrome, options) {
      return {
        evidence: () => ({ verifiedFields: { email: true }, plan: {} }),
        bind: () => options.onApplicationHost('tenant.wd5.myworkdayjobs.com', {
          url: destination,
          signals: { dataAutomationId: true }
        })
      };
    },
    orchestrate: async (_run, driver) => {
      fake.tabs.get(42).url = destination;
      await driver.bind();
      return { state: 'exception', exception: 'FIXTURE_STOP', stage: 'account', rounds: 1, attachments: [] };
    }
  });
  await worker.ready;
  await worker.handleMessage(message, sender);
  await worker.drain();
  const bind = requests(fake).find(request => request.type === 'BIND_APPLICATION_TARGET');
  assert.deepEqual(bind.payload.application, {
    adapter: 'workday',
    url: destination.split('?')[0],
    requisition: '123'
  });
  assert.equal(fake.data.applicationRuns[0].applicationHost, 'tenant.wd5.myworkdayjobs.com');
  assert.equal(JSON.stringify(fake.data).includes('token=private'), false);
  worker.dispose();
});

test('only the exact reviewed top-frame Submit click can enter submission reconciliation', async () => {
  const fake = fixture();
  let confirmationCalls = 0;
  const epoch = 'd'.repeat(32);
  const token = 'a'.repeat(64);
  const worker = createBackground(fake.chrome, {
    driverFactory(_chrome, options) {
      return {
        registerSubmissionBinding: () => options.registerSubmissionBinding({
          runId: 'run-1', track: 'edu', employerHost: 'jobs.example',
          documentEpoch: epoch, token, label: 'Submit application'
        }),
        evidence: () => ({
          verifiedFields: { email: true },
          plan: {},
          document: {
            documentEpoch: epoch,
            fingerprint: 'f'.repeat(64),
            finalLabel: 'Submit application',
            submissionToken: token
          }
        })
      };
    },
    orchestrate: async (_run, driver) => {
      await driver.registerSubmissionBinding();
      return {
        state: 'ready_for_user_submit', adapter: 'workday', stage: 'review', rounds: 8,
        attachments: [], finalSubmit: { present: true, count: 1, enabledCount: 1 }
      };
    },
    buildReport: () => ({
      storageKey: 'applicationReviewReports', version: 1, runId: 'run-1',
      state: 'ready_for_user_submit', identityTrack: 'EDU'
    }),
    confirmSubmission: async () => { confirmationCalls += 1; return null; }
  });
  await worker.ready;
  await worker.handleMessage(message, sender);
  await worker.drain();
  fake.setState('user_submitting');
  const contentSender = {
    id: 'fixture-extension', frameId: 0,
    url: 'https://jobs.example/123',
    tab: { id: 42, windowId: 7, url: 'https://jobs.example/123' }
  };
  const observed = {
    type: 'SUBMISSION_CLICK_OBSERVED',
    runId: 'run-1',
    track: 'edu',
    employerHost: 'jobs.example',
    token,
    documentEpoch: epoch,
    label: 'Submit application'
  };
  for (const [input, source] of [
    [{ ...observed, documentEpoch: 'x'.repeat(32) }, contentSender],
    [{ ...observed, label: 'Finish' }, contentSender],
    [{ ...observed, token: 'b'.repeat(64) }, contentSender],
    [observed, { ...contentSender, frameId: 1 }]
  ]) {
    assert.equal((await worker.handleMessage(input, source)).error, 'UNAUTHORIZED_SENDER');
  }
  assert.equal(requests(fake).filter(request => request.type === 'OBSERVE_SUBMISSION').length, 0);
  const accepted = await worker.handleMessage(observed, contentSender);
  assert.deepEqual(accepted, { accepted: true });
  await worker.drain();
  assert.equal(requests(fake).filter(request => request.type === 'OBSERVE_SUBMISSION').length, 1);
  assert.equal(fake.data.applicationRuns[0].clickObserved, true);
  assert.equal(confirmationCalls, 1);
  worker.dispose();
});

test('an exact reviewed click latches before an immediate tab close and never becomes STOP_RUN', async () => {
  const fake = fixture();
  const epoch = 'd'.repeat(32);
  const token = 'a'.repeat(64);
  const worker = createBackground(fake.chrome, {
    driverFactory(_chrome, options) {
      return {
        registerSubmissionBinding: () => options.registerSubmissionBinding({
          runId: 'run-1', track: 'edu', employerHost: 'jobs.example',
          documentEpoch: epoch, token, label: 'Submit application'
        }),
        evidence: () => ({
          verifiedFields: { email: true },
          plan: {},
          document: {
            documentEpoch: epoch,
            fingerprint: 'f'.repeat(64),
            finalLabel: 'Submit application',
            submissionToken: token
          }
        })
      };
    },
    orchestrate: async (_run, driver) => {
      await driver.registerSubmissionBinding();
      return {
        state: 'ready_for_user_submit', adapter: 'workday', stage: 'review', rounds: 8,
        attachments: [], finalSubmit: { present: true, count: 1, enabledCount: 1 }
      };
    },
    buildReport: () => ({
      storageKey: 'applicationReviewReports', version: 1, runId: 'run-1',
      state: 'ready_for_user_submit', identityTrack: 'EDU'
    }),
    confirmSubmission: async () => null
  });
  await worker.ready;
  await worker.handleMessage(message, sender);
  await worker.drain();
  fake.setState('user_submitting');
  const response = worker.handleMessage({
    type: 'SUBMISSION_CLICK_OBSERVED',
    runId: 'run-1',
    track: 'edu',
    employerHost: 'jobs.example',
    token,
    documentEpoch: epoch,
    label: 'Submit application'
  }, {
    id: 'fixture-extension', frameId: 0,
    url: 'https://jobs.example/123',
    tab: { id: 42, windowId: 7, url: 'https://jobs.example/123' }
  });
  await Promise.all(fake.closeTab(42));
  assert.deepEqual(await response, { accepted: true });
  await worker.reconcile();
  assert.equal(fake.data.applicationRuns[0].clickObserved, true);
  assert.equal(fake.data.applicationRuns[0].state, 'reconciliation_required');
  assert.equal(requests(fake).filter(request => request.type === 'STOP_RUN').length, 0);
  worker.dispose();
});

test('a stopped run raises exactly one desktop notification', async () => {
  const fake = fixture(); const notes = [];
  fake.chrome.notifications = { async create(id, options) { notes.push(options); return id; }, onClicked: { addListener() {}, removeListener() {} } };
  const worker = background(fake); await worker.ready; await worker.handleMessage(message, sender);
  await Promise.all(fake.closeTab(42)); await flush(); await worker.reconcile(); await flush();
  assert.equal(fake.data.applicationRuns[0].state, 'exception');
  assert.equal(notes.length, 1); assert.match(notes[0].title, /stopped/i); worker.dispose();
});

test('recording is popup-controlled and accepts captures only from the recorded tab', async () => {
  const fake = fixture(), worker = background(fake); await worker.ready;
  assert.deepEqual(await worker.handleMessage({ type: 'RECORD_START', tabId: 42 }, sender), { recording: true, tabId: 42, pages: 0 });
  assert.equal((await worker.handleMessage({ type: 'RECORD_START', tabId: 42 }, { id: 'fixture-extension', url: 'https://evil.example/' })).error, 'UNAUTHORIZED_SENDER');
  const page = { type: 'RECORD_CAPTURE', capture: { url: 'https://jobs.example/123', fields: [] } };
  assert.equal((await worker.handleMessage(page, { id: 'fixture-extension', frameId: 0, tab: { id: 43 } })).error, 'UNAUTHORIZED_SENDER');
  await worker.handleMessage(page, { id: 'fixture-extension', frameId: 0, tab: { id: 42 } });
  assert.deepEqual(requests(fake).filter(request => request.type === 'RECORD_PAGE').map(request => request.payload.sequence), [1]);
  assert.equal((await worker.handleMessage({ type: 'RECORD_STOP' }, sender)).recording, false);
  worker.dispose();
});

test('a Greenhouse embedded form resolves its application target from the token query', async () => {
  const { inferApplicationTarget } = await import('../../extension/background.js');
  const target = inferApplicationTarget({ requisition: 'url-abc' }, { url: 'https://job-boards.greenhouse.io/embed/job_app?token=8168322&for=coinbase&gh_jid=8168322', signals: {} });
  assert.equal(target?.requisition, '8168322');
  assert.equal(target?.adapter, 'greenhouse');
});

test('a stopped run tells the helper why, and tapping again on the same tab continues it with the original job', async () => {
  const fake = fixture();
  const worker = createBackground(fake.chrome, {
    autoDrive: true,
    driverFactory: () => ({ evidence: () => ({}) }),
    orchestrate: async () => ({ state: 'exception', exception: 'APPLICATION_LAUNCH_UNRESOLVED', detail: 'stage=landing launch=Apply finalSubmit={"count":2}' })
  });
  await worker.ready;
  const first = await worker.handleMessage(message, sender);
  assert.equal(first.status.runId, 'run-1');
  await worker.drain(); await flush();
  const stop = requests(fake).find(request => request.type === 'STOP_RUN');
  assert.equal(stop.payload.reason, 'APPLICATION_LAUNCH_UNRESOLVED');
  assert.match(stop.payload.detail, /finalSubmit/);
  assert.equal(fake.data.applicationRuns[0].state, 'exception');
  // The page it stopped on is saved for a regression test.
  const saved = requests(fake).find(request => request.type === 'RECORD_FAILURE');
  assert.equal(saved.payload.code, 'APPLICATION_LAUNCH_UNRESOLVED');
  assert.equal(saved.payload.runId, 'run-1');
  // The user clicks Apply themselves; the tab is now on the application page.
  fake.tabs.get(42).url = 'https://jobs.example/123/apply';
  const retried = await worker.handleMessage({ ...message, windowId: 7 }, sender);
  assert.equal(retried.error, undefined);
  const starts = requests(fake).filter(request => request.type === 'START_RUN');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].payload.job.url, 'https://jobs.example/123');
  assert.equal(starts[1].payload.job.title, starts[0].payload.job.title);
  assert.equal(starts[1].payload.job.description, '');
  assert.equal(fake.data.applicationRuns.length, 1);
  await worker.drain();
  worker.dispose();
});
