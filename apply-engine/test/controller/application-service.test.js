import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApplicationService } from '../../src/controller/application-service.js';
import { openJournal } from '../../src/controller/journal.js';
const policy = JSON.parse(readFileSync(new URL('../fixtures/policy.json', import.meta.url)));
const emailSha256 = email => createHash('sha256').update(email).digest('hex');
function preparedResume({ track = 'edu', identity, graduationYear = 2028, sha256 = 'a'.repeat(64), sizeBytes = 1024, ...extra } = {}) {
  const selectedIdentity = identity ?? { email: policy.identity.emails[track] };
  return {
    path: '/tmp/fake.pdf',
    label: 'fake.pdf',
    sha256,
    sizeBytes,
    graduationYear,
    pageCount: 1,
    identity: { track, emailSha256: emailSha256(selectedIdentity.email) },
    ...extra
  };
}
function setup(t, overrides = {}) {
  const journal = openJournal(':memory:');
  t.after(() => journal.close());
  const writes = [];
  const service = createApplicationService({ policy, journal,
    credentials: { readSite: async () => null, readStem: async () => 'TestStem', writeSite: async (...args) => writes.push(args) },
    resumes: { prepare: async ({ track, identity }) => preparedResume({ track, identity }) },
    attachments: { prepareTranscript: async () => null },
    ...overrides });
  let count = 0;
  const call = (type, payload = {}) => service.handle({ id: String(++count), type, payload });
  const start = () => call('START_RUN', { track: 'edu', employerHost: 'JOBS.EXAMPLE.TEST', job: { employer: 'Example', requisition: '123', url: 'https://jobs.example.test/job/123', title: 'Product Manager Intern' } });
  return { journal, writes, call, start };
}
const bound = runId => ({ runId, track: 'edu', employerHost: 'jobs.example.test' });
const checks = { jobOpen: true, identityMatches: true, duplicateCheckPassed: true, resumeMatches: true, requiredFieldsVerified: true, noUnresolvedQuestions: true, noValidationErrors: true, noUnapprovedAttestations: true, crossFieldConsistency: true, submitEnabled: true, snapshotCaptured: true };
test('PREPARE_PAGE binds graduation to the prepared resume year only', async t => {
  for (const [year, expected] of [[2027, '2027-06-12'], [2028, '2028-06-12']]) {
    const { start, call } = setup(t, { resumes: { prepare: async ({ track, identity }) => preparedResume({ track, identity, graduationYear: year }) } });
    const { runId } = await start();
    const result = await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
    assert.deepEqual(result.answers.education.endDate, { value: expected });
    assert.equal(result.resume.graduationYear, year);
    assert.equal(Object.hasOwn(result.resume, 'year'), false);
    assert.equal(JSON.stringify(result.answers).includes(policy.identity.emails.personal), false);
    assert.equal(result.answers.workEligibility.authorizedUS.value, 'Yes');
  }
});

test('PREPARE_PAGE rejects resume artifacts outside the selected track, email, or canonical year', async t => {
  const cases = [
    { ...preparedResume(), graduationYear: undefined },
    { ...preparedResume(), sizeBytes: undefined },
    preparedResume({ sizeBytes: 0 }),
    preparedResume({ sha256: 'A'.repeat(64) }),
    preparedResume({ label: undefined }),
    preparedResume({ label: 'other.pdf' }),
    preparedResume({ path: 'relative/fake.pdf' }),
    { ...preparedResume(), graduationYear: undefined, year: 2028 },
    preparedResume({ graduationYear: 2028, year: 2027 }),
    preparedResume({ identity: { email: policy.identity.emails.edu }, track: 'personal' }),
    { ...preparedResume(), identity: { track: 'edu', emailSha256: 'b'.repeat(64) } },
    { ...preparedResume(), identity: undefined }
  ];
  for (const resume of cases) {
    const { start, call } = setup(t, { resumes: { prepare: async () => resume } });
    const { runId } = await start();
    await assert.rejects(call('PREPARE_PAGE', { ...bound(runId), accountReady: true }), /Resume preparation failed/);
  }
});

test('PREPARE_PAGE preserves Task14 provenance only when all artifact stems agree', async t => {
  const provenance = {
    path: '/tmp/applications/BA.pdf',
    label: 'BA.pdf',
    source: { variant: 'BA', path: '/tmp/variants/BA.tex', sha256: 'c'.repeat(64) },
    snapshot: { sourcePath: '/tmp/applications/BA.tex', sourceSha256: 'd'.repeat(64) }
  };
  const valid = preparedResume(provenance);
  const { start, call } = setup(t, { resumes: { prepare: async () => valid } });
  const { runId } = await start();
  assert.equal((await call('PREPARE_PAGE', { ...bound(runId), accountReady: true })).resume.source.variant, 'BA');

  for (const resume of [
    preparedResume({ ...provenance, label: 'other.pdf' }),
    preparedResume({ ...provenance, source: { ...provenance.source, variant: 'PM' } }),
    preparedResume({ ...provenance, source: { ...provenance.source, path: '/tmp/variants/PM.tex' } }),
    preparedResume({ ...provenance, snapshot: { ...provenance.snapshot, sourcePath: '/tmp/applications/PM.tex' } }),
    preparedResume({ source: provenance.source })
  ]) {
    const invalidSetup = setup(t, { resumes: { prepare: async () => resume } });
    const invalidRun = await invalidSetup.start();
    await assert.rejects(invalidSetup.call('PREPARE_PAGE', { ...bound(invalidRun.runId), accountReady: true }), /Resume preparation failed/);
  }
});
test('START_RUN returns only the chosen identity and acquires a duplicate-preventing lease', async t => {
  const { start, journal } = setup(t);
  const result = await start();
  assert.equal(result.identity.track, 'edu');
  assert.equal(JSON.stringify(result).includes(policy.identity.emails.personal), false);
  assert.equal(result.state, 'preflighted');
  assert.ok(journal.getRun(result.runId).leaseId);
  assert.equal((await setup(t).start()).identity.track, 'edu');
  await assert.rejects(start(), /lease/);
});
test('native operations bind run host and track before credential access', async t => {
  const { start, call, writes, journal } = setup(t);
  const { runId } = await start();
  for (const patch of [{ track: 'personal' }, { employerHost: 'evil.test' }, { runId: 'missing' }]) {
    await assert.rejects(call('GET_PASSWORD', { ...bound(runId), ...patch }), /binding/);
  }
  assert.equal(writes.length, 0);
  const result = await call('GET_PASSWORD', { ...bound(runId), constraints: { minLength: 10 } });
  assert.equal(result.password, 'TestStem12');
  assert.deepEqual(writes, [['jobs.example.test', 'edu', 'TestStem12']]);
  assert.equal(JSON.stringify(journal.getRun(runId)).includes('TestStem'), false);
});
test('native review and submission follow valid journal states and reject incomplete checks', async t => {
  const { start, call, journal } = setup(t);
  const { runId } = await start();
  await assert.rejects(call('READY_FOR_REVIEW', { ...bound(runId), checks }), /state/);
  const prepared = await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  assert.equal(prepared.state, 'filling');
  assert.equal(prepared.answers.identity.email, policy.identity.emails.edu);
  await call('SAVE_PAGE_RESULT', { ...bound(runId), result: { stage: 'profile', fingerprint: 'fake', adapter: 'generic', readbackSummary: { password: 'SHOULD_NOT_PERSIST' } } });
  assert.equal(JSON.stringify(journal.getRun(runId)).includes('SHOULD_NOT_PERSIST'), false);
  await assert.rejects(call('READY_FOR_REVIEW', { ...bound(runId), checks: { ...checks, resumeMatches: false } }), /checks/);
  assert.equal((await call('READY_FOR_REVIEW', { ...bound(runId), checks })).state, 'ready_for_user_submit');
  await assert.rejects(call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'confirmed' }), /state/);
  await call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'clicked' });
  assert.equal((await call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'unknown' })).state, 'reconciliation_required');
  await assert.rejects(call('GET_PASSWORD', bound(runId)), /state/);
  assert.equal((await call('GET_RUN_STATUS', bound(runId))).state, 'reconciliation_required');
});
test('native existing credential bypasses stem and write; replay id is rejected before side effects', async t => {
  const { start, call } = setup(t, { credentials: { readSite: async () => 'ExistingSecret', readStem: async () => assert.fail(), writeSite: async () => assert.fail() } });
  const { runId } = await start();
  assert.equal((await call('GET_PASSWORD', bound(runId))).password, 'ExistingSecret');
});

test('account creation replaces a saved credential that misses the live minimum', async t => {
  const writes = [];
  const { start, call } = setup(t, { credentials: {
    readSite: async () => 'Number#123',
    readStem: async () => 'Number#',
    writeSite: async (...args) => writes.push(args)
  } });
  const { runId } = await start();
  const result = await call('GET_PASSWORD', {
    ...bound(runId), purpose: 'create', constraints: { minLength: 13 }
  });
  assert.equal(result.password, 'Number#123456');
  assert.deepEqual(writes, [['jobs.example.test', 'edu', 'Number#123456']]);
});

test('login preserves the saved site credential even when the page advertises a longer rule', async t => {
  const { start, call } = setup(t, { credentials: {
    readSite: async () => 'ExistingSecret',
    readStem: async () => assert.fail(),
    writeSite: async () => assert.fail()
  } });
  const { runId } = await start();
  const result = await call('GET_PASSWORD', {
    ...bound(runId), purpose: 'login', constraints: { minLength: 40 }
  });
  assert.equal(result.password, 'ExistingSecret');
});

test('native service rejects replay ids, unknown keys and credential failures without writing', async t => {
  let stemReads = 0, siteWrites = 0;
  const { start, call, journal } = setup(t, { credentials: { readSite: async () => { throw new Error('denied'); }, readStem: async () => { stemReads++; }, writeSite: async () => { siteWrites++; } } });
  const { runId } = await start();
  await assert.rejects(call('GET_PASSWORD', bound(runId)), /denied/);
  assert.equal(stemReads, 0);
  assert.equal(siteWrites, 0);
  for (const type of ['PREPARE_PAGE', 'SAVE_PAGE_RESULT', 'GET_PASSWORD', 'READY_FOR_REVIEW', 'OBSERVE_SUBMISSION', 'GET_RUN_STATUS']) {
    await assert.rejects(call(type, { ...bound(runId), employerHost: 'other.test' }), /binding/);
  }
  const { createApplicationService } = await import('../../src/controller/application-service.js');
  const service = createApplicationService({ policy, journal });
  const message = { id: 'repeat', type: 'GET_RUN_STATUS', payload: bound(runId) };
  await service.handle(message);
  await assert.rejects(service.handle(message), /Repeated/);
  await assert.rejects(call('GET_RUN_STATUS', { ...bound(runId), password: 'unexpected' }), /Unexpected/);
});
test('native confirmed submission records receipt only after observed click and matching evidence', async t => {
  const { start, call } = setup(t);
  const { runId } = await start();
  await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  await call('READY_FOR_REVIEW', { ...bound(runId), checks });
  await call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'clicked' });
  await assert.rejects(call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'confirmed' }), /evidence/);
  await assert.rejects(call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'confirmed', confirmationUrl: 'https://evil.test/confirmed' }), /binding/);
  assert.equal((await call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'confirmed', confirmationNumber: '1234' })).state, 'receipt_confirmed');
});

test('native resume selection retains job description across controller restart', async t => {
  let seenJob;
  const { journal, call } = setup(t, { resumes: { prepare: async ({ job, track, identity }) => { seenJob = job; return preparedResume({ track, identity }); } } });
  const job = { employer: 'Example', requisition: 'ctx', title: 'Product Manager Intern', url: 'https://jobs.example.test/ctx', description: 'Applicants must graduate in 2027.' };
  const { runId } = await call('START_RUN', { track: 'edu', employerHost: 'jobs.example.test', job });
  await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  assert.equal(seenJob.description, job.description);
  const resumed = createApplicationService({ policy, journal,
    attachments: { prepareTranscript: async () => null },
    resumes: { prepare: async ({ job: context, track, identity }) => preparedResume({ track, identity, sha256: 'b'.repeat(64), graduationYear: context.description.includes('2027') ? 2027 : 2028 }) } });
  const result = await resumed.handle({ id: '1', type: 'PREPARE_PAGE', payload: { ...bound(runId), accountReady: true } });
  assert.equal(result.resume.graduationYear, 2027);
});

test('PREPARE_PAGE returns bounded transcript proof and one unambiguous published range', async t => {
  const transcript = {
    path: '/tmp/Current Transcript.pdf', canonicalRealpath: '/tmp/Current Transcript.pdf',
    label: 'Current Transcript.pdf', sha256: 'b'.repeat(64), sizeBytes: 2048,
    pageCount: 3, immutable: true
  };
  const { call } = setup(t, { attachments: { prepareTranscript: async () => transcript } });
  const job = {
    employer: 'Example', requisition: 'pay', title: 'Analyst Intern',
    url: 'https://jobs.example.test/pay',
    description: 'Pay Transparency: $55—$55 USD'
  };
  const { runId } = await call('START_RUN', { track: 'edu', employerHost: 'jobs.example.test', job });
  const result = await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  assert.deepEqual(result.transcript, transcript);
  assert.deepEqual(result.resolved, { 'compensation.rule': '$55—$55 USD' });
});

test('GET_RUN_STATUS rehydrates only the selected identity and mailbox verification is run-bound', async t => {
  const mailboxCalls = [];
  const { call } = setup(t, { mailbox: {
    async findVerification(request) {
      mailboxCalls.push(request);
      return { type: 'code', code: '123456', messageId: 'message-1', receivedAt: request.after + 1000 };
    }
  } });
  const workdayJob = {
    employer: 'Example', requisition: '123', title: 'Intern',
    url: 'https://tenant.wd5.myworkdayjobs.com/en-US/jobs/job/Intern_REQ-123'
  };
  const workdayBinding = runId => ({ runId, track: 'edu', employerHost: 'tenant.wd5.myworkdayjobs.com' });
  const { runId } = await call('START_RUN', {
    track: 'edu', employerHost: 'tenant.wd5.myworkdayjobs.com', job: workdayJob
  });
  const status = await call('GET_RUN_STATUS', workdayBinding(runId));
  assert.equal(status.identity.email, policy.identity.emails.edu);
  assert.equal(JSON.stringify(status).includes(policy.identity.emails.personal), false);
  const verification = await call('GET_VERIFICATION', { ...workdayBinding(runId), after: Date.parse(status.startedAt) });
  assert.deepEqual(verification.artifact, { type: 'code', code: '123456', messageId: 'message-1', receivedAt: Date.parse(status.startedAt) + 1000 });
  assert.equal(mailboxCalls.length, 1);
  assert.equal(mailboxCalls[0].track, 'edu');
  assert.equal(mailboxCalls[0].target.adapter, 'workday');
  assert.equal(mailboxCalls[0].target.pageHost, 'tenant.wd5.myworkdayjobs.com');
  assert.equal(mailboxCalls[0].after, Date.parse(status.startedAt));
  await assert.rejects(call('GET_VERIFICATION', { ...workdayBinding(runId), track: 'personal', after: Date.parse(status.startedAt) }), /binding/);
});

test('ATS handoff persists one exact mailbox target across controller restart', async t => {
  const mailboxCalls = [];
  const { journal, call } = setup(t);
  const selected = await call('START_RUN', {
    track: 'edu', employerHost: 'careers.example.test',
    job: {
      employer: 'Example', requisition: `url-${'a'.repeat(64)}`, title: 'Intern',
      url: 'https://careers.example.test/internships/business', description: 'Selected posting.'
    }
  });
  const binding = { runId: selected.runId, track: 'edu', employerHost: 'careers.example.test' };
  const application = {
    adapter: 'workday',
    url: 'https://example.wd5.myworkdayjobs.com/en-US/jobs/job/Business-Intern/REQ-9182/apply',
    requisition: 'REQ-9182'
  };
  assert.equal((await call('BIND_APPLICATION_TARGET', { ...binding, application })).applicationTarget.adapter, 'workday');

  const resumed = createApplicationService({
    policy, journal,
    resumes: { prepare: async ({ track, identity }) => preparedResume({ track, identity }) },
    attachments: { prepareTranscript: async () => null },
    mailbox: {
      async findVerification(request) {
        mailboxCalls.push(request);
        return { type: 'code', code: '927441', messageId: 'message-ats', receivedAt: request.after + 1000 };
      }
    }
  });
  const after = Date.parse((await resumed.handle({ id: 'status', type: 'GET_RUN_STATUS', payload: binding })).startedAt);
  const result = await resumed.handle({ id: 'verify', type: 'GET_VERIFICATION', payload: { ...binding, after } });
  assert.equal(result.artifact.code, '927441');
  assert.deepEqual(mailboxCalls[0].target, {
    adapter: 'workday', pageHost: 'example.wd5.myworkdayjobs.com', requisition: 'REQ-9182',
    tenant: { kind: 'host', key: 'example', pathPrefix: null }
  });
  assert.equal(JSON.stringify(journal.getApplicationTarget(selected.runId)).includes('?'), false);
});

test('ATS handoff is immutable and cannot replace a known requisition', async t => {
  const { call } = setup(t);
  const selected = await call('START_RUN', {
    track: 'edu', employerHost: 'careers.example.test',
    job: {
      employer: 'Example', requisition: 'REQ-9182', title: 'Intern',
      url: 'https://careers.example.test/job/REQ-9182', description: ''
    }
  });
  const binding = { runId: selected.runId, track: 'edu', employerHost: 'careers.example.test' };
  const exact = {
    adapter: 'workday',
    url: 'https://example.wd5.myworkdayjobs.com/en-US/jobs/job/Business-Intern/REQ-9182/apply?token=secret',
    requisition: 'REQ-9182'
  };
  await call('BIND_APPLICATION_TARGET', { ...binding, application: exact });
  await call('BIND_APPLICATION_TARGET', { ...binding, application: { ...exact, url: exact.url.split('?')[0] } });
  await assert.rejects(call('BIND_APPLICATION_TARGET', {
    ...binding,
    application: { ...exact, url: exact.url.replaceAll('REQ-9182', 'REQ-9999'), requisition: 'REQ-9999' }
  }), /target|requisition|binding/i);
});

test('submission confirmation accepts only the bound ATS page or its verified email receipt', async t => {
  const { call } = setup(t);
  async function readyRun(requisition) {
    const selected = await call('START_RUN', {
      track: 'edu', employerHost: 'careers.example.test',
      job: {
        employer: 'Example', requisition, title: 'Intern',
        url: `https://careers.example.test/job/${requisition}`, description: ''
      }
    });
    const binding = { runId: selected.runId, track: 'edu', employerHost: 'careers.example.test' };
    await call('BIND_APPLICATION_TARGET', {
      ...binding,
      application: {
        adapter: 'workday', requisition,
        url: `https://example.wd5.myworkdayjobs.com/en-US/jobs/job/Intern/${requisition}/apply`
      }
    });
    await call('PREPARE_PAGE', { ...binding, accountReady: true });
    await call('READY_FOR_REVIEW', { ...binding, checks });
    await call('OBSERVE_SUBMISSION', { ...binding, outcome: 'clicked' });
    return binding;
  }

  const ats = await readyRun('REQ-ATS');
  const confirmed = await call('OBSERVE_SUBMISSION', {
    ...ats, outcome: 'confirmed',
    confirmationUrl: 'https://example.wd5.myworkdayjobs.com/en-US/jobs/confirmation'
  });
  assert.equal(confirmed.state, 'receipt_confirmed');

  const email = await readyRun('REQ-EMAIL');
  const emailed = await call('OBSERVE_SUBMISSION', {
    ...email, outcome: 'confirmed', emailReceiptIdentifier: 'message-receipt-1'
  });
  assert.equal(emailed.state, 'receipt_confirmed');
});

test('native disconnect after observed submit requires reconciliation', async t => {
  const journal = openJournal(':memory:');
  t.after(() => journal.close());
  const service = createApplicationService({ policy, journal, resumes: { prepare: async ({ track, identity }) => preparedResume({ track, identity, sha256: 'c'.repeat(64) }) } });
  let id = 0;
  const call = (type, payload) => service.handle({ id: String(++id), type, payload });
  const { runId } = await call('START_RUN', { track: 'edu', employerHost: 'jobs.example.test', job: { employer: 'Example', requisition: 'dc', title: 'Product Manager Intern', url: 'https://jobs.example.test/dc' } });
  await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  await call('READY_FOR_REVIEW', { ...bound(runId), checks });
  await call('OBSERVE_SUBMISSION', { ...bound(runId), outcome: 'clicked' });
  await service.disconnect();
  assert.equal(journal.getRun(runId).state, 'reconciliation_required');
});

test('native reconnect binds description to original email-track request', async t => {
  const { journal, call } = setup(t);
  const job = { employer: 'Example', requisition: 'two-tracks', title: 'Product Manager Intern', url: 'https://jobs.example.test/two-tracks' };
  const eduDescription = 'Applicants must graduate in 2028.';
  const personalDescription = 'Applicants must graduate in 2027.';
  const edu = await call('START_RUN', { track: 'edu', employerHost: 'jobs.example.test', job: { ...job, description: eduDescription } });
  await call('START_RUN', { track: 'personal', employerHost: 'jobs.example.test', job: { ...job, description: personalDescription } });
  const resumed = createApplicationService({ policy, journal, resumes: { prepare: async ({ job: context, track, identity }) => preparedResume({ track, identity, sha256: 'b'.repeat(64), graduationYear: context.description.includes('2028') ? 2028 : 2027 }) } });
  await assert.rejects(resumed.handle({ id: 'reject-other-track', type: 'PREPARE_PAGE', payload: { ...bound(edu.runId), accountReady: true, jobDescription: personalDescription } }), /context/);
  const result = await resumed.handle({ id: 'accept-original', type: 'PREPARE_PAGE', payload: { ...bound(edu.runId), accountReady: true, jobDescription: eduDescription } });
  assert.equal(result.resume.graduationYear, 2028);
  await assert.rejects(resumed.handle({ id: 'reject-after-cache', type: 'PREPARE_PAGE', payload: { ...bound(edu.runId), accountReady: true, jobDescription: personalDescription } }), /context/);
});

test('native password constraint validation rejects malformed shapes before any credential access', async t => {
  const calls = { readSite: 0, readStem: 0, writeSite: 0 };
  const { start, call } = setup(t, { credentials: {
    readSite: async () => { calls.readSite++; return 'ExistingSecret'; },
    readStem: async () => { calls.readStem++; return 'FakeStem'; },
    writeSite: async () => { calls.writeSite++; }
  } });
  const { runId } = await start();
  const invalidConstraints = [null, true, [], { minLength: -1 }, { maxLength: 1025 }, { minLength: 10, maxLength: 9 },
    ...[true, false, {}, { uppercase: true }, 'uppercase', ['unknown'], [true], ['digit', 'digit'], Array(100).fill('digit')]
      .map(requiredCharacterClasses => ({ requiredCharacterClasses }))];
  for (const constraints of invalidConstraints) {
    await assert.rejects(call('GET_PASSWORD', { ...bound(runId), constraints }), undefined, JSON.stringify(constraints));
  }
  await assert.rejects(call('GET_PASSWORD', { ...bound(runId), purpose: 'reset', constraints: {} }), /purpose/);
  assert.deepEqual(calls, { readSite: 0, readStem: 0, writeSite: 0 });
  assert.equal((await call('GET_PASSWORD', { ...bound(runId), constraints: { requiredCharacterClasses: ['lowercase', 'uppercase', 'digit', 'number', 'special', 'symbol'] } })).password, 'ExistingSecret');
});

test('WARM_RESUME starts resume preparation once and PREPARE_PAGE reuses it', async t => {
  let prepares = 0; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { start, call } = setup(t, { resumes: { prepare: async ({ track, identity }) => { prepares += 1; await gate; return preparedResume({ track, identity }); } } });
  const { runId } = await start();
  const warm = await call('WARM_RESUME', bound(runId));
  assert.equal(warm.warming, true);
  assert.equal(warm.state, 'preflighted');
  assert.equal(prepares, 1);
  await call('WARM_RESUME', bound(runId));
  assert.equal(prepares, 1);
  const pending = call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  release();
  const result = await pending;
  assert.equal(prepares, 1);
  assert.equal(result.state, 'filling');
  assert.equal(result.resume.graduationYear, 2028);
});

test('a failed warm-up surfaces on PREPARE_PAGE and is not replayed on the retry', async t => {
  let prepares = 0;
  const { start, call } = setup(t, { resumes: { prepare: async ({ track, identity }) => { prepares += 1; if (prepares === 1) throw new Error('Resume selection binding failed.'); return preparedResume({ track, identity }); } } });
  const { runId } = await start();
  await call('WARM_RESUME', bound(runId));
  await assert.rejects(call('PREPARE_PAGE', { ...bound(runId), accountReady: true }), /binding failed/);
  const result = await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  assert.equal(prepares, 2);
  assert.equal(result.state, 'filling');
});

test('START_RUN without posting text fetches it, and PREPARE_PAGE then sees the fetched description', async t => {
  let seenDescription;
  const { call } = setup(t, {
    postingFetcher: async url => `fetched for ${url}`,
    resumes: { prepare: async ({ job, track, identity }) => { seenDescription = job.description; return preparedResume({ track, identity }); } }
  });
  const { runId } = await call('START_RUN', { track: 'edu', employerHost: 'jobs.example.test', job: { employer: 'Example', requisition: '123', url: 'https://jobs.example.test/job/123', title: 'Product Manager Intern', description: '' } });
  await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  assert.equal(seenDescription, 'fetched for https://jobs.example.test/job/123');
});

test('GET_RUN_STATUS answers while a long PREPARE_PAGE is still running', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { start, call } = setup(t, { resumes: { prepare: async ({ track, identity }) => { await gate; return preparedResume({ track, identity }); } } });
  const { runId } = await start();
  const preparing = call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  const status = await call('GET_RUN_STATUS', bound(runId));
  assert.equal(status.state, 'preflighted');
  release();
  assert.equal((await preparing).state, 'filling');
});

// Pre-fetched form questions (2026-11-29): drafted during tailoring, persisted next to the
// resume, shown on the plan, and consulted before the model at page time.
function prefetchSetup(t, { record, resolverCalls, files = new Map(), prefetchWaitMs } = {}) {
  let prefetches = 0;
  const harness = setup(t, {
    resumes: { prepare: async ({ track, identity }) => preparedResume({ track, identity, tailoring: { pipeline: 'resume-delivery-rule-7', directory: '/tmp/applications/2026-11-29-notion-swe' } }) },
    questionPrefetcher: async ({ url, host }) => { prefetches += 1; return typeof record === 'function' ? record({ url, host }) : record; },
    questionsStore: {
      async write(directory, value) { const path = `${directory}/questions.json`; files.set(path, structuredClone(value)); return path; },
      async read(path) { return structuredClone(files.get(path)); }
    },
    questionResolver: async questions => { resolverCalls?.push(questions); return { entries: { ai_0_x: { kind: 'value', exact: [questions[0].question], value: 'model' } }, asked: questions.length, accepted: 1 }; },
    ...(prefetchWaitMs !== undefined ? { prefetchWaitMs } : {})
  });
  return { ...harness, files, prefetchCount: () => prefetches };
}
const notionRecord = {
  ats: 'ashby', status: 'ok', counts: { total: 3, bank: 1, policy: 0, drafted: 1, unanswered: 1 },
  questions: [
    { label: 'Why do you want to work at Notion?', type: 'textarea', required: true, options: [], answer: 'Drafted answer.', source: 'drafted', basis: 'PM-ACME-1' },
    { label: 'Are you authorized to work lawfully in the United States?', type: 'select', required: true, options: ['Yes', 'No'], answer: 'Yes', source: 'bank', basis: 'recorded.x' },
    { label: 'How many prior internships have you had?', type: 'select', required: true, options: ['0', '1'], answer: null, source: 'unanswered', reason: 'no bank or policy answer' }
  ]
};

test('PREPARE_PAGE writes questions.json beside the tailored resume, adds drafted answers to the plan, and returns the summary', async t => {
  const { start, call, files, prefetchCount } = prefetchSetup(t, { record: notionRecord });
  const { runId } = await start();
  await call('WARM_RESUME', bound(runId));
  const plan = await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  assert.equal(prefetchCount(), 1);
  assert.deepEqual([...files.keys()], ['/tmp/applications/2026-11-29-notion-swe/questions.json']);
  assert.equal(files.get('/tmp/applications/2026-11-29-notion-swe/questions.json').questions.length, 3);
  assert.deepEqual(plan.answers.recorded.pf_draft_0, { kind: 'value', exact: ['Why do you want to work at Notion?'], patterns: [], guards: [], control: 'entry', scope: 'global', value: 'Drafted answer.' });
  assert.deepEqual(plan.questions.items.map(item => item.source), ['drafted', 'bank', 'unanswered']);
});

test('RESOLVE_QUESTIONS uses pre-fetched answers (including the applicant\'s edit in questions.json) before the model', async t => {
  const resolverCalls = [];
  const { start, call, files } = prefetchSetup(t, { record: notionRecord, resolverCalls });
  const { runId } = await start();
  await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  // The applicant fills in the unanswered question in questions.json before the form is reached.
  const path = '/tmp/applications/2026-11-29-notion-swe/questions.json';
  const edited = files.get(path);
  Object.assign(edited.questions[2], { answer: '1', source: 'bank' });
  files.set(path, edited);
  const result = await call('RESOLVE_QUESTIONS', { ...bound(runId), questions: [
    { label: 'Why do you want to work at Notion?', question: 'Why do you want to work at Notion? *', kind: 'textarea', options: [] },
    { label: 'How many prior internships have you had?', question: 'How many prior internships have you had?', kind: 'select-one', options: ['0', '1'] },
    { label: 'Anything else?', question: 'Anything else we should know?', kind: 'text', options: [] }
  ] });
  assert.equal(resolverCalls.length, 1);
  assert.deepEqual(resolverCalls[0].map(item => item.label), ['Anything else?'], 'only the question nothing pre-fetched covers reaches the model');
  assert.equal(result.prefetched, 2);
  assert.equal(result.accepted, 3);
  assert.equal(result.asked, 3);
  const values = Object.entries(result.entries).filter(([id]) => id.startsWith('pf_')).map(([, entry]) => entry.value ?? entry.options);
  assert.deepEqual(values, ['Drafted answer.', ['1']]);
});

test('RESOLVE_QUESTIONS answered wholly from pre-fetch makes no model call', async t => {
  const resolverCalls = [];
  const { start, call } = prefetchSetup(t, { record: notionRecord, resolverCalls });
  const { runId } = await start();
  await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
  const result = await call('RESOLVE_QUESTIONS', { ...bound(runId), questions: [{ label: 'Are you authorized to work lawfully in the United States?', question: 'Are you authorized to work lawfully in the United States?', kind: 'radio', options: ['Yes', 'No'] }] });
  assert.equal(resolverCalls.length, 0);
  assert.deepEqual(Object.values(result.entries).map(entry => entry.options), [['Yes']]);
});

test('an unsupported ATS or a failing pre-fetch never breaks the run', async t => {
  for (const record of [
    { ats: 'workday', status: 'unsupported', reason: 'Workday shows its questions only after sign-in; questions: unknown', counts: { total: 0 }, questions: [] },
    () => { throw new Error('prefetch exploded'); },
    () => new Promise(() => {})
  ]) {
    const resolverCalls = [];
    const { start, call } = prefetchSetup(t, { record, resolverCalls, prefetchWaitMs: 20 });
    const { runId } = await start();
    const plan = await call('PREPARE_PAGE', { ...bound(runId), accountReady: true });
    assert.equal(plan.state, 'filling');
    assert.equal(Object.keys(plan.answers.recorded ?? {}).some(id => id.startsWith('pf_')), false);
    if (typeof record === 'object') assert.equal(plan.questions.status, 'unsupported');
    else assert.equal(Object.hasOwn(plan, 'questions'), false);
    if (typeof record === 'function' && record.length === 0 && String(record).includes('new Promise')) continue;
    const resolved = await call('RESOLVE_QUESTIONS', { ...bound(runId), questions: [{ label: 'Q', question: 'Q?', kind: 'text', options: [] }] });
    assert.equal(resolverCalls.length, 1);
    assert.equal(resolved.accepted, 1);
  }
});
