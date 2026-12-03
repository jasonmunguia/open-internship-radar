import { createHash } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import { assertEmailTrack, assertMessage } from '../shared/protocol.js';
import { compileIdentity, compileKnownAnswers } from './policy.js';
import { extendPasswordStem, passwordSatisfies } from './passwords.js';
import { extractPublishedCompensation } from './compensation.js';
import { compileMailboxTarget } from './mailbox.js';
import { draftedPlanEntries, prefetchedEntries, questionsSummary } from './question-prefetch.js';

const ACTIVE_STATES = new Set(['preflighted', 'account_ready', 'resume_ready', 'filling']);
export const REVIEW_CHECKS = Object.freeze([
  'jobOpen', 'identityMatches', 'duplicateCheckPassed', 'resumeMatches',
  'requiredFieldsVerified', 'noUnresolvedQuestions', 'noValidationErrors',
  'noUnapprovedAttestations', 'crossFieldConsistency', 'submitEnabled', 'snapshotCaptured'
]);
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid payload object.');
  return value;
}
function text(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192) throw new TypeError('Invalid payload text.');
  return value;
}
function keys(value, allowed) {
  object(value);
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new TypeError('Unexpected payload key.');
}
export function normalizeEmployerHost(host) {
  text(host);
  let url;
  try { url = new URL(host.includes('://') ? host : `https://${host}`); } catch { throw new TypeError('Invalid employer host.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') {
    throw new TypeError('Invalid employer host.');
  }
  return url.hostname.toLowerCase().replace(/\.$/, '');
}
function jobHost(value) {
  const url = new URL(text(value));
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new TypeError('Invalid job URL.');
  return normalizeEmployerHost(url.origin);
}
function stateIs(run, states) {
  if (!states.includes(run.state)) throw new Error('Operation is invalid for run state.');
}
function status(run) {
  return { runId: run.id, state: run.state, track: run.request.emailTrack, employerHost: jobHost(run.request.url), startedAt: run.request.requestedAt };
}

function mailboxAdapter(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.wd\d+(?:-impl)?\.myworkdayjobs\.com$/.test(host)) return 'workday';
  if (['boards.greenhouse.io', 'job-boards.greenhouse.io'].includes(host)) return 'greenhouse';
  if (host === 'jobs.lever.co') return 'lever';
  if (host === 'jobs.ashbyhq.com') return 'ashby';
  if (host === 'jobs.smartrecruiters.com') return 'smartrecruiters';
  return 'generic';
}

function sameRequisition(left, right) {
  return left.normalize('NFKC').toLowerCase() === right.normalize('NFKC').toLowerCase();
}

function compiledTarget(run, journal) {
  const persisted = journal.getApplicationTarget?.(run.id);
  const facts = persisted ?? {
    adapter: mailboxAdapter(run.job.url),
    url: run.job.url,
    requisition: run.job.requisition
  };
  return compileMailboxTarget(facts);
}

function validPreparedTranscript(value) {
  return value === null || (value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.path === 'string' && isAbsolute(value.path) && value.path === value.canonicalRealpath
    && basename(value.path) === 'Current Transcript.pdf' && value.label === 'Current Transcript.pdf'
    && /^[a-f\d]{64}$/.test(value.sha256 ?? '')
    && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes > 0
    && Number.isSafeInteger(value.pageCount) && value.pageCount > 0
    && value.immutable === true);
}

function validPreparedResume(resume, identity) {
  if (!resume || typeof resume !== 'object' || Array.isArray(resume)
    || typeof resume.path !== 'string' || !isAbsolute(resume.path) || /[\u0000-\u001f\u007f]/.test(resume.path)
    || typeof resume.label !== 'string' || !resume.label || basename(resume.path) !== resume.label
    || /[\\/\u0000-\u001f\u007f]/.test(resume.label)
    || !/^[a-f\d]{64}$/.test(resume.sha256 ?? '') || resume.pageCount !== 1
    || !Number.isSafeInteger(resume.sizeBytes) || resume.sizeBytes <= 0
    || Object.hasOwn(resume, 'year') || !Number.isSafeInteger(resume.graduationYear)
    || resume.graduationYear < 2000 || resume.graduationYear > 2100
    || !resume.identity || typeof resume.identity !== 'object' || Array.isArray(resume.identity)
    || resume.identity.track !== identity.track
    || !/^[a-f\d]{64}$/.test(resume.identity.emailSha256 ?? '')) return false;
  const selectedEmailSha256 = createHash('sha256').update(identity.email).digest('hex');
  if (resume.identity.emailSha256 !== selectedEmailSha256) return false;

  const hasSource = Object.hasOwn(resume, 'source');
  const hasSnapshot = Object.hasOwn(resume, 'snapshot');
  if (hasSource !== hasSnapshot) return false;
  if (hasSource) {
    const variant = resume.source?.variant;
    if (typeof variant !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(variant)
      || resume.label !== `${variant}.pdf`
      || typeof resume.source?.path !== 'string' || basename(resume.source.path) !== `${variant}.tex`
      || typeof resume.snapshot?.sourcePath !== 'string' || basename(resume.snapshot.sourcePath) !== `${variant}.tex`) return false;
  }
  return true;
}

export function createApplicationService({ policy, journal, credentials, resumes, attachments, mailbox, questionResolver, postingFetcher, questionPrefetcher, questionsStore, prefetchWaitMs = 60_000 }) {
  const seen = new Set();
  const jobContexts = new Map();
  // Resume preparation started early by WARM_RESUME, keyed by run id. Always a promise that
  // settles to { resume } or { error } so a background failure can never go unhandled.
  const resumeWarmups = new Map();
  const boundRuns = new Set();
  // Form questions pre-fetched from the ATS's public data, started with the run so written
  // answers are drafted while the resume is tailored. Always a promise that settles to the
  // record or null: a pre-fetch failure never fails a run.
  const questionPrefetches = new Map();
  const questionFiles = new Map();
  function startPrefetch(run, job, track) {
    if (typeof questionPrefetcher !== 'function' || questionPrefetches.has(run.id)) return;
    const answers = structuredClone(compileKnownAnswers(policy, track, {}));
    delete answers.credentials;
    questionPrefetches.set(run.id, Promise.resolve()
      .then(() => questionPrefetcher({ url: run.job.url, job, answers, host: jobHost(run.job.url) }))
      .then(record => (record && typeof record === 'object' ? record : null), () => null));
  }
  function settledWithin(promise, ms) {
    let timer;
    return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(undefined), ms); })]).finally(() => clearTimeout(timer));
  }
  async function persistQuestions(runId, record, directory) {
    if (!record || !questionsStore || typeof questionsStore.write !== 'function' || questionFiles.has(runId)) return;
    try {
      const path = await questionsStore.write(directory, record);
      if (typeof path === 'string') questionFiles.set(runId, path);
    } catch { /* the in-memory record still serves the run */ }
  }
  // The page-time copy: questions.json as it is now on disk (the applicant may have edited an answer),
  // else the in-memory record.
  async function currentQuestions(runId) {
    const path = questionFiles.get(runId);
    if (path && typeof questionsStore?.read === 'function') {
      try { return await questionsStore.read(path); } catch { /* fall back to memory */ }
    }
    const pending = questionPrefetches.get(runId);
    return pending ? (await settledWithin(pending, 5_000)) ?? null : null;
  }
  // Serialize calls even when the service is used outside the native transport.
  let queue = Promise.resolve();
  async function dispatch(message) {
    assertMessage(message);
    if (seen.has(message.id)) throw new Error('Repeated message id.');
    if (seen.size >= 10000) throw new Error('Native session message limit reached.');
    seen.add(message.id);
    const p = message.payload;
    if (message.type === 'PING') { keys(p, []); return { pong: true }; }
    if (message.type === 'START_RUN') {
      keys(p, ['track', 'employerHost', 'job']);
      const track = assertEmailTrack(p.track);
      const host = normalizeEmployerHost(p.employerHost);
      keys(p.job, ['employer', 'requisition', 'url', 'title', 'description']);
      if (jobHost(p.job.url) !== host) throw new Error('Run binding mismatch.');
      let description = p.job.description ?? "";
      if (typeof description !== "string" || description.length > 500000) throw new TypeError("Invalid job description.");
      // A run started from inside the apply flow has no posting text on screen; fetch it so
      // selection and tailoring see the real job, not an empty string.
      // Also when the page text is thin (Greenhouse's embedded form carries only the form):
      // the posting API's text wins when it is longer.
      if (description.trim().length < 1500 && typeof postingFetcher === 'function') {
        const fetched = await postingFetcher(p.job.url);
        if (typeof fetched === 'string' && fetched.trim().length > description.trim().length && fetched.length <= 500000) description = fetched;
      }
      const descriptionHash = createHash("sha256").update(description).digest("hex");
      const identity = compileIdentity(policy, track);
      const run = journal.createRun({ employer: text(p.job.employer), requisition: text(p.job.requisition), url: p.job.url, title: text(p.job.title), emailTrack: track, userSelected: true, descriptionHash });
      journal.recordRunContext?.(run.id, { description });
      jobContexts.set(run.id, { ...run.job, description });
      startPrefetch(run, { ...run.job, description }, track);
      boundRuns.add(run.id);
      const preflighted = journal.transitionRun(run.id, 'preflighted', { status: 'selected' });
      return { ...status(preflighted), identity };
    }
    const extraKeys = {
      PREPARE_PAGE: ['accountReady', 'jobDescription'], SAVE_PAGE_RESULT: ['result'], GET_PASSWORD: ['constraints', 'purpose'],
      READY_FOR_REVIEW: ['checks'], OBSERVE_SUBMISSION: ['outcome', 'confirmationNumber', 'confirmationUrl', 'emailReceiptIdentifier'],
      GET_VERIFICATION: ['after'], GET_RECEIPT: ['after'], BIND_APPLICATION_TARGET: ['application'], GET_RUN_STATUS: [], STOP_RUN: ['reason', 'detail'], RESOLVE_QUESTIONS: ['questions'],
      WARM_RESUME: ['jobDescription']
    }[message.type];
    if (!extraKeys) throw new TypeError('Unsupported request type.');
    keys(p, ['runId', 'track', 'employerHost', ...extraKeys]);
    const run = journal.getRun(text(p.runId));
    if (!run || assertEmailTrack(p.track) !== run.request.emailTrack || normalizeEmployerHost(p.employerHost) !== jobHost(run.request.url)) {
      throw new Error('Run binding mismatch.');
    }
    boundRuns.add(run.id);
    const host = jobHost(run.request.url);
    if (message.type === 'GET_RUN_STATUS') return { ...status(run), identity: compileIdentity(policy, p.track) };
    if (message.type === 'BIND_APPLICATION_TARGET') {
      stateIs(run, [...ACTIVE_STATES, 'verifying', 'ready_for_user_submit']);
      keys(p.application, ['adapter', 'url', 'requisition']);
      let target;
      try { target = compileMailboxTarget(p.application); } catch (error) {
        // Say which target was refused (adapter, host, path only) so the host log is useful.
        let where = '?';
        try { const u = new URL(p.application?.url); where = `${u.hostname}${u.pathname}`; } catch { /* keep ? */ }
        throw new TypeError(`${error?.message ?? 'Mailbox target is invalid.'} adapter=${p.application?.adapter} at=${where.slice(0, 120)} req=${String(p.application?.requisition ?? '').slice(0, 40)}`);
      }
      const original = run.job.requisition;
      if (!original.startsWith('url-') && !sameRequisition(original, p.application.requisition)) {
        throw new Error('Application requisition does not match the selected job.');
      }
      const applicationTarget = journal.recordApplicationTarget(run.id, p.application);
      return {
        ...status(run),
        applicationTarget: {
          adapter: target.adapter,
          pageHost: target.pageHost,
          requisition: applicationTarget.requisition
        }
      };
    }
    if (message.type === 'GET_VERIFICATION' || message.type === 'GET_RECEIPT') {
      stateIs(run, message.type === 'GET_VERIFICATION' ? [...ACTIVE_STATES] : ['user_submitting']);
      if (!mailbox || typeof mailbox[message.type === 'GET_VERIFICATION' ? 'findVerification' : 'findReceipt'] !== 'function') {
        throw new Error('Mailbox is unavailable.');
      }
      const after = Date.parse(run.request.requestedAt);
      if (!Number.isSafeInteger(after) || after <= 0 || (p.after !== undefined && p.after !== after)) {
        throw new TypeError('Mailbox timestamp is invalid.');
      }
      const target = compiledTarget(run, journal);
      const method = message.type === 'GET_VERIFICATION' ? 'findVerification' : 'findReceipt';
      const request = { track: p.track, target, after };
      if (message.type === 'GET_RECEIPT') {
        const attempts = run.submitAttempts;
        const clickedAt = Date.parse(Array.isArray(attempts) ? attempts.at(-1)?.clickedAt : '');
        if (!Number.isSafeInteger(clickedAt) || clickedAt < after) throw new TypeError('Mailbox submission attempt timestamp is invalid.');
        request.submissionAttemptAt = clickedAt;
      }
      const artifact = await mailbox[method](request);
      return { ...status(run), artifact };
    }
    if (message.type === 'GET_PASSWORD') {
      stateIs(run, [...ACTIVE_STATES]);
      const purpose = p.purpose ?? 'login';
      if (!['create', 'login'].includes(purpose)) throw new TypeError('Invalid credential purpose.');
      const constraints = p.constraints === undefined ? {} : p.constraints;
      keys(constraints, ['minLength', 'maxLength', 'requiredCharacterClasses']);
      for (const field of ['minLength', 'maxLength']) {
        if (constraints[field] !== undefined && (!Number.isInteger(constraints[field]) || constraints[field] < 0 || constraints[field] > 1024)) throw new TypeError('Invalid password length constraint.');
      }
      if (constraints.minLength !== undefined && constraints.maxLength !== undefined && constraints.minLength > constraints.maxLength) {
        throw new TypeError('Invalid password length constraint.');
      }
      const classes = constraints.requiredCharacterClasses;
      const acceptedClasses = ['lowercase', 'uppercase', 'digit', 'number', 'special', 'symbol'];
      if (classes !== undefined && (!Array.isArray(classes) || classes.length > acceptedClasses.length
        || Array.from(classes).some(value => typeof value !== 'string' || !acceptedClasses.includes(value))
        || new Set(classes).size !== classes.length)) {
        throw new TypeError('Invalid password character class constraint.');
      }
      let password = await credentials.readSite(host, p.track);
      if (password !== null && (typeof password !== 'string' || !password)) throw new Error('Credential unavailable.');
      const existing = password !== null;
      if (password === null || (purpose === 'create' && !passwordSatisfies(password, constraints))) {
        password = extendPasswordStem(await credentials.readStem(), constraints);
        await credentials.writeSite(host, p.track, password);
      }
      if (typeof password !== 'string' || !password) throw new Error('Credential unavailable.');
      // existing tells the driver whether this host already has an account to sign into.
      return { runId: run.id, password, existing };
    }
    if (message.type === 'WARM_RESUME' || message.type === 'PREPARE_PAGE') {
      stateIs(run, [...ACTIVE_STATES]);
      const identity = compileIdentity(policy, p.track);
      if (p.jobDescription !== undefined && (typeof p.jobDescription !== 'string' || p.jobDescription.length > 500000
        || createHash('sha256').update(p.jobDescription).digest('hex') !== run.request.descriptionHash)) {
        throw new Error('Matching job context required after restart.');
      }
      let job = jobContexts.get(run.id);
      if (!job) {
        const description = p.jobDescription ?? journal.getRunContext?.(run.id)?.description;
        if (typeof description !== 'string' || description.length > 500000 || createHash('sha256').update(description).digest('hex') !== run.request.descriptionHash) {
          throw new Error('Matching job context required after restart.');
        }
        job = { ...run.job, description };
        jobContexts.set(run.id, job);
      }
      startPrefetch(run, job, p.track);
      if (!resumeWarmups.has(run.id)) {
        resumeWarmups.set(run.id, resumes.prepare({ job, track: p.track, identity })
          .then(resume => ({ resume }), error => ({ error })));
      }
      if (message.type === 'WARM_RESUME') return { ...status(run), warming: true };
      if (p.accountReady !== true) throw new Error('Account readiness is required.');
      const settled = await resumeWarmups.get(run.id);
      if (settled.error) {
        // Let a later PREPARE_PAGE retry rather than replaying one failure forever.
        resumeWarmups.delete(run.id);
        throw settled.error;
      }
      const { resume } = settled;
      if (!validPreparedResume(resume, identity)) throw new Error('Resume preparation failed.');
      const transcript = attachments?.prepareTranscript ? await attachments.prepareTranscript() : null;
      if (!validPreparedTranscript(transcript)) throw new Error('Transcript preparation failed.');
      let current = run;
      if (current.state === 'preflighted') current = journal.transitionRun(run.id, 'account_ready', { status: 'confirmed' });
      if (current.state === 'account_ready') current = journal.transitionRun(run.id, 'resume_ready', { hash: resume.sha256 });
      if (current.state === 'resume_ready') current = journal.transitionRun(run.id, 'filling');
      const answers = structuredClone(compileKnownAnswers(policy, p.track, { ...job, resume }));
      delete answers.credentials;
      const compensation = extractPublishedCompensation(job.description);
      // Tailoring takes minutes, so the pre-fetch has normally finished; if not, the page goes on
      // without it and questions.json is written when it lands.
      let questions = null;
      const prefetch = questionPrefetches.get(run.id);
      if (prefetch) {
        const directory = resume.tailoring?.directory;
        const record = await settledWithin(prefetch, prefetchWaitMs);
        if (record === undefined) prefetch.then(late => persistQuestions(run.id, late, directory));
        else if (record) {
          await persistQuestions(run.id, record, directory);
          const drafted = draftedPlanEntries(record);
          if (Object.keys(drafted).length) answers.recorded = { ...(answers.recorded ?? {}), ...drafted };
          questions = questionsSummary(record);
        }
      }
      return {
        ...status(current), answers, resume, transcript,
        resolved: compensation ? { 'compensation.rule': compensation } : {},
        ...(questions ? { questions } : {})
      };
    }
    if (message.type === 'RESOLVE_QUESTIONS') {
      stateIs(run, [...ACTIVE_STATES]);
      if (!Array.isArray(p.questions) || p.questions.length > 20) throw new Error('Invalid questions.');
      // Pre-fetched answers (bank, policy, drafted, or the applicant's edit in questions.json) first, by
      // exact normalized label; only what they leave goes to the model.
      const prefetched = prefetchedEntries(p.questions, await currentQuestions(run.id), host);
      const rest = p.questions.filter((_, index) => !prefetched.matched.has(index));
      const fromPrefetch = Object.keys(prefetched.entries).length;
      if (!rest.length || typeof questionResolver !== 'function') {
        return { ...status(run), entries: prefetched.entries, asked: p.questions.length, accepted: fromPrefetch, prefetched: fromPrefetch };
      }
      const answers = structuredClone(compileKnownAnswers(policy, p.track, {}));
      delete answers.credentials;
      const resolved = await questionResolver(rest, { answers, employerHost: host });
      return {
        ...status(run),
        entries: { ...(resolved?.entries ?? {}), ...prefetched.entries },
        asked: (resolved?.asked ?? 0) + fromPrefetch,
        accepted: (resolved?.accepted ?? 0) + fromPrefetch,
        prefetched: fromPrefetch
      };
    }
    if (message.type === 'SAVE_PAGE_RESULT') {
      stateIs(run, ['filling']);
      keys(p.result, ['stage', 'fingerprint', 'adapter', 'actions', 'readbackSummary']);
      return { ...status(run), page: journal.recordPage(run.id, p.result) };
    }
    if (message.type === 'READY_FOR_REVIEW') {
      stateIs(run, ['filling', 'verifying']);
      keys(p.checks, REVIEW_CHECKS);
      if (!REVIEW_CHECKS.every(key => p.checks[key] === true)) throw new Error('Review checks are incomplete.');
      if (run.state === 'filling') journal.transitionRun(run.id, 'verifying', { status: 'passed' });
      return status(journal.transitionRun(run.id, 'ready_for_user_submit', { status: 'passed' }));
    }
    if (message.type === 'OBSERVE_SUBMISSION') {
      if (p.outcome === 'clicked') {
        stateIs(run, ['ready_for_user_submit']);
        return status(journal.transitionRun(run.id, 'user_submitting', { outcome: 'pending' }));
      }
      stateIs(run, ['user_submitting']);
      if (p.outcome === 'unknown') return status(journal.transitionRun(run.id, 'reconciliation_required', { outcome: 'unknown' }));
      if (p.outcome !== 'confirmed' || (!p.confirmationNumber && !p.confirmationUrl && !p.emailReceiptIdentifier)) throw new Error('Submission confirmation evidence required.');
      if (p.confirmationNumber !== undefined) text(p.confirmationNumber);
      if (p.emailReceiptIdentifier !== undefined) text(p.emailReceiptIdentifier);
      const targetHost = journal.getApplicationTarget?.(run.id)?.url;
      if (p.confirmationUrl !== undefined && ![host, ...(targetHost ? [jobHost(targetHost)] : [])].includes(jobHost(p.confirmationUrl))) throw new Error('Run binding mismatch.');
      journal.transitionRun(run.id, 'submitted', { outcome: 'confirmed' });
      return status(journal.transitionRun(run.id, 'receipt_confirmed', { outcome: 'confirmed', confirmationNumber: p.confirmationNumber, confirmationUrl: p.confirmationUrl, emailReceiptIdentifier: p.emailReceiptIdentifier }));
    }
    stateIs(run, [...ACTIVE_STATES, 'verifying', 'ready_for_user_submit']);
    const reason = typeof p.reason === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(p.reason) ? p.reason : 'USER_STOPPED_RUN';
    const cause = /CAPTCHA/.test(reason) ? 'captcha_required'
      : /REQUIRED_FIELDS|UNKNOWN_QUESTION/.test(reason) ? 'unknown_required_question'
        : /RESUME|ATTACHMENT|PROFILE/.test(reason) ? 'resume_upload_mismatch'
          : /READBACK|VALIDATION|CUSTOM_CONTROL/.test(reason) ? 'field_readback_failed'
            : /ACCOUNT|IDENTITY|CREDENTIAL/.test(reason) ? 'account_or_identity_mismatch'
              : /SUBMISSION|RECONCIL/.test(reason) ? 'submission_outcome_uncertain'
                : 'unsupported_ats_or_frame';
    return status(journal.transitionRun(run.id, 'exception', { cause, code: reason, resolution: reason }));
  }
  return Object.freeze({
    async disconnect() {
      await queue;
      for (const runId of boundRuns) {
        if (journal.getRun(runId)?.state === 'user_submitting') {
          journal.transitionRun(runId, 'reconciliation_required', { outcome: 'unknown' });
        }
      }
      jobContexts.clear();
      resumeWarmups.clear();
      questionPrefetches.clear();
      questionFiles.clear();
    },
    handle(message) {
    // A status read changes nothing, so it must not wait behind a minute of resume tailoring
    // (the extension's status poll timed out there and showed NATIVE_STATUS_UNAVAILABLE).
    if (message?.type === 'GET_RUN_STATUS') return Promise.resolve().then(() => dispatch(message));
    const result = queue.then(() => dispatch(message));
    queue = result.catch(() => {});
    return result;
  } });
}
