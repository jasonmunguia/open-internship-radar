import { createWindowManager } from './window-manager.js';
import { createNativeClient } from './native-client.js';
import { runUntilReview, detectAdapter } from './orchestrator.js';
import { createContentInvoker, createPageDriver } from './page-driver.js';
import { buildReviewReport, REVIEW_REPORTS_KEY } from './review-model.js';
import { createNotifier, focusNotifiedTab, runNotice } from './notifier.js';
import { createRecorder } from './recorder.js';
import { captureFailure } from './failure-capture.js';

const RUNS_KEY = 'applicationRuns';
const CLICKS_KEY = 'pendingClickObservations';
const clickKey = value => JSON.stringify([value.runId, value.track, value.employerHost]);
function observedClickAuthorization(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'applicationHost,documentEpoch,label,tabId,token,windowId'
      || !Number.isInteger(value.tabId) || !Number.isInteger(value.windowId)
      || !/^[a-z0-9.-]+$/.test(value.applicationHost ?? '')
      || !/^[A-Fa-f0-9]{64}$/.test(value.token ?? '')
      || !/^[A-Za-z0-9_-]{32,128}$/.test(value.documentEpoch ?? '')
      || typeof value.label !== 'string' || !value.label.trim() || value.label !== value.label.trim()
      || value.label.length > 160 || /[\u0000-\u001f\u007f]/.test(value.label)) {
    throw codeError('UNAUTHORIZED_SENDER');
  }
  return {
    tabId: value.tabId,
    windowId: value.windowId,
    applicationHost: value.applicationHost,
    token: value.token,
    documentEpoch: value.documentEpoch,
    label: value.label
  };
}
function clickRecord(value, authorization = value?.authorization) {
  if (typeof value?.runId !== 'string' || !value.runId || value.runId.length > 256 || !['edu', 'personal'].includes(value.track) || typeof value.employerHost !== 'string' || !/^[a-z0-9.-]+$/.test(value.employerHost)) throw codeError('INVALID_NATIVE_REQUEST');
  return {
    runId: value.runId,
    track: value.track,
    employerHost: value.employerHost,
    timestamp: Number.isSafeInteger(value.timestamp) && value.timestamp >= 0 ? value.timestamp : Date.now(),
    ...(authorization === undefined ? {} : { authorization: observedClickAuthorization(authorization) })
  };
}
const STATES = new Set(['queued', 'preflighted', 'account_ready', 'resume_ready', 'filling', 'verifying', 'ready_for_user_submit', 'user_submitting', 'submitted', 'receipt_confirmed', 'exception', 'reconciliation_required']);
const TERMINAL = new Set(['exception', 'receipt_confirmed']);
const SUBMITTING = new Set(['user_submitting', 'submitted', 'reconciliation_required']);
const EXCEPTION_CODE = /^[A-Z][A-Z0-9_]{0,127}$/;
const APPLICATION_ADAPTERS = new Set(['workday', 'greenhouse', 'lever', 'ashby', 'smartrecruiters']);
const bound = run => ({ runId: run.runId, track: run.track, employerHost: run.employerHost });
// STOP_RUN carries the real exception code and its detail so the journal and host log say why.
const stopPayload = (run, code, detail) => ({
  ...bound(run),
  ...(EXCEPTION_CODE.test(code ?? '') ? { reason: code } : {}),
  ...(typeof detail === 'string' && detail ? { detail: detail.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 900) } : {})
});
const codeError = code => Object.assign(new Error(code), { code });
async function hash(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
function safeUrl(tab) {
  let url;
  try { url = new URL(tab?.url); } catch { throw codeError('INVALID_TAB'); }
  if (!Number.isInteger(tab?.id) || !['http:', 'https:'].includes(url.protocol)) throw codeError('INVALID_TAB');
  // The controller binds only HTTPS origins. Do not silently upgrade an HTTP page.
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw codeError('HTTPS_REQUIRED');
  return url;
}

function publicUrl(value) {
  const url = safeUrl({ id: 1, url: value });
  url.search = '';
  url.hash = '';
  return url.href;
}

function publicText(value, limit = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) throw codeError('INVALID_JOB_CONTEXT');
  return value.trim().replace(/\s+/g, ' ');
}

function publicJob(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codeError('INVALID_JOB_CONTEXT');
  return {
    employer: publicText(value.employer),
    title: publicText(value.title),
    requisition: publicText(value.requisition),
    url: publicUrl(value.url)
  };
}

function applicationTarget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !APPLICATION_ADAPTERS.has(value.adapter)
      || typeof value.requisition !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value.requisition)) throw codeError('INVALID_APPLICATION_TARGET');
  let url = publicUrl(value.url);
  // publicUrl drops the query for privacy; Greenhouse's embedded form identifies the job only
  // there, so keep exactly its board and job id parameters.
  try {
    const raw = new URL(value.url);
    if (value.adapter === 'greenhouse' && /^\/embed\//.test(raw.pathname)) {
      const kept = new URLSearchParams();
      for (const key of ['for', 'token', 'gh_jid']) if (raw.searchParams.get(key)) kept.set(key, raw.searchParams.get(key));
      if ([...kept.keys()].length) url = `${publicUrl(value.url).split('?')[0]}?${kept.toString()}`;
    }
  } catch { /* keep the public URL */ }
  return { adapter: value.adapter, url, requisition: value.requisition };
}

function urlHasRequisition(url, requisition) {
  let evidence;
  try { evidence = decodeURIComponent(`${url.pathname}${url.search}`); } catch { return false; }
  const escaped = requisition.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9])${escaped}([^A-Za-z0-9]|$)`, 'i').test(evidence);
}

export function inferApplicationTarget(job, page) {
  const adapter = detectAdapter(page?.url, page?.signals ?? {});
  if (!APPLICATION_ADAPTERS.has(adapter)) return null;
  const url = safeUrl({ id: 1, url: page.url });
  let requisition = typeof job?.requisition === 'string' ? job.requisition : '';
  if (!requisition.startsWith('url-') && urlHasRequisition(url, requisition)) {
    return applicationTarget({ adapter, url: url.href, requisition });
  }
  const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
  let candidate;
  if (adapter === 'workday') {
    const jobIndex = segments.findIndex(value => value.toLowerCase() === 'job');
    const afterJob = jobIndex >= 0 ? segments.slice(jobIndex + 1) : [];
    candidate = [...afterJob].reverse().find(value => !/^(?:apply|autofillwithresume|en-[a-z]{2})$/i.test(value)
      && /\d/.test(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value));
  } else if (adapter === 'greenhouse') {
    const jobsIndex = segments.findIndex(value => value.toLowerCase() === 'jobs');
    // The embedded form (/embed/job_app?token=<id>&gh_jid=<id>) carries the id as a query.
    candidate = jobsIndex >= 0 ? segments[jobsIndex + 1] : (url.searchParams.get('token') ?? url.searchParams.get('gh_jid') ?? undefined);
  } else {
    candidate = segments[1];
  }
  if (typeof candidate !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(candidate)
      || !urlHasRequisition(url, candidate)) return null;
  requisition = candidate;
  return applicationTarget({ adapter, url: url.href, requisition });
}

// Task 12 replaces this intentionally conservative, isolated extraction seam.
export async function describeJob(tab, chrome) {
  const url = safeUrl(tab); let extracted = {};
  try {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({
      // Workday's h1 is the career-site name; the posting title and body carry automation ids.
      // querySelector on a selector list returns the first match in document order, and the
      // career-site h1 precedes the posting header: try each selector in priority order.
      title: ['[data-automation-id="jobPostingHeader"]', 'h1'].map(s => document.querySelector(s)?.textContent?.trim()).find(Boolean) || document.title,
      description: (['[data-automation-id="jobPostingDescription"]', '[itemprop="description"]', 'main', 'article'].map(s => document.querySelector(s)?.innerText).find(Boolean) || '').slice(0, 500000),
      requisition: document.querySelector('[itemprop="identifier"]')?.textContent?.trim() || ''
    }) });
    extracted = frame?.result ?? {};
  } catch { /* An extraction failure leaves a conservative URL identity. */ }
  return {
    employer: url.hostname, url: url.href,
    requisition: typeof extracted.requisition === 'string' && extracted.requisition.trim() ? extracted.requisition.slice(0, 256) : `url-${await hash(url.href)}`,
    title: typeof extracted.title === 'string' && extracted.title.trim() ? extracted.title.slice(0, 256) : (tab.title || url.hostname).slice(0, 256),
    description: typeof extracted.description === 'string' ? extracted.description.slice(0, 500000) : ''
  };
}

function storedRun(value) {
  if (!value || !Number.isInteger(value.tabId) || !['edu', 'personal'].includes(value.track) || !STATES.has(value.state)) throw codeError('INVALID_STORED_BINDING');
  const host = value.employerHost;
  if (typeof host !== 'string' || !/^[a-z0-9.-]+$/.test(host)) throw codeError('INVALID_STORED_BINDING');
  const result = { tabId: value.tabId, track: value.track, employerHost: host, state: value.state, verifiedFieldCount: Number.isInteger(value.verifiedFieldCount) && value.verifiedFieldCount >= 0 ? value.verifiedFieldCount : 0 };
  if (Number.isInteger(value.windowId)) result.windowId = value.windowId;
  if (typeof value.runId === 'string' && value.runId.length > 0 && value.runId.length <= 256) result.runId = value.runId;
  if (/^[a-f0-9]{64}$/.test(value.jobHash)) result.jobHash = value.jobHash;
  if (EXCEPTION_CODE.test(value.exception ?? '')) result.exception = value.exception;
  if (typeof value.exceptionDetail === 'string' && value.exceptionDetail.length <= 900) result.exceptionDetail = value.exceptionDetail;
  if (value.stopPending === true) result.stopPending = true;
  if (value.clickObserved === true) result.clickObserved = true;
  if (typeof value.resume?.filename === 'string' && value.resume.filename.length <= 128 && !/[\\/]/.test(value.resume.filename) && /^[a-f0-9]{64}$/.test(value.resume.sha256)) result.resume = { filename: value.resume.filename, sha256: value.resume.sha256 };
  if (/^[a-f0-9]{64}$/.test(value.identityEmailSha256 ?? '')) result.identityEmailSha256 = value.identityEmailSha256;
  if (typeof value.startedAt === 'string' && Number.isSafeInteger(Date.parse(value.startedAt))) result.startedAt = value.startedAt;
  if (typeof value.applicationHost === 'string' && /^[a-z0-9.-]+$/.test(value.applicationHost)) result.applicationHost = value.applicationHost;
  if (value.job !== undefined) result.job = publicJob(value.job);
  if (value.applicationTarget !== undefined) result.applicationTarget = applicationTarget(value.applicationTarget);
  if (value.reviewBinding && /^[A-Za-z0-9_-]{32,128}$/.test(value.reviewBinding.documentEpoch ?? '')
      && /^[A-Fa-f0-9]{64}$/.test(value.reviewBinding.token ?? '')
      && typeof value.reviewBinding.finalLabel === 'string' && value.reviewBinding.finalLabel.trim()
      && value.reviewBinding.finalLabel === value.reviewBinding.finalLabel.trim()
      && value.reviewBinding.finalLabel.length <= 160
      && !/[\u0000-\u001f\u007f]/.test(value.reviewBinding.finalLabel)) {
    result.reviewBinding = {
      documentEpoch: value.reviewBinding.documentEpoch,
      token: value.reviewBinding.token,
      finalLabel: value.reviewBinding.finalLabel
    };
  }
  return result;
}

function clickMatchesRun(run, record) {
  const authorization = record?.authorization;
  return !authorization || Boolean(run?.reviewBinding
    && run.runId === record.runId
    && run.track === record.track
    && run.employerHost === record.employerHost
    && run.tabId === authorization.tabId
    && run.windowId === authorization.windowId
    && (run.applicationHost ?? run.employerHost) === authorization.applicationHost
    && run.reviewBinding.documentEpoch === authorization.documentEpoch
    && run.reviewBinding.token === authorization.token
    && run.reviewBinding.finalLabel === authorization.label);
}

export function createBackground(chrome, {
  describeJob: describe = tab => describeJob(tab, chrome), nativeOptions = {},
  orchestrate = runUntilReview, driverFactory = createPageDriver,
  buildReport = buildReviewReport, clock = Date.now, autoDrive = true,
  confirmSubmission
} = {}) {
  let runs = [], startLocked = false, disposed = false, storageFailed = false, restoring = true;
  let reconcileQueue = Promise.resolve(), persistQueue = Promise.resolve();
  const pendingClicks = new Map(), knownClicks = new Set(), recoveredClicks = new Set();
  const activeDrives = new Map();
  const activeConfirmations = new Map();
  // The worker restarts often, so states seen while restoring are recorded, not re-announced.
  const announced = new Set(), notify = createNotifier(chrome);
  function announce() {
    for (const run of runs) {
      const notice = run.runId && runNotice(run);
      const key = `${run.runId}:${run.state}`;
      if (!notice || announced.has(key)) continue;
      announced.add(key);
      if (!restoring) notify({ tabId: run.tabId, ...notice });
    }
  }
  let clickWrites = Promise.resolve();
  const clicksReady = (async () => {
    try {
      const saved = (await chrome.storage.local.get(CLICKS_KEY))[CLICKS_KEY] ?? [];
      if (!Array.isArray(saved)) throw codeError('INVALID_STORED_BINDING');
      for (const value of saved) {
        const record = clickRecord(value), key = clickKey(record);
        recoveredClicks.add(key); knownClicks.add(key);
        if (!pendingClicks.has(key)) pendingClicks.set(key, record);
      }
    } catch { storageFailed = true; }
  })();
  function persistClicks() {
    const operation = clickWrites.then(async () => {
      await clicksReady;
      if (storageFailed) throw codeError('STORAGE_UNAVAILABLE');
      await chrome.storage.local.set({ [CLICKS_KEY]: [...pendingClicks.values()] });
    });
    clickWrites = operation.catch(() => { storageFailed = true; });
    return operation;
  }
  function mergeClick(run) {
    const record = pendingClicks.get(clickKey(run));
    if (record && clickMatchesRun(run, record)) {
      run.clickObserved = true;
      if (!SUBMITTING.has(run.state) && run.state !== 'receipt_confirmed') run.state = 'user_submitting';
      delete run.stopPending;
    }
    if (run.clickObserved) knownClicks.add(clickKey(run));
  }
  async function clearMergedClicks() {
    if (!pendingClicks.size) return;
    for (const run of runs) mergeClick(run);
    // Independent pending storage outlives any stale applicationRuns read/write.
    // Clear it only after the merged run snapshot has committed successfully.
    const committed = await persist();
    for (const run of committed) if (run.clickObserved) pendingClicks.delete(clickKey(run));
    await persistClicks();
  }
  const manager = createWindowManager(chrome);
  const client = createNativeClient(chrome, { ...nativeOptions, onConnect: () => {
    if (!restoring && !disposed) void reconcile();
  } });
  const isBusy = () => storageFailed || startLocked || pendingClicks.size > 0 || runs.some(run => !TERMINAL.has(run.state));
  function statusFor(tabId) {
    const run = runs.find(item => item.tabId === tabId);
    const status = run ? storedRun(run) : { state: 'idle', verifiedFieldCount: 0 };
    delete status.reviewBinding;
    return { ...status, busy: isBusy(), ...(storageFailed ? { exception: 'STORAGE_UNAVAILABLE' } : {}) };
  }
  function persist() {
    // Serialize writes and capture the newest safe state when each write begins.
    // An older asynchronous snapshot must never overwrite the click latch.
    const operation = persistQueue.then(async () => {
      for (const run of runs) mergeClick(run);
      const committed = runs.map(storedRun);
      await chrome.storage.local.set({ [RUNS_KEY]: committed });
      announce();
      return committed;
    });
    persistQueue = operation.catch(() => { storageFailed = true; });
    return operation.catch(() => { throw codeError('STORAGE_UNAVAILABLE'); });
  }
  function updateConnection() { client.setNeeded(!disposed && (startLocked || runs.some(run => run.runId && !TERMINAL.has(run.state)))); }
  function requireReconciliation(run) {
    if (!['submitted', 'receipt_confirmed'].includes(run.state)) run.state = 'reconciliation_required';
    run.exception = 'SUBMISSION_RECONCILIATION_REQUIRED';
    delete run.stopPending;
  }
  function acceptStatus(run, status) {
    mergeClick(run);
    if (status?.runId !== run.runId || status.track !== run.track || status.employerHost !== run.employerHost || !STATES.has(status.state)) throw codeError('INVALID_NATIVE_STATUS');
    if (run.clickObserved && !['submitted', 'receipt_confirmed'].includes(status.state)) {
      if (status.state !== 'user_submitting' || run.state !== 'user_submitting') requireReconciliation(run);
    } else if (run.state !== 'receipt_confirmed') run.state = status.state;
    if (typeof status.resume?.path === 'string' && /^[a-f0-9]{64}$/.test(status.resume.sha256)) {
      run.resume = { filename: status.resume.path.split(/[\\/]/).at(-1).slice(0, 128), sha256: status.resume.sha256 };
    }
    if (typeof status.startedAt === 'string' && Number.isSafeInteger(Date.parse(status.startedAt))) run.startedAt = status.startedAt;
    if (run.state !== 'reconciliation_required') delete run.exception;
  }
  async function bindingIssue(run) {
    let tab;
    try { tab = await chrome.tabs.get(run.tabId); } catch { return 'TAB_CLOSED'; }
    try {
      const window = await chrome.windows.get(run.windowId);
      const tagged = (await chrome.storage.local.get('applicationWindow')).applicationWindow;
      const expectedHost = run.applicationHost ?? run.employerHost;
      if (tab.windowId !== run.windowId || tagged?.id !== run.windowId || window.type !== 'normal' || safeUrl(tab).hostname.replace(/\.$/, '') !== expectedHost) return 'TAB_BINDING_LOST';
    } catch { return 'TAB_BINDING_LOST'; }
    return null;
  }
  async function refreshRun(run) {
    mergeClick(run);
    if (storageFailed || !run.runId || TERMINAL.has(run.state)) return;
    try {
      acceptStatus(run, await client.sendNative('GET_RUN_STATUS', bound(run)));
      const issue = await bindingIssue(run);
      mergeClick(run);
      if (issue || run.stopPending) {
        if (run.clickObserved) {
          requireReconciliation(run);
        } else if (SUBMITTING.has(run.state)) {
          run.state = 'reconciliation_required'; run.exception = 'SUBMISSION_RECONCILIATION_REQUIRED'; delete run.stopPending;
        } else if (!TERMINAL.has(run.state)) {
          run.stopPending = true;
          acceptStatus(run, await client.sendNative('STOP_RUN', stopPayload(run, issue || run.exception || 'TAB_CLOSED')));
          run.exception = issue || 'TAB_CLOSED'; delete run.stopPending;
        }
      }
    } catch {
      mergeClick(run);
      if (run.clickObserved) requireReconciliation(run);
      else run.exception = 'NATIVE_STATUS_UNAVAILABLE';
    }
  }
  function reconcile() {
    const operation = reconcileQueue.then(async () => {
      if (disposed) return;
      for (const run of runs) await refreshRun(run);
      await persist(); updateConnection();
    });
    reconcileQueue = operation.catch(() => { storageFailed = true; });
    return reconcileQueue;
  }
  const ready = (async () => {
    try {
      await clicksReady;
      const saved = (await chrome.storage.local.get(RUNS_KEY))[RUNS_KEY] ?? [];
      if (!Array.isArray(saved)) throw codeError('INVALID_STORED_BINDING');
      if (disposed) return;
      runs = saved.map(storedRun);
      // A durable latch remains a recovered observation even after its pending
      // record was cleared. Seed this before merging notifications from this boot.
      for (const run of runs) if (run.clickObserved) {
        recoveredClicks.add(clickKey(run)); knownClicks.add(clickKey(run));
      }
      for (const run of runs) mergeClick(run);
      for (const run of runs) if (run.clickObserved && !['submitted', 'receipt_confirmed'].includes(run.state)) requireReconciliation(run);
      for (const run of runs) if (!run.runId && run.state === 'queued') { run.state = 'reconciliation_required'; run.exception = 'START_OUTCOME_UNKNOWN'; }
      await reconcile();
      await clearMergedClicks();
    } catch { storageFailed = true; }
    finally {
      restoring = false; updateConnection();
      if (autoDrive) for (const run of runs) if (run.runId && run.job && ['preflighted', 'account_ready', 'resume_ready', 'filling', 'verifying'].includes(run.state)) scheduleDrive(run);
    }
  })();

  async function persistReview(report) {
    const saved = (await chrome.storage.local.get(REVIEW_REPORTS_KEY))[REVIEW_REPORTS_KEY] ?? [];
    if (!Array.isArray(saved) || saved.length > 100 || saved.some(item => !item || typeof item !== 'object'
        || item.storageKey !== REVIEW_REPORTS_KEY || !/^[A-Za-z0-9._:-]{1,256}$/.test(item.runId ?? ''))) {
      throw codeError('STORAGE_UNAVAILABLE');
    }
    const next = saved.filter(item => item.runId !== report.runId);
    next.push(report);
    await chrome.storage.local.set({ [REVIEW_REPORTS_KEY]: next.slice(-50) });
  }

  async function bindHost(run, host, page) {
    const current = await chrome.tabs.get(run.tabId);
    const currentUrl = safeUrl(current);
    const pageUrl = safeUrl({ id: run.tabId, url: page?.url });
    if (currentUrl.href !== pageUrl.href || current.windowId !== run.windowId || currentUrl.hostname.toLowerCase() !== host) {
      throw codeError('TAB_BINDING_LOST');
    }
    const adapter = detectAdapter(pageUrl.href, page?.signals ?? {});
    if (host !== run.employerHost && !APPLICATION_ADAPTERS.has(adapter)) throw codeError('TAB_BINDING_LOST');
    run.applicationHost = host;
    await persist();
    if (!run.applicationTarget && APPLICATION_ADAPTERS.has(adapter)) {
      const target = inferApplicationTarget(run.job, page);
      if (!target) throw codeError('APPLICATION_TARGET_UNRESOLVED');
      await sendNative('BIND_APPLICATION_TARGET', { ...bound(run), application: target });
      run.applicationTarget = target;
      await persist();
    }
  }

  async function registerSubmissionBinding(run, binding) {
    if (!binding || binding.runId !== run.runId || binding.track !== run.track
        || binding.employerHost !== run.employerHost
        || !/^[A-Za-z0-9_-]{32,128}$/.test(binding.documentEpoch ?? '')
        || !/^[A-Fa-f0-9]{64}$/.test(binding.token ?? '')
        || typeof binding.label !== 'string' || !binding.label.trim()
        || binding.label !== binding.label.trim() || binding.label.length > 160
        || /[\u0000-\u001f\u007f]/.test(binding.label)) {
      throw codeError('SUBMISSION_OBSERVER_UNAVAILABLE');
    }
    run.reviewBinding = {
      documentEpoch: binding.documentEpoch,
      token: binding.token,
      finalLabel: binding.label
    };
    await persist();
  }

  async function drive(run) {
    let driver;
    try {
      const status = await client.sendNative('GET_RUN_STATUS', bound(run));
      acceptStatus(run, status);
      const identity = status?.identity;
      if (identity?.track !== run.track || typeof identity.email !== 'string' || !identity.email.includes('@')) throw codeError('IDENTITY_UNAVAILABLE');
      run.identityEmailSha256 = await hash(identity.email);
      run.startedAt = status.startedAt;
      await persist();
      if (run.applicationTarget) await sendNative('BIND_APPLICATION_TARGET', { ...bound(run), application: run.applicationTarget });
      driver = driverFactory(chrome, {
        tabId: run.tabId,
        identity,
        job: run.job,
        native: sendNative,
        onApplicationHost: (host, page) => bindHost(run, host, page),
        registerSubmissionBinding: binding => registerSubmissionBinding(run, binding)
      });
      const result = await orchestrate({
        runId: run.runId,
        track: run.track,
        identityEmailSha256: run.identityEmailSha256,
        employerHost: run.employerHost,
        applicationHost: run.applicationHost ?? run.employerHost,
        url: run.job.url,
        startedAt: run.startedAt
      }, driver);
      if (result?.state !== 'ready_for_user_submit') {
        const exception = EXCEPTION_CODE.test(result?.exception ?? '') ? result.exception : 'ORCHESTRATION_FAILED';
        if (!TERMINAL.has(run.state)) {
          try { acceptStatus(run, await client.sendNative('STOP_RUN', stopPayload(run, exception, result?.detail))); } catch { /* Preserve the local exception. */ }
        }
        run.state = 'exception'; run.exception = exception;
        if (typeof result?.detail === 'string' && result.detail) run.exceptionDetail = result.detail.slice(0, 900);
        await persist(); updateConnection();
        await saveFailurePage(run);
        return;
      }
      const evidence = driver.evidence();
      const verifiedFields = evidence?.verifiedFields ?? {};
      const document = evidence?.document;
      const report = buildReport({
        run: { runId: run.runId, track: run.track },
        job: run.job,
        plan: evidence?.plan,
        result,
        verifiedFields,
        clickCount: 0,
        createdAt: clock()
      });
      if (!document || !/^[A-Za-z0-9_-]{32,128}$/.test(document.documentEpoch ?? '')
          || !/^[A-Fa-f0-9]{64}$/.test(document.submissionToken ?? '')
          || typeof document.finalLabel !== 'string' || !document.finalLabel.trim()
          || document.finalLabel !== document.finalLabel.trim()
          || document.finalLabel.length > 160 || /[\u0000-\u001f\u007f]/.test(document.finalLabel)) {
        throw codeError('SUBMISSION_OBSERVER_UNAVAILABLE');
      }
      if (run.reviewBinding?.documentEpoch !== document.documentEpoch
          || run.reviewBinding?.token !== document.submissionToken
          || run.reviewBinding?.finalLabel !== document.finalLabel) {
        throw codeError('SUBMISSION_OBSERVER_UNAVAILABLE');
      }
      await persistReview(report);
      run.state = 'ready_for_user_submit';
      run.verifiedFieldCount = Object.values(verifiedFields).filter(value => value === true).length;
      await persist(); updateConnection();
      if (typeof chrome.tabs?.create === 'function') {
        try {
          await chrome.tabs.create({
            windowId: run.windowId,
            url: chrome.runtime.getURL(`review.html?runId=${encodeURIComponent(run.runId)}`),
            active: false
          });
        } catch { /* The application remains reviewable in its bound tab. */ }
      }
    } catch (error) {
      const code = EXCEPTION_CODE.test(error?.code ?? '') ? error.code : 'ORCHESTRATION_FAILED';
      // Keep the underlying message so a stop can be diagnosed without reproducing it.
      const detail = typeof error?.detail === 'string' ? error.detail : (error?.code ? '' : String(error?.message ?? ''));
      if (run.runId && !run.clickObserved && !TERMINAL.has(run.state)) {
        try { acceptStatus(run, await client.sendNative('STOP_RUN', stopPayload(run, code, detail))); }
        catch { /* The local exception remains fail closed. */ }
      }
      run.state = 'exception';
      run.exception = code;
      if (detail) run.exceptionDetail = detail.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 900);
      try { await persist(); } catch { /* Storage failure is already fail closed. */ }
      updateConnection();
      await saveFailurePage(run);
    }
  }

  // Every stop leaves the page it stopped on, so it can be turned into a test case.
  async function saveFailurePage(run) {
    if (!run?.runId || run.clickObserved) return;
    await captureFailure(chrome, {
      tabId: run.tabId, runId: run.runId, code: run.exception, detail: run.exceptionDetail,
      sendNative: (type, payload) => client.sendNative(type, payload)
    });
  }

  function scheduleDrive(run) {
    if (!run?.runId || activeDrives.has(run.runId) || TERMINAL.has(run.state)
        || ['ready_for_user_submit', 'user_submitting', 'submitted', 'receipt_confirmed', 'reconciliation_required'].includes(run.state)) return;
    const operation = drive(run).finally(() => activeDrives.delete(run.runId));
    activeDrives.set(run.runId, operation);
    return operation;
  }

  async function defaultConfirmation(run) {
    const invoke = createContentInvoker(chrome, run.tabId);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 500));
      try {
        const evidence = await invoke('inspectSubmissionConfirmation');
        if (evidence?.confirmed === true && (evidence.confirmationNumber || evidence.confirmationUrl)) {
          return {
            ...(evidence.confirmationNumber ? { confirmationNumber: evidence.confirmationNumber } : {}),
            ...(evidence.confirmationUrl ? { confirmationUrl: evidence.confirmationUrl } : {})
          };
        }
      } catch { /* A completed page can disappear before the receipt email arrives. */ }
    }
    const after = Date.parse(run.startedAt ?? '');
    if (!Number.isSafeInteger(after) || after <= 0) return null;
    try {
      const result = await sendNative('GET_RECEIPT', { ...bound(run), after });
      return result?.artifact?.type === 'receipt' && typeof result.artifact.messageId === 'string'
        ? { emailReceiptIdentifier: result.artifact.messageId }
        : null;
    } catch { return null; }
  }

  function scheduleConfirmation(run) {
    if (!run?.runId || activeConfirmations.has(run.runId)) return activeConfirmations.get(run?.runId);
    const operation = (async () => {
      const evidence = await (confirmSubmission ?? defaultConfirmation)(storedRun(run));
      if (!evidence) return;
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
          || Object.keys(evidence).some(key => !['confirmationNumber', 'confirmationUrl', 'emailReceiptIdentifier'].includes(key))
          || !Object.keys(evidence).length) throw codeError('INVALID_SUBMISSION_CONFIRMATION');
      await sendNative('OBSERVE_SUBMISSION', { ...bound(run), outcome: 'confirmed', ...evidence });
    })().catch(() => {}).finally(() => activeConfirmations.delete(run.runId));
    activeConfirmations.set(run.runId, operation);
    return operation;
  }

  // Every tap leaves a trace, so a run that never got recorded can still be diagnosed.
  async function noteStart(note) {
    try { await chrome.storage.local.set({ lastStartAttempt: { at: new Date().toISOString(), ...note } }); } catch { /* diagnostics only */ }
  }
  async function start(track, selection) {
    if (isBusy()) { await noteStart({ track, selection, error: 'RUN_BUSY' }); return { error: 'RUN_BUSY', status: { state: 'queued', busy: true } }; }
    startLocked = true; let run, sent = false;
    await noteStart({ track, selection, phase: 'started' });
    try {
      await ready;
      if (storageFailed || pendingClicks.size || runs.some(item => !TERMINAL.has(item.state))) throw codeError('RUN_BUSY');
      const tab = await chrome.tabs.get(selection.tabId);
      if (tab.windowId !== selection.windowId) throw codeError('JOB_BINDING_MISMATCH');
      const url = safeUrl(tab);
      const existing = runs.find(item => item.tabId === tab.id);
      if (existing) {
        // Tapping again on a stopped run continues it: a fresh run starts from whatever page
        // the tab shows now (e.g. after the user clicked Apply or answered a question).
        // A run whose submit click was seen is never restarted.
        const retryable = existing.state === 'exception' && !existing.clickObserved;
        if (!retryable) throw codeError('TAB_ALREADY_BOUND');
        runs = runs.filter(item => item !== existing);
        await persist();
      }
      let job = await describe(tab);
      // Mid-application pages don't show the posting. Keep the stopped run's job identity
      // (title, requisition, posting URL); the helper re-reads the posting text from its URL.
      if (existing?.job) {
        let sameHost = false;
        try { sameHost = safeUrl({ id: tab.id, url: existing.job.url }).hostname === url.hostname; } catch { sameHost = false; }
        if (sameHost) {
          const onPosting = publicUrl(tab.url) === existing.job.url;
          job = { ...existing.job, description: onPosting ? job.description : '' };
        }
      }
      // Only the selected tab's origin can authorize the native START_RUN binding.
      if (safeUrl({ id: tab.id, url: job.url }).hostname !== url.hostname) throw codeError('JOB_BINDING_MISMATCH');
      run = { tabId: tab.id, track, employerHost: url.hostname.replace(/\.$/, ''), state: 'queued', jobHash: await hash(`${job.url}\n${job.requisition}`), job: publicJob(job), applicationHost: url.hostname.replace(/\.$/, ''), verifiedFieldCount: 0 };
      runs.push(run); await persist();
      run.windowId = (await manager.moveToApplicationWindow(tab.id)).id; await persist();
      // A page may navigate during extraction or movement. Keep the click's selection fixed.
      const currentTab = await chrome.tabs.get(tab.id);
      if (currentTab.url !== tab.url || currentTab.windowId !== run.windowId) throw codeError('JOB_BINDING_MISMATCH');
      // Persist the pending launch before sending: restart must never replay it.
      if (pendingClicks.size || runs.some(item => item !== run && !TERMINAL.has(item.state))) throw codeError('RUN_BUSY');
      sent = true; updateConnection();
      const result = await client.sendNative('START_RUN', { track, employerHost: run.employerHost, job });
      if (typeof result?.runId !== 'string' || !result.runId || result.runId.length > 256) throw codeError('INVALID_NATIVE_STATUS');
      run.runId = result.runId; acceptStatus(run, result); await persist();
      // Opus tailoring takes minutes: start it now, while the posting page is still showing,
      // so the PDF is ready by the time the flow reaches the resume upload. Fire-and-forget;
      // PREPARE_PAGE awaits the same preparation later and surfaces any failure there.
      sendNative('WARM_RESUME', { runId: run.runId, track, employerHost: run.employerHost }).catch(() => {});
      await refreshRun(run); await persist();
      if (autoDrive) scheduleDrive(run);
      return { status: statusFor(run.tabId) };
    } catch (error) {
      await noteStart({ track, selection, phase: run ? 'after-run-recorded' : 'before-run-recorded', error: String(error?.code ?? error?.message ?? error).slice(0, 300), runId: run?.runId ?? null });
      if (run) {
        const hostMissing = error.code === 'NATIVE_HOST_NOT_FOUND' && error.uncertain === false;
        run.state = hostMissing
          ? 'exception'
          : sent && error.code !== 'NATIVE_REJECTED' && !(error.code === 'NATIVE_UNAVAILABLE' && !error.uncertain)
            ? 'reconciliation_required'
            : 'exception';
        run.exception = hostMissing
          ? 'RESTART_ARC_REQUIRED'
          : run.state === 'reconciliation_required' ? 'START_OUTCOME_UNKNOWN' : 'START_FAILED';
        try { await persist(); } catch { /* Fail closed through storageFailed. */ }
      }
      return { error: ['RUN_BUSY', 'INVALID_TAB', 'HTTPS_REQUIRED', 'TAB_ALREADY_BOUND', 'JOB_BINDING_MISMATCH'].includes(error.code) ? error.code : 'START_FAILED', status: run ? statusFor(run.tabId) : { state: 'idle', busy: storageFailed, exception: 'START_FAILED' } };
    } finally { startLocked = false; updateConnection(); }
  }
  async function handleMessage(message, sender) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return { error: 'INVALID_MESSAGE' };
    const keys = Object.keys(message).sort().join(',');
    if (message.type === 'SUBMISSION_CLICK_OBSERVED') {
      if (keys !== 'documentEpoch,employerHost,label,runId,token,track,type'
          || sender?.id !== chrome.runtime.id || sender?.frameId !== 0
          || !Number.isInteger(sender?.tab?.id) || !Number.isInteger(sender?.tab?.windowId)
          || typeof sender?.url !== 'string') return { error: 'UNAUTHORIZED_SENDER' };
      let senderUrl;
      try { senderUrl = safeUrl({ id: sender.tab.id, url: sender.url }); }
      catch { return { error: 'UNAUTHORIZED_SENDER' }; }
      try {
        await sendNative('OBSERVE_SUBMISSION', {
          runId: message.runId,
          track: message.track,
          employerHost: message.employerHost,
          outcome: 'clicked'
        }, {
          clickAuthorization: {
            tabId: sender.tab.id,
            windowId: sender.tab.windowId,
            applicationHost: senderUrl.hostname.toLowerCase(),
            token: message.token,
            documentEpoch: message.documentEpoch,
            label: message.label
          }
        });
      } catch (error) {
        if (error?.code === 'UNAUTHORIZED_SENDER') return { error: 'UNAUTHORIZED_SENDER' };
        throw error;
      }
      const run = runs.find(item => item.runId === message.runId && item.track === message.track
        && item.employerHost === message.employerHost);
      scheduleConfirmation(run);
      return { accepted: true };
    }
    if (message.type === 'RECORD_CAPTURE') {
      return keys === 'capture,type' ? recorder.capture(message.capture, sender) : { error: 'INVALID_MESSAGE' };
    }
    if (sender?.id !== chrome.runtime.id || sender?.url !== chrome.runtime.getURL('popup.html')) return { error: 'UNAUTHORIZED_SENDER' };
    if (message.type === 'RECORD_START' && keys === 'tabId,type') return recorder.start(message.tabId);
    if (message.type === 'RECORD_STOP' && keys === 'type') return recorder.stop();
    if (message.type === 'RECORD_STATUS' && keys === 'type') return recorder.status();
    if (message.type === 'START_APPLY'
        && keys === 'tabId,track,type,windowId'
        && ['edu', 'personal'].includes(message.track)
        && Number.isInteger(message.tabId)
        && Number.isInteger(message.windowId)) return start(message.track, { tabId: message.tabId, windowId: message.windowId });
    if (message.type !== 'GET_STATUS' || keys !== 'type') return { error: 'INVALID_MESSAGE' };
    await ready;
    await reconcile();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const status = statusFor(tab?.id);
    // A run paused on a step handed to the user (CAPTCHA, Apply click) says so in the popup.
    try {
      const wait = (await chrome.storage.local.get('humanWait')).humanWait;
      if (wait?.runId && wait.runId === status.runId && !TERMINAL.has(status.state)
          && /^[A-Z][A-Z0-9_]{0,63}$/.test(wait.reason ?? '')) status.waitingFor = wait.reason;
    } catch { /* display only */ }
    return { status };
  }
  async function sendNative(type, payload, { clickAuthorization } = {}) {
    const clicked = type === 'OBSERVE_SUBMISSION' && payload?.outcome === 'clicked';
    let record;
    if (clicked) {
      // Record before awaiting restoration OR searching runs. A cold worker may
      // receive the click and tab-close events before applicationRuns is loaded.
      record = clickRecord(payload, clickAuthorization);
      const key = clickKey(record);
      if (knownClicks.has(key)) throw codeError('SUBMISSION_RECONCILIATION_REQUIRED');
      knownClicks.add(key); pendingClicks.set(key, record);
      await persistClicks();
    }
    await ready;
    if (disposed || storageFailed) throw codeError('BRIDGE_UNAVAILABLE');
    const run = runs.find(item => item.runId === payload?.runId && item.track === payload?.track && item.employerHost === payload?.employerHost);
    if (!run || !['GET_RUN_STATUS', 'GET_PASSWORD', 'GET_VERIFICATION', 'GET_RECEIPT', 'BIND_APPLICATION_TARGET', 'PREPARE_PAGE', 'SAVE_PAGE_RESULT', 'READY_FOR_REVIEW', 'OBSERVE_SUBMISSION', 'STOP_RUN', 'RESOLVE_QUESTIONS', 'WARM_RESUME'].includes(type)) throw codeError('INVALID_NATIVE_REQUEST');
    if (clicked && !clickMatchesRun(run, record)) {
      const key = clickKey(record);
      pendingClicks.delete(key);
      if (!recoveredClicks.has(key)) knownClicks.delete(key);
      await persistClicks();
      throw codeError('UNAUTHORIZED_SENDER');
    }
    mergeClick(run);
    if (run.clickObserved && !['GET_RUN_STATUS', 'GET_RECEIPT', 'OBSERVE_SUBMISSION'].includes(type)) throw codeError('SUBMISSION_RECONCILIATION_REQUIRED');
    if (clicked && recoveredClicks.has(clickKey(record))) throw codeError('SUBMISSION_RECONCILIATION_REQUIRED');
    if (clicked) {
      run.clickObserved = true;
      if (!['reconciliation_required', 'submitted', 'receipt_confirmed'].includes(run.state)) run.state = 'user_submitting';
      delete run.stopPending;
    }
    try {
      if (clicked) { await persist(); await clearMergedClicks(); }
      const result = await client.sendNative(type, payload);
      // A credential reply is returned to its caller only and never inspected for status.
      if (type !== 'GET_PASSWORD') { acceptStatus(run, result); await persist(); updateConnection(); }
      return result;
    } catch (error) {
      if (run.clickObserved) { requireReconciliation(run); await persist(); }
      throw error;
    }
  }
  const listener = (message, sender, respond) => {
    handleMessage(message, sender).then(respond, () => respond({ error: 'BRIDGE_UNAVAILABLE', status: { state: 'exception', busy: true, exception: 'NATIVE_STATUS_UNAVAILABLE' } }));
    return true;
  };
  const removed = tabId => {
    const run = runs.find(item => item.tabId === tabId);
    if (run) mergeClick(run);
    if (run && !TERMINAL.has(run.state)) {
      if (run.clickObserved) requireReconciliation(run);
      else run.stopPending = true;
      return reconcile();
    }
  };
  const clicked = id => { focusNotifiedTab(chrome, id); };
  const recorder = createRecorder(chrome, { sendNative: (type, payload) => client.sendNative(type, payload) });
  const updated = (tabId, change) => { recorder.tabUpdated(tabId, change); };
  recorder.resume();
  chrome.tabs.onUpdated?.addListener(updated);
  chrome.runtime.onMessage.addListener(listener);
  chrome.tabs.onRemoved.addListener(removed);
  chrome.notifications?.onClicked?.addListener(clicked);
  return { ready, handleMessage, reconcile, sendNative, async drain() {
    while (activeDrives.size || activeConfirmations.size) {
      await Promise.allSettled([...activeDrives.values(), ...activeConfirmations.values()]);
    }
  }, dispose() {
    disposed = true; chrome.runtime.onMessage.removeListener(listener); chrome.tabs.onRemoved.removeListener(removed); chrome.notifications?.onClicked?.removeListener(clicked); chrome.tabs.onUpdated?.removeListener(updated); client.dispose();
  } };
}

if (globalThis.chrome?.runtime?.id) createBackground(globalThis.chrome);
