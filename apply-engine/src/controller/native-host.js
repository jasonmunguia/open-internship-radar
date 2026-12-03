#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeNativeMessages, encodeNativeMessage } from './native-framing.js';
import { credentialConfig } from './config.js';
import { APPLICANT, trackForEmail } from './applicant.js';
import { assertMessage, makeReply, validMessageId } from '../shared/protocol.js';
import { decideResume } from './resume-judgment.js';
import { loadResumeEvidence } from './resume-evidence.js';
import { fetchPostingDescription } from './posting.js';
import { runTailorPipeline } from './tailor-pipeline.js';
import {
  buildTailoredSnapshot,
  DEFAULT_APPLICATIONS_ROOT,
  DEFAULT_RESUME_RENDERED_ROOT,
  DEFAULT_RESUME_SOURCE_ROOT,
  provesSelectedResumeText,
  resolveTailoringDecision
} from './tailoring.js';

// One line per request in a local log so a stopped run shows its real cause. Message bodies
// never reach it; error text is scrubbed of anything address- or token-shaped.
export function redactDiagnostic(error) {
  return String(error?.message ?? error ?? '')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{10,}\b/g, '<token>')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

// Why a run stopped, in the host log: the code is a constant and the detail is page
// structure (labels, counts, stage), with any email address masked.
export function stopLine(payload) {
  const reason = /^[A-Z][A-Z0-9_]{0,127}$/.test(payload?.reason ?? '') ? payload.reason : 'USER_STOPPED_RUN';
  const detail = typeof payload?.detail === 'string'
    ? payload.detail.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>').replace(/\s+/g, ' ').slice(0, 600)
    : '';
  return `${new Date().toISOString()} STOP ${reason} run=${String(payload?.runId ?? '?').slice(0, 64)}${detail ? ` detail=${detail}` : ''}`;
}

export function createHostLog(path) {
  return async line => {
    try { await appendFile(path, `${line}\n`, { mode: 0o600 }); } catch { /* logging is best effort */ }
  };
}

export async function runNativeHost({ input = process.stdin, output = process.stdout, diagnostics = process.stderr, service, log = async () => {} }) {
  const absorbOutputError = () => {};
  output.on('error', absorbOutputError);
  // Requests are handled concurrently so a status read is never stuck behind a minute of
  // resume tailoring; the service keeps its own ordering for state-changing requests, and
  // reply frames are written one at a time.
  let writes = Promise.resolve();
  const inFlight = new Set();
  let transportFailed = false;
  const respond = async message => {
    const id = validMessageId(message?.id) ? message.id : null;
    const type = typeof message?.type === 'string' ? message.type.slice(0, 40) : '?';
    const started = Date.now();
    let reply;
    try {
      assertMessage(message);
      reply = makeReply(id, await service.handle(message), null);
      await log(`${new Date().toISOString()} ${type} ok ${Date.now() - started}ms`);
      if (type === 'STOP_RUN') await log(stopLine(message.payload));
    } catch (error) {
      // Never print errors or request bodies: dependencies may include secrets in errors.
      diagnostics.write('Native request failed.\n');
      await log(`${new Date().toISOString()} ${type} FAILED ${Date.now() - started}ms ${error?.constructor?.name ?? 'Error'}: ${redactDiagnostic(error)}`);
      reply = makeReply(id, null, { code: 'REQUEST_FAILED', message: 'Native request failed.' });
    }
    let frame;
    try { frame = encodeNativeMessage(reply); } catch {
      frame = encodeNativeMessage(makeReply(id, null, { code: 'REPLY_TOO_LARGE', message: 'Native reply exceeds limit.' }));
    }
    writes = writes.then(() => new Promise((resolve, reject) => {
      output.write(frame, error => error ? reject(error) : resolve());
    })).catch(() => { transportFailed = true; });
    await writes;
  };
  try {
    for await (const message of decodeNativeMessages(input)) {
      const task = respond(message);
      inFlight.add(task);
      task.finally(() => inFlight.delete(task));
    }
    await Promise.all([...inFlight]);
    await writes;
    if (transportFailed) throw new Error('write failed');
    return 0;
  } catch {
    diagnostics.write('Native transport failed.\n');
    return 1;
  } finally {
    output.off('error', absorbOutputError);
    try { await service.disconnect?.(); }
    catch { diagnostics.write('Native disconnect reconciliation failed.\n'); }
  }
}

// The default composition and synthetic tests share this exact provider path.
export async function prepareStandingResume({ job, track, identity }, { resumeTools, fileTools }) {
  const classification = resumeTools.classifyRole(job);
  if (classification.status !== 'selected') throw new Error('Resume tailoring required.');
  const year = resumeTools.selectGraduationYear(job);
  const resumePath = resumeTools.selectStandingResume({ role: classification.role, track, year });
  const inspected = await fileTools.inspectPdf(resumePath);
  if (inspected.pageCount !== 1 || !provesSelectedResumeText(inspected.text, identity?.email, year)) {
    throw new Error('Resume identity or graduation mismatch.');
  }
  return {
    path: inspected.path,
    label: inspected.label,
    sha256: inspected.sha256,
    sizeBytes: inspected.sizeBytes,
    pageCount: inspected.pageCount,
    graduationYear: year,
    identity: { track, emailSha256: createHash('sha256').update(identity.email).digest('hex') }
  };
}

function task14Job(job, track) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw new TypeError('Invalid resume job.');
  // Selection and tailoring accept at most 20,000 characters of posting text. A page extracted
  // from inside the apply flow can run longer; the head of the posting is what matters.
  const description = typeof job.description === 'string' ? job.description : '';
  return {
    company: job.company ?? job.employer,
    title: job.title,
    description: description.length > 20000 ? description.slice(0, 20000) : description,
    track,
    framing: 'corporate'
  };
}

async function defaultResumeCandidates(job, identity, {
  resumeTools,
  sourceRoot,
  readSource = readFile
}) {
  const classification = resumeTools.classifyRole(job);
  const year = resumeTools.selectGraduationYear(job);
  const roles = classification.status === 'selected'
    ? [classification.role]
    : Array.isArray(classification.candidates) && classification.candidates.length
      ? classification.candidates
      : ['ba', 'gtm', 'pm'];
  const candidates = [];
  for (const role of [...new Set(roles)]) {
    let renderedPath;
    try {
      renderedPath = resumeTools.selectStandingResume({
        role,
        framing: job.framing,
        track: job.track,
        year
      });
    } catch {
      continue;
    }
    const filename = basename(renderedPath);
    if (extname(filename).toLowerCase() !== '.pdf') continue;
    const variant = basename(filename, extname(filename));
    const sourcePath = join(sourceRoot, `${variant}.tex`);
    let sourceBytes;
    try {
      sourceBytes = await readSource(sourcePath);
    } catch {
      continue;
    }
    if (!Buffer.isBuffer(sourceBytes)) sourceBytes = Buffer.from(sourceBytes);
    candidates.push({
      variant,
      role,
      track: job.track,
      year,
      framing: job.framing,
      summary: `${role} ${job.framing} standing resume`,
      sourcePath,
      sourceSha256: createHash('sha256').update(sourceBytes).digest('hex'),
      email: identity.email,
      graduationMarker: String(year),
      evidenceIds: []
    });
  }
  if (candidates.length === 0) throw new Error('No canonical resume candidate is available.');
  return candidates;
}

// The engine's resume path (2026-10-02): the shared tailoring pipeline of resume-delivery rule 7.
// Every bullet in bullets.md is eligible; standing variants are never the base; the PDF is
// uploaded only after compose_select / check_fill / check_select / 1-page gates pass.
export async function prepareTailoredResume({ job, track, identity }, {
  resumeTools,
  fileTools,
  model,
  runPipeline = runTailorPipeline,
  pipeline = {}
} = {}) {
  if (!resumeTools || typeof resumeTools.selectGraduationYear !== 'function'
    || !fileTools || typeof fileTools.inspectPdf !== 'function'
    || !identity || typeof identity.email !== 'string') {
    throw new TypeError('Resume preparation dependencies are unavailable.');
  }
  const normalizedJob = task14Job(job, track);
  const graduationYear = resumeTools.selectGraduationYear(normalizedJob);
  return runPipeline(
    { job: { ...job, description: typeof job.description === 'string' ? job.description : '' }, track, identity, graduationYear },
    { model, inspectPdf: fileTools.inspectPdf, ...pipeline }
  );
}

// resume.mode "file": attach the applicant's own one-page PDF for this email track.
export async function prepareOwnResume({ track, identity }, { fileTools, applicant = APPLICANT } = {}) {
  if (!fileTools || typeof fileTools.inspectPdf !== 'function' || !identity || typeof identity.email !== 'string') {
    throw new TypeError('Resume preparation dependencies are unavailable.');
  }
  const path = applicant.resume?.files?.[track];
  if (typeof path !== 'string') throw new Error(`No resume file configured for the ${track} track.`);
  const inspected = await fileTools.inspectPdf(path);
  if (inspected.pageCount !== 1) throw new Error('The configured resume must be a one-page PDF.');
  return {
    path: inspected.path,
    label: inspected.label,
    sha256: inspected.sha256,
    sizeBytes: inspected.sizeBytes,
    pageCount: inspected.pageCount,
    graduationYear: applicant.resume.graduationYear,
    identity: { track, emailSha256: createHash('sha256').update(identity.email).digest('hex') }
  };
}

export async function prepareResume({ job, track, identity }, {
  resumeTools,
  fileTools,
  model,
  loadCandidates,
  loadEvidence,
  evidenceLoader = loadResumeEvidence,
  sourceRoot = DEFAULT_RESUME_SOURCE_ROOT,
  renderedRoot = DEFAULT_RESUME_RENDERED_ROOT,
  applicationsRoot = DEFAULT_APPLICATIONS_ROOT,
  compiler,
  inspectPdf = fileTools?.inspectPdf,
  clock,
  readSource = readFile,
  // The applicant's rule: every application gets Opus tailoring. A clean role classification
  // only picks the variant; it never skips the tailoring pass when a model is configured.
  alwaysTailor = true
} = {}) {
  if (!resumeTools || typeof resumeTools.classifyRole !== 'function'
    || typeof resumeTools.selectGraduationYear !== 'function'
    || typeof resumeTools.selectStandingResume !== 'function'
    || !identity || typeof identity.email !== 'string') {
    throw new TypeError('Resume preparation dependencies are unavailable.');
  }
  const normalizedJob = task14Job(job, track);
  const candidates = typeof loadCandidates === 'function'
    ? await loadCandidates({ job: normalizedJob, track, identity })
    : await defaultResumeCandidates(normalizedJob, identity, { resumeTools, sourceRoot, readSource });
  let decision = await decideResume(normalizedJob, candidates, { model });
  if (alwaysTailor && decision.tailoringState === 'not_required' && model && typeof model.completeJson === 'function') {
    decision = { ...decision, tailor: true, evidenceIds: [], replacements: [], tailoringState: 'required' };
  }
  let awaiting = null;
  let evidence;
  if (decision.tailoringState === 'required') {
    if (typeof loadEvidence === 'function') {
      evidence = await loadEvidence({ job: decision.job, candidate: decision.candidate });
    } else {
      if (typeof evidenceLoader !== 'function') throw new Error('Resume tailoring configuration unavailable.');
      const loaded = await evidenceLoader(decision.candidate);
      if (!loaded || typeof loaded !== 'object' || !Array.isArray(loaded.evidenceIds) || !loaded.index) {
        throw new Error('Resume tailoring configuration unavailable.');
      }
      decision = {
        ...decision,
        candidate: { ...decision.candidate, evidenceIds: loaded.evidenceIds }
      };
      evidence = loaded.index;
    }
    awaiting = decision;
    const standing = base => ({
      ...base,
      tailor: false, evidenceIds: [], replacements: [], tailoringState: 'not_required',
      evidenceIndex: { sourceText: evidence.sourceText, editableSpans: [], items: {} }
    });
    try {
      decision = await resolveTailoringDecision(decision, evidence, { model, sourceRoot });
    } catch (error) {
      // A model failure fails the run: every application carries a tailored resume (the applicant).
      if (error?.code !== 'TAILORING_EMPTY') throw error;
      else {
      // Every rewrite broke a rule: say which, ask once more, and if that fails too, apply with
      // the standing resume rather than losing the application.
      try {
        decision = await resolveTailoringDecision(awaiting, evidence, {
          model,
          sourceRoot,
          feedback: `Your previous proposal was rejected entirely: ${(error.reasons ?? []).join(' ')} Follow every rule above exactly.`
        });
      } catch (retryError) {
        if (retryError?.code !== 'TAILORING_EMPTY') throw retryError;
        const base = awaiting;
        awaiting = null;
        decision = standing(base);
      }
      }
    }
  } else {
    const source = await readSource(decision.candidate.sourcePath, 'utf8');
    const sourceText = Buffer.isBuffer(source) ? source.toString('utf8') : source;
    decision = {
      ...decision,
      evidenceIndex: { sourceText, editableSpans: [], items: {} }
    };
  }
  const snapshotOptions = { sourceRoot, renderedRoot, applicationsRoot, compiler, inspectPdf, clock };
  try {
    return await buildTailoredSnapshot(decision, snapshotOptions);
  } catch (error) {
    // The standing resumes sit exactly at one page. If the rewrite wrapped onto a second page,
    // ask once more with a tighter budget instead of failing the application.
    if (error?.code !== 'RESUME_PAGE_OVERFLOW' || !awaiting) throw error;
    decision = await resolveTailoringDecision(awaiting, evidence, {
      model,
      sourceRoot,
      feedback: 'The previous rewrite pushed the PDF onto a second page. Tighten the rewrites so the page fits, and prefer fewer replacements.'
    });
    return buildTailoredSnapshot(decision, snapshotOptions);
  }
}

export const DEFAULT_RECORDINGS_ROOT = join(homedir(), 'Desktop', 'Applications for workday extension to learn from', 'captures');
const RECORDING_SESSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}Z$/;

// Manual-application captures are written as-is; they never touch policy, journal, or credentials.
// Passwords typed during a recorded application are stored where the engine
// signs in from (Keychain, per site and email track) and never written to disk.
async function defaultWriteCredential(host, track, value) {
  const keychain = await import('./keychain.js');
  await keychain.writeSecret(credentialConfig().siteService, keychain.credentialAccount(host, track), value);
}

function recordedTrack(capture) {
  const email = (capture.fields ?? []).find(field => field?.type === 'email' || /e-?mail/i.test(field?.label ?? ''))?.value;
  if (typeof email !== 'string' || !email.includes('@')) return null;
  return trackForEmail(email);
}

async function saveRecording(payload, recordingsRoot, writeCredential = defaultWriteCredential) {
  const keys = Object.keys(payload).sort().join(',');
  const { session, sequence, capture } = payload;
  if (keys !== 'capture,sequence,session' || !RECORDING_SESSION.test(session)
    || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > 9999
    || capture === null || typeof capture !== 'object' || Array.isArray(capture)) throw new TypeError('Invalid recording.');
  let host;
  try {
    const url = new URL(capture.url);
    if (url.protocol !== 'https:') throw new TypeError('Invalid recording.');
    host = url.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, '');
  } catch { throw new TypeError('Invalid recording.'); }
  const { credentials, ...page } = capture;
  const password = Array.isArray(credentials) ? credentials.find(item => typeof item?.value === 'string' && item.value)?.value : undefined;
  const track = password ? recordedTrack(page) : null;
  let credentialSaved = false;
  if (password && track) {
    await writeCredential(host, track, password);
    page.credentialSaved = { host, track };
    credentialSaved = true;
  }
  const directory = join(recordingsRoot, session);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${String(sequence).padStart(3, '0')}-${host}.json`);
  await writeFile(path, JSON.stringify(page, null, 1), { mode: 0o600 });
  return { saved: true, sequence, credentialSaved };
}

// A stopped run's page, saved where captures live so it can become a test fixture.
// Structure only: the extension never sends field values or passwords here.
async function saveFailure(payload, recordingsRoot) {
  const { runId, code, detail, capture } = payload ?? {};
  if (Object.keys(payload ?? {}).some(key => !['runId', 'code', 'detail', 'capture'].includes(key))
    || typeof runId !== 'string' || runId.length > 128 || !/^[A-Z][A-Z0-9_]{0,127}$/.test(code ?? '')
    || (detail !== undefined && (typeof detail !== 'string' || detail.length > 900))
    || capture === null || typeof capture !== 'object' || Array.isArray(capture)) throw new TypeError('Invalid failure capture.');
  let host;
  try {
    const url = new URL(capture.url);
    if (url.protocol !== 'https:') throw new TypeError('Invalid failure capture.');
    host = url.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, '');
  } catch { throw new TypeError('Invalid failure capture.'); }
  const { credentials: _dropped, ...page } = capture;
  const directory = join(recordingsRoot, 'failures');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
  const path = join(directory, `${stamp}-${host}-${code}.json`);
  await writeFile(path, JSON.stringify({ runId, code, detail: detail ?? '', ...page }, null, 1), { mode: 0o600 });
  return { saved: true };
}

// Lazy composition means PING and installer probes never read user data or credentials.
export function createDefaultService({ resumeDependencies = {}, recordingsRoot = DEFAULT_RECORDINGS_ROOT, writeCredential } = {}) {
  let service;
  let journal;
  return {
    async handle(message) {
      assertMessage(message);
      if (message.type === 'PING') {
        if (Object.keys(message.payload).length) throw new TypeError('Unexpected payload key.');
        return { pong: true };
      }
      if (message.type === 'RECORD_PAGE') return saveRecording(message.payload, recordingsRoot, writeCredential);
      if (message.type === 'RECORD_FAILURE') return saveFailure(message.payload, recordingsRoot);
      if (!service) {
        const [{ createApplicationService }, { loadPolicy }, { openJournal }, { createConfiguredModel }, keychain, resumeTools, fileTools, mailboxTools, fs, path, os] = await Promise.all([
          import('./application-service.js'), import('./policy.js'), import('./journal.js'),
          import('./model-provider.js'),
          import('./keychain.js'), import('./resumes.js'), import('./files.js'),
          import('./mailbox.js'), import('node:fs/promises'), import('node:path'), import('node:os')
        ]);
        const policy = loadPolicy();
        const credentialReferences = credentialConfig();
        const directory = path.join(os.homedir(), 'Library', 'Application Support', 'InternshipApply');
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        journal = openJournal(path.join(directory, 'journal.sqlite'));
        const configuredModel = Object.hasOwn(resumeDependencies, 'model')
          ? resumeDependencies.model
          : await createConfiguredModel();
        const { createQuestionResolver } = await import('./question-resolver.js');
        const { createQuestionsStore, prefetchQuestionAnswers } = await import('./question-prefetch.js');
        service = createApplicationService({ policy, journal,
          questionResolver: configuredModel ? createQuestionResolver({ model: configuredModel }) : undefined,
          questionPrefetcher: request => prefetchQuestionAnswers(request, { model: configuredModel }),
          questionsStore: createQuestionsStore({ applicationsRoot: DEFAULT_APPLICATIONS_ROOT }),
          credentials: {
            async readSite(host, track) {
              try { return await keychain.readSecret(credentialReferences.siteService, keychain.credentialAccount(host, track)); }
              catch (error) { if (error instanceof keychain.SecretNotFoundError) return null; throw error; }
            },
            async readStem() {
              return keychain.readSecret(credentialReferences.stemService, credentialReferences.stemAccount);
            },
            writeSite(host, track, password) {
              return keychain.writeSecret(credentialReferences.siteService, keychain.credentialAccount(host, track), password);
            }
          },
          resumes: {
            prepare: request => APPLICANT.resume.mode === 'file'
              ? prepareOwnResume(request, { fileTools })
              : prepareTailoredResume(request, {
                resumeTools,
                fileTools,
                model: configuredModel,
                ...resumeDependencies
              })
          },
          attachments: { prepareTranscript: fileTools.prepareCanonicalTranscript },
          mailbox: mailboxTools.createMailbox(),
          postingFetcher: fetchPostingDescription
        });
      }
      return service.handle(message);
    },
    async disconnect() { await service?.disconnect(); },
    close() { journal?.close(); }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = createDefaultService();
  const logPath = join(homedir(), 'Library', 'Application Support', 'InternshipApply', 'host.log');
  process.exitCode = await runNativeHost({ service, log: createHostLog(logPath) });
  service.close();
}
