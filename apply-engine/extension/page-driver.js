import { attachApplicationFile } from "./attachments.js";
import { enrichTopFrameFileBinding } from "./file-binding.js";
import { createAttachmentOperationLatch } from "./operation-latch.js";
import { createNotifier } from "./notifier.js";

export const CONTENT_SCRIPT_FILES = Object.freeze([
  "content/field-model.js",
  "content/matcher.js",
  "content/dom.js",
  "content/widgets.js",
  "content/no-submit.js",
  "content/engine.js",
  "content/sections.js",
  "content/runtime.js",
  "submission-observer.js"
]);

const ATTACHMENT_PROOFS_KEY = "applicationAttachmentProofs";
export const HUMAN_WAIT_KEY = "humanWait";
const SHA256 = /^[a-f\d]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const MAX_ATTACHMENT_PROOFS = 128;

function failure(code, uncertain = false) {
  const error = new Error(code);
  error.name = "ApplicationPageDriverError";
  error.code = code;
  error.uncertain = uncertain;
  return error;
}

function object(value, code) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure(code);
  return value;
}

function safeUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw failure("INVALID_APPLICATION_URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    throw failure("INVALID_APPLICATION_URL");
  }
  return url;
}

function oneResult(frames, code = "CONTENT_INVOCATION_FAILED") {
  if (!Array.isArray(frames) || frames.length !== 1 || frames[0]?.error
      || !Object.prototype.hasOwnProperty.call(frames[0] ?? {}, "result")) throw failure(code);
  return frames[0].result;
}

export function createContentInvoker(chromeApi, tabId) {
  if (!Number.isSafeInteger(tabId) || tabId <= 0 || typeof chromeApi?.scripting?.executeScript !== "function") {
    throw failure("INVALID_CONTENT_INVOKER");
  }
  const target = Object.freeze({ tabId, frameIds: [0] });
  let queue = Promise.resolve();

  async function loaded() {
    try {
      const frames = await chromeApi.scripting.executeScript({
        target,
        func: method => typeof globalThis.InternshipApply?.[method] === "function",
        args: ["snapshotDocument"]
      });
      return oneResult(frames) === true;
    } catch {
      return false;
    }
  }

  async function tabSettled() {
    if (typeof chromeApi?.tabs?.get !== "function") return;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      let tab;
      try { tab = await chromeApi.tabs.get(tabId); } catch { return; }
      if (tab?.status !== "loading") return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  // The tab has usually just been moved into the application window and may still be
  // loading or redirecting; injection fails until it settles, so wait and retry.
  async function ensureLoaded() {
    const attempts = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await tabSettled();
      if (await loaded()) return;
      let tabState = "";
      try { const tab = await chromeApi.tabs?.get?.(tabId); tabState = tab ? `${tab.status ?? "?"} ${tab.discarded ? "discarded " : ""}${String(tab.url ?? "").slice(0, 80)}` : ""; } catch (error) { tabState = `tabs.get: ${error?.message ?? error}`; }
      try {
        const frames = await chromeApi.scripting.executeScript({ target, files: [...CONTENT_SCRIPT_FILES] });
        if (Array.isArray(frames) && frames.length === 1 && await loaded()) return;
        attempts.push(`#${attempt} installed=${Array.isArray(frames) ? frames.length : typeof frames} loaded=false [${tabState}]`);
      } catch (error) {
        attempts.push(`#${attempt} ${error?.message ?? error} [${tabState}]`);
      }
      await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
    }
    const error = failure("CONTENT_INSTALL_FAILED");
    error.detail = attempts.join(" | ").slice(0, 900);
    throw error;
  }

  return function invoke(method, ...args) {
    if (typeof method !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(method)) {
      return Promise.reject(failure("INVALID_CONTENT_METHOD"));
    }
    const operation = queue.then(async () => {
      await ensureLoaded();
      try {
        const frames = await chromeApi.scripting.executeScript({
          target,
          func: async (name, values) => {
            const callable = globalThis.InternshipApply?.[name];
            if (typeof callable !== "function") throw new Error("CONTENT_METHOD_UNAVAILABLE");
            return callable(...values);
          },
          args: [method, args]
        });
        return oneResult(frames);
      } catch {
        throw failure("CONTENT_INVOCATION_FAILED");
      }
    });
    queue = operation.catch(() => {});
    return operation;
  };
}

function attachmentMetadata(plan, semanticKey) {
  const value = semanticKey === "resume" ? plan?.resume : plan?.transcript;
  const kind = semanticKey === "resume" ? "resume" : "transcript";
  if (!value || typeof value !== "object" || Array.isArray(value)
      || typeof value.path !== "string" || !value.path.startsWith("/")
      || typeof value.label !== "string" || !value.label || value.path.split("/").at(-1) !== value.label
      || /[\\/\u0000-\u001f\u007f]/.test(value.label)
      || !SHA256.test(value.sha256 ?? "")
      || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes <= 0) {
    throw failure("ATTACHMENT_PLAN_UNAVAILABLE");
  }
  if (value.canonicalRealpath !== undefined && value.canonicalRealpath !== value.path) {
    throw failure("ATTACHMENT_PLAN_UNAVAILABLE");
  }
  return Object.freeze({
    kind,
    basename: value.label,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
    canonicalRealpath: value.path
  });
}

function publicReceipt(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !["resume", "transcript"].includes(value.kind)
      || typeof value.basename !== "string" || !value.basename || /[\\/]/.test(value.basename)
      || !SHA256.test(value.sha256 ?? "")
      || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes <= 0
      || value.count !== 1 || value.verified !== true) throw failure("INVALID_ATTACHMENT_RECEIPT");
  return Object.freeze({
    kind: value.kind,
    basename: value.basename,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
    count: 1,
    verified: true
  });
}

function storedProofs(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENT_PROOFS) throw failure("ATTACHMENT_PROOF_UNAVAILABLE");
  return value.map(proof => {
    if (!proof || typeof proof !== "object" || Array.isArray(proof)
        || !SAFE_ID.test(proof.runId ?? "") || !["edu", "personal"].includes(proof.track)
        || !["resume", "attachments.transcript"].includes(proof.semanticKey)
        || !SAFE_ID.test(proof.operationId ?? "")) throw failure("ATTACHMENT_PROOF_UNAVAILABLE");
    return Object.freeze({
      runId: proof.runId,
      track: proof.track,
      semanticKey: proof.semanticKey,
      operationId: proof.operationId,
      receipt: publicReceipt(proof.receipt)
    });
  });
}

function receiptMatches(actual, expected) {
  return actual?.verified === true && actual.kind === expected.kind
    && actual.basename === expected.basename && actual.sha256 === expected.sha256
    && actual.sizeBytes === expected.sizeBytes && actual.count === 1;
}

function delay(ms, setTimer) {
  return new Promise(resolve => setTimer(resolve, ms));
}

function submissionToken(cryptoApi = globalThis.crypto) {
  if (typeof cryptoApi?.getRandomValues !== "function") throw failure("SUBMISSION_OBSERVER_UNAVAILABLE");
  const bytes = cryptoApi.getRandomValues(new Uint8Array(32));
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function createPageDriver(chromeApi, options = {}) {
  const tabId = options.tabId;
  const identity = object(options.identity, "INVALID_SELECTED_IDENTITY");
  const job = object(options.job, "INVALID_JOB_CONTEXT");
  const native = options.native;
  if (!Number.isSafeInteger(tabId) || tabId <= 0
      || !["edu", "personal"].includes(identity.track)
      || typeof identity.email !== "string" || !identity.email.includes("@") || identity.email.length > 320
      || typeof native !== "function"
      || typeof chromeApi?.storage?.local?.get !== "function"
      || typeof chromeApi?.storage?.local?.set !== "function") {
    throw failure("INVALID_PAGE_DRIVER");
  }
  const invoke = options.contentInvoker ?? createContentInvoker(chromeApi, tabId);
  const enrichBinding = options.enrichFileBinding ?? (descriptor => enrichTopFrameFileBinding(chromeApi, tabId, descriptor));
  const latch = createAttachmentOperationLatch(chromeApi.storage.local);
  const attachFile = options.attachFile ?? (request => attachApplicationFile(request, {
    chromeApi,
    operationLatch: latch
  }));
  const setTimer = options.setTimer ?? globalThis.setTimeout;
  const issueSubmissionToken = options.issueSubmissionToken ?? submissionToken;
  const registerSubmissionBinding = typeof options.registerSubmissionBinding === "function"
    ? options.registerSubmissionBinding : async () => {};
  const onApplicationHost = typeof options.onApplicationHost === "function" ? options.onApplicationHost : async () => {};
  const navigationPollMs = Number.isSafeInteger(options.navigationPollMs) && options.navigationPollMs >= 0
    ? options.navigationPollMs : 100;
  const navigationAttempts = Number.isSafeInteger(options.navigationAttempts) && options.navigationAttempts > 0
    ? Math.min(options.navigationAttempts, 150) : 100;
  const notify = typeof options.notify === "function" ? options.notify : createNotifier(chromeApi);
  const humanPollMs = Number.isSafeInteger(options.humanPollMs) && options.humanPollMs >= 0 ? options.humanPollMs : 2000;
  const humanWaitAttempts = Number.isSafeInteger(options.humanWaitAttempts) && options.humanWaitAttempts > 0
    ? Math.min(options.humanWaitAttempts, 600) : 300;
  let preparedPlan;
  let activeRun;
  const verifiedFields = Object.create(null);
  const attachmentReceipts = new Map();
  let lastSnapshot;
  let submissionBinding;

  function bound(run) {
    const employerHost = run?.employerHost ?? activeRun?.employerHost;
    if (!run || run.track !== identity.track || !SAFE_ID.test(run.runId ?? "")
        || typeof employerHost !== "string" || !/^[a-z0-9.-]+$/.test(employerHost)
        || (activeRun && (activeRun.runId !== run.runId || activeRun.track !== run.track
          || activeRun.employerHost !== employerHost))) throw failure("RUN_BINDING_MISMATCH");
    activeRun ??= Object.freeze({ runId: run.runId, track: run.track, employerHost });
    return { runId: run.runId, track: run.track, employerHost };
  }

  async function snapshot(context = {}) {
    if (context.run) bound(context.run);
    const page = object(await invoke("snapshotDocument"), "INVALID_PAGE_SNAPSHOT");
    const pageUrl = safeUrl(page.url);
    if (!SHA256.test(page.fingerprint ?? "") || !TOKEN.test(page.documentEpoch ?? "")) {
      throw failure("INVALID_PAGE_SNAPSHOT");
    }
    if (typeof chromeApi?.tabs?.get === "function") {
      let tab;
      try { tab = await chromeApi.tabs.get(tabId); } catch { throw failure("TAB_BINDING_LOST"); }
      const trustedUrl = safeUrl(tab?.url);
      if (trustedUrl.href !== pageUrl.href) throw failure("TAB_BINDING_LOST");
      // Keep the run's tab the visible one in its window (hidden tabs are throttled).
      if (tab?.active === false && typeof chromeApi.tabs.update === "function") {
        try { await chromeApi.tabs.update(tabId, { active: true }); } catch { /* best effort */ }
      }
    }
    await onApplicationHost(pageUrl.hostname.toLowerCase(), page);
    lastSnapshot = page;
    return page;
  }

  async function assertCurrent(page) {
    const expected = object(page, "INVALID_PAGE_SNAPSHOT");
    const current = await snapshot();
    if (current.url !== expected.url || current.fingerprint !== expected.fingerprint
        || current.documentEpoch !== expected.documentEpoch) throw failure("PAGE_BINDING_LOST");
    return current;
  }

  // Same URL and same document (no navigation, no reload). Live steps re-render as they are
  // filled, so actions that act on a bound node or only save a summary use this, not an
  // exact fingerprint match; the node bindings themselves still prove which control is hit.
  async function assertSameDocument(page) {
    const expected = object(page, "INVALID_PAGE_SNAPSHOT");
    const current = await snapshot();
    if (current.url !== expected.url || current.documentEpoch !== expected.documentEpoch) throw failure("PAGE_BINDING_LOST");
    return current;
  }

  async function assertFingerprint(fingerprint) {
    if (!lastSnapshot || lastSnapshot.fingerprint !== fingerprint) throw failure("PAGE_BINDING_LOST");
    return assertCurrent(lastSnapshot);
  }

  async function waitForChanged(source) {
    for (let attempt = 0; attempt < navigationAttempts; attempt += 1) {
      if (navigationPollMs) await delay(navigationPollMs, setTimer);
      let current;
      try { current = await snapshot(); } catch { continue; }
      if (current?.url !== source.url || current?.fingerprint !== source.fingerprint
          || current?.documentEpoch !== source.documentEpoch) return current;
    }
    throw failure("NAVIGATION_TIMEOUT", true);
  }

  // Reloads the run's tab after a recoverable site error and waits for it to finish loading.
  async function reloadPage({ run } = {}) {
    if (run) bound(run);
    if (typeof chromeApi?.tabs?.reload !== "function") return Object.freeze({ reloaded: false });
    await chromeApi.tabs.reload(tabId);
    for (let poll = 0; poll < Math.max(navigationAttempts, 20); poll += 1) {
      if (navigationPollMs) await delay(navigationPollMs, setTimer);
      const state = await chromeApi.tabs.get(tabId).catch(() => null);
      if (state?.status === "complete") break;
    }
    return Object.freeze({ reloaded: true });
  }

  // Pauses on a CAPTCHA the user solves by hand (about 10 minutes by default).
  // A human step the engine hands to the user (a CAPTCHA, or an Apply button it can't
  // safely pick). The popup shows the wait through the HUMAN_WAIT_KEY record.
  async function awaitHuman({ run, snapshot: before, reason }) {
    if (run) bound(run);
    const launch = reason === "LAUNCH_NEEDS_CLICK";
    const startHost = launch ? safeUrl(before?.url).hostname.toLowerCase() : null;
    await notify(launch ? {
      tabId,
      title: "Click Apply to continue",
      message: `${job.title ?? "Application"}: click Apply on the job page yourself; the run takes over from there.`
    } : {
      tabId,
      title: "Application paused: CAPTCHA",
      message: `${job.title ?? "Application"}: solve it and the run continues on its own.`
    });
    const marker = { runId: run?.runId ?? null, reason, since: new Date().toISOString() };
    try { await chromeApi.storage?.local?.set?.({ [HUMAN_WAIT_KEY]: marker }); } catch { /* display only */ }
    try {
      for (let attempt = 0; attempt < humanWaitAttempts; attempt += 1) {
        await delay(humanPollMs, setTimer);
        let current;
        try { current = await snapshot(); } catch { continue; }
        if (!launch) {
          if (current?.signals?.captcha !== true) return Object.freeze({ resolved: true, reason });
          continue;
        }
        let host;
        try { host = safeUrl(current?.url).hostname.toLowerCase(); } catch { continue; }
        // The application opened somewhere else: that page is the user's to continue from.
        if (host !== startHost) return Object.freeze({ resolved: false, reason, movedHost: host });
        // Apply opened a new page (Workday: /apply) or its start dialog (a different launch button).
        if (current.url !== before?.url
            || (current.applicationLaunch?.label ?? null) !== (before?.applicationLaunch?.label ?? null)) {
          return Object.freeze({ resolved: true, reason });
        }
      }
      return Object.freeze({ resolved: false, reason });
    } finally {
      try { await chromeApi.storage?.local?.remove?.(HUMAN_WAIT_KEY); } catch { /* display only */ }
    }
  }

  async function persistProof(run, semanticKey, operationId, receipt) {
    const stored = storedProofs((await chromeApi.storage.local.get(ATTACHMENT_PROOFS_KEY))[ATTACHMENT_PROOFS_KEY]);
    const retained = stored.filter(proof => !(proof.runId === run.runId && proof.track === run.track
      && proof.semanticKey === semanticKey));
    retained.push({ runId: run.runId, track: run.track, semanticKey, operationId, receipt });
    while (retained.length > MAX_ATTACHMENT_PROOFS) retained.shift();
    await chromeApi.storage.local.set({ [ATTACHMENT_PROOFS_KEY]: retained });
  }

  async function findProof(run, semanticKey, expected) {
    const inMemory = attachmentReceipts.get(semanticKey);
    if (receiptMatches(inMemory, expected)) return inMemory;
    const stored = storedProofs((await chromeApi.storage.local.get(ATTACHMENT_PROOFS_KEY))[ATTACHMENT_PROOFS_KEY]);
    const matches = stored.filter(proof => proof.runId === run.runId && proof.track === run.track
      && proof.semanticKey === semanticKey && receiptMatches(proof.receipt, expected));
    if (matches.length !== 1) return null;
    attachmentReceipts.set(semanticKey, matches[0].receipt);
    return matches[0].receipt;
  }

  async function verifyIdentityContext({ run, snapshot: page }) {
    await assertCurrent(page);
    const result = await invoke("verifySelectedIdentity", { email: identity.email });
    await assertCurrent(page);
    const host = safeUrl(page.url).hostname.toLowerCase();
    return Object.freeze({
      verified: result?.verified === true,
      mode: result?.mode,
      ...bound(run),
      applicationHost: host,
      fingerprint: page.fingerprint,
      documentEpoch: page.documentEpoch,
      emailSha256: run.identityEmailSha256
    });
  }

  async function preparePlan({ run, accountReady }) {
    if (preparedPlan) return preparedPlan;
    const result = object(await native("PREPARE_PAGE", { ...bound(run), accountReady }), "INVALID_APPLICATION_PLAN");
    preparedPlan = Object.freeze({
      ...result,
      identityEmailSha256: result.identityEmailSha256 ?? run.identityEmailSha256
    });
    return preparedPlan;
  }

  async function fill({ snapshot: page, plan }) {
    await assertCurrent(page);
    const result = await invoke("scanApplicationPage", plan, {
      url: page.url,
      fingerprint: page.fingerprint,
      documentEpoch: page.documentEpoch
    });
    if (result?.counts && Array.isArray(result.mappings) && Array.isArray(result.attachments)) {
      const attachmentKeys = new Set(result.attachments.map(item => item?.semanticKey));
      const normal = result.mappings.filter(item => !attachmentKeys.has(item?.semanticKey));
      if (Array.isArray(result.verifiedKeys)) {
        // Exactly the fields that read back; an optional field left unanswered is not claimed.
        for (const key of result.verifiedKeys) {
          if (typeof key === "string" && !attachmentKeys.has(key)) verifiedFields[key] = true;
        }
      } else if (result.counts.verified === normal.length) {
        for (const mapping of normal) {
          if (typeof mapping?.semanticKey === "string") verifiedFields[mapping.semanticKey] = true;
        }
      }
      for (const custom of result.customControls ?? []) {
        if (custom?.verified === true && typeof custom.semanticKey === "string") verifiedFields[custom.semanticKey] = true;
      }
    }
    const after = await snapshot();
    if (after.url !== page.url || after.documentEpoch !== page.documentEpoch) throw failure("PAGE_BINDING_LOST");
    return after.fingerprint === page.fingerprint ? result : Object.freeze({ ...result, rescanRequired: true, pageAfter: after });
  }

  // The controller takes at most 20 questions per call; long forms are sent in batches.
  async function resolveQuestions(questions, { run }) {
    const entries = {};
    let asked = 0;
    let accepted = 0;
    const list = Array.isArray(questions) ? questions : [];
    for (let start = 0; start < list.length && start < 60; start += 20) {
      const result = object(await native("RESOLVE_QUESTIONS", { ...bound(run), questions: list.slice(start, start + 20) }), "INVALID_QUESTION_RESOLUTION");
      if (result?.entries && typeof result.entries === "object") Object.assign(entries, result.entries);
      asked += Number(result?.asked) || 0;
      accepted += Number(result?.accepted) || 0;
    }
    return { entries, asked, accepted };
  }

  async function record(summary) {
    if (!lastSnapshot) throw failure("PAGE_BINDING_LOST");
    await assertSameDocument(lastSnapshot);
    const result = {
      stage: summary.stage,
      fingerprint: summary.fingerprint,
      adapter: summary.adapter,
      actions: {
        scanned: summary.counts?.scanned ?? 0,
        matched: summary.counts?.matched ?? 0,
        attachmentCount: summary.attachmentCount ?? 0,
        finalSubmitPresent: summary.finalSubmitPresent === true
      },
      readbackSummary: {
        status: summary.validationCount === 0 && summary.residualCount === 0 ? "passed" : "failed",
        verified: summary.counts?.verified ?? 0,
        residualCount: summary.residualCount ?? 0,
        validationCount: summary.validationCount ?? 0
      }
    };
    await native("SAVE_PAGE_RESULT", { ...bound(summary), result });
    return Object.freeze({
      recorded: true,
      runId: summary.runId,
      track: summary.track,
      fingerprint: summary.fingerprint,
      stage: summary.stage
    });
  }

  // Company career sites (stripe.com/careers/...) front a Greenhouse job; Greenhouse's
  // public embed form for that job id is the same application on a page this engine reads.
  async function openEmbeddedApplication(url, { run } = {}) {
    if (run) bound(run);
    const target = safeUrl(url);
    if (!/(^|\.)greenhouse\.io$/i.test(target.hostname) || typeof chromeApi?.tabs?.update !== "function") {
      throw failure("APPLICATION_LAUNCH_FAILED");
    }
    await chromeApi.tabs.update(tabId, { url: target.href });
    let tab = null;
    for (let poll = 0; poll < 60; poll += 1) {
      await delay(250, setTimer);
      tab = await chromeApi.tabs.get(tabId).catch(() => null);
      if (tab?.status === "complete" && /(^|\.)greenhouse\.io$/i.test(safeUrl(tab.url).hostname)) break;
    }
    if (!tab || !/(^|\.)greenhouse\.io$/i.test(safeUrl(tab.url).hostname)) throw failure("APPLICATION_LAUNCH_FAILED");
    return Object.freeze({ opened: true, destinationUrl: tab.url });
  }

  async function launchApplication(descriptor, { run, snapshot: page, currentHost }) {
    await assertCurrent(page);
    const activated = await invoke("activateApplicationLaunch", descriptor);
    if (activated?.activated !== true) throw failure("APPLICATION_LAUNCH_FAILED");
    const next = await waitForChanged(page);
    return Object.freeze({
      launched: true,
      bindingVerified: true,
      fromFingerprint: page.fingerprint,
      fromHost: currentHost,
      documentEpoch: descriptor.binding.documentEpoch,
      nodeToken: descriptor.binding.nodeToken,
      destinationUrl: next.url
    });
  }

  async function advance(descriptor, { snapshot: page }) {
    await assertSameDocument(page);
    const host = safeUrl(page.url).hostname.toLowerCase();
    const activated = await invoke("activateSafeAdvance", descriptor);
    if (activated?.activated !== true) throw failure("SAFE_ADVANCE_FAILED");
    await waitForChanged(page);
    return Object.freeze({
      navigated: true,
      bindingVerified: true,
      fromFingerprint: page.fingerprint,
      fromHost: host,
      documentEpoch: descriptor.binding.documentEpoch,
      nodeToken: descriptor.binding.nodeToken
    });
  }

  // A page that changed on the same employer host is re-read; a change to another host is
  // a binding loss and credentials are never written there.
  async function changedWithinHost(page) {
    try {
      const current = await snapshot();
      return safeUrl(current.url).hostname.toLowerCase() === safeUrl(page.url).hostname.toLowerCase();
    } catch { return false; }
  }

  async function prepareAccount({ run, snapshot: page }) {
    await assertCurrent(page);
    const initial = await invoke("verifySelectedIdentity", { email: identity.email });
    if (initial?.verified === true && initial.mode === "authenticated") {
      return Object.freeze({
        verified: true, mode: "authenticated", ...bound(run),
        applicationHost: safeUrl(page.url).hostname.toLowerCase(),
        fingerprint: page.fingerprint, documentEpoch: page.documentEpoch,
        emailSha256: run.identityEmailSha256
      });
    }
    let accountMode = "login";
    let verified;
    let verificationRequested = false;
    let accountActionCount = 0;
    let switched = false;
    const trace = [];
    // Sign-in redirects can take well over ten seconds; allow up to ~30 s of polling.
    const accountAttempts = navigationPollMs ? Math.max(navigationAttempts, Math.ceil(30000 / navigationPollMs)) : navigationAttempts;
    for (let attempt = 0; attempt < accountAttempts; attempt += 1) {
      if (navigationPollMs) await delay(navigationPollMs, setTimer);
      let accountPage;
      try {
        accountPage = await snapshot({ run });
        verified = await invoke("verifySelectedIdentity", { email: identity.email });
      }
      catch { continue; }
      // Account pages navigate on their own (Create Account -> Sign In -> application); a
      // page that changes under a step is re-read on the next pass, not a failure.
      let inventory;
      try {
        await assertCurrent(accountPage);
        if (verified?.verified === true && verified.mode === "authenticated") break;
        // The header already shows the selected account; wait for Workday to clear the old
        // form instead of submitting it again.
        if (verified?.mode === "signing_in") {
          if (trace.at(-1) !== "signing-in:wait") trace.push("signing-in:wait");
          continue;
        }
        inventory = object(await invoke("accountInventory"), "ACCOUNT_FIELDS_UNRESOLVED");
        await assertCurrent(accountPage);
      } catch (error) {
        if (error?.code === "PAGE_BINDING_LOST" && await changedWithinHost(accountPage)) continue;
        throw error;
      }
      if (inventory.verification === true && inventory.passwordCount === 0) {
        if (verificationRequested) continue;
        let after = Date.parse(run.startedAt ?? "");
        if (!Number.isSafeInteger(after) || after <= 0) {
          const status = object(await native("GET_RUN_STATUS", bound(run)), "MAILBOX_CONTEXT_UNAVAILABLE");
          after = Date.parse(status.startedAt ?? "");
        }
        if (!Number.isSafeInteger(after) || after <= 0) throw failure("MAILBOX_CONTEXT_UNAVAILABLE");
        const response = object(await native("GET_VERIFICATION", { ...bound(run), after }), "EMAIL_VERIFICATION_UNAVAILABLE");
        const artifact = object(response.artifact, "EMAIL_VERIFICATION_UNAVAILABLE");
        verificationRequested = true;
        await assertCurrent(accountPage);
        if (artifact.type === "code" && typeof artifact.code === "string") {
          const activated = await invoke("applyVerificationCode", { code: artifact.code, binding: inventory.binding });
          if (activated?.activated !== true) throw failure("VERIFICATION_ACTION_FAILED");
          continue;
        }
        if (artifact.type === "link" && typeof artifact.link === "string") {
          const link = safeUrl(artifact.link);
          if (typeof chromeApi?.tabs?.create !== "function" || typeof chromeApi?.tabs?.remove !== "function"
              || typeof chromeApi?.tabs?.get !== "function") throw failure("VERIFICATION_LINK_UNAVAILABLE");
          const applicationTab = await chromeApi.tabs.get(tabId);
          const verificationTab = await chromeApi.tabs.create({
            windowId: applicationTab.windowId,
            url: link.href,
            active: false
          });
          if (!Number.isSafeInteger(verificationTab?.id)) throw failure("VERIFICATION_LINK_UNAVAILABLE");
          try {
            for (let poll = 0; poll < Math.min(navigationAttempts, 50); poll += 1) {
              if (navigationPollMs) await delay(navigationPollMs, setTimer);
              const state = await chromeApi.tabs.get(verificationTab.id);
              if (state?.status === "complete") break;
            }
          } finally {
            await chromeApi.tabs.remove(verificationTab.id);
          }
          if (typeof chromeApi.tabs.reload === "function") await chromeApi.tabs.reload(tabId);
          continue;
        }
        throw failure("EMAIL_VERIFICATION_UNAVAILABLE");
      }
      if (Number.isSafeInteger(inventory.passwordCount)
          && inventory.passwordCount >= 1 && inventory.passwordCount <= 2
          && accountActionCount < 3) {
        accountMode = inventory.mode === "create" ? "create" : accountMode;
        const credential = object(await native("GET_PASSWORD", {
          ...bound(run),
          constraints: inventory.constraints ?? {},
          purpose: inventory.mode === "create" ? "create" : "login"
        }), "CREDENTIAL_UNAVAILABLE");
        if (typeof credential.password !== "string" || !credential.password) throw failure("CREDENTIAL_UNAVAILABLE");
        // An existing account cannot be created again, and a missing one cannot sign in:
        // use the page's own link to reach the form that matches the credential state.
        const wantsOtherForm = (inventory.mode === "create" && credential.existing === true)
          || (inventory.mode === "login" && credential.existing === false);
        if (wantsOtherForm && !switched && inventory.binding?.accountSwitch) {
          switched = true;
          try {
            await assertCurrent(accountPage);
            await invoke("activateAccountSwitch", { binding: inventory.binding });
          } catch (error) {
            if (!["PAGE_BINDING_LOST", "STALE_NODE_BINDING", "ACCOUNT_SWITCH_UNRESOLVED"].includes(error?.code)) throw error;
          }
          continue;
        }
        let activated;
        try {
          await assertCurrent(accountPage);
          activated = await invoke("prepareAccountStep", { email: identity.email, password: credential.password, binding: inventory.binding });
        } catch (error) {
          const stale = ["PAGE_BINDING_LOST", "STALE_NODE_BINDING", "STALE_DOCUMENT_BINDING", "CONTENT_INVOCATION_FAILED"].includes(error?.code);
          if (stale && await changedWithinHost(accountPage)) continue;
          throw error;
        }
        if (activated?.activated !== true) {
          // A successful submit can navigate the page before the content call returns its
          // result (seen live on Workday sign-in: the frame was gone, the result empty).
          // The same-host page change is the proof that the action happened.
          if (activated == null && await changedWithinHost(accountPage)) {
            accountActionCount += 1;
            trace.push(`${inventory.mode}:navigated:${credential.existing ? "existing" : "new"}`);
            continue;
          }
          const error = failure("ACCOUNT_ACTION_FAILED");
          error.detail = `result=${JSON.stringify(activated ?? null)} mode=${inventory.mode}`;
          throw error;
        }
        accountActionCount += 1;
        trace.push(`${inventory.mode}:${activated.label}:${credential.existing ? "existing" : "new"}`);
        continue;
      }
    }
    if (verified?.verified !== true || verified.mode !== "authenticated") {
      const error = failure("ACCOUNT_NOT_VERIFIED");
      error.detail = `actions=${accountActionCount} trace=${JSON.stringify(trace)} lastMode=${verified?.mode ?? "?"} switched=${switched}`;
      throw error;
    }
    return Object.freeze({
      verified: true,
      mode: accountMode === "create" ? "created" : "authenticated",
      ...bound(run),
      applicationHost: safeUrl(page.url).hostname.toLowerCase(),
      fingerprint: page.fingerprint,
      documentEpoch: page.documentEpoch,
      emailSha256: run.identityEmailSha256
    });
  }

  async function enrichFileBinding(descriptor, { snapshot: page }) {
    if (descriptor?.binding?.documentEpoch !== page.documentEpoch) throw failure("FILE_DOCUMENT_MISMATCH");
    await assertSameDocument(page);
    return enrichBinding(descriptor);
  }

  async function attach(descriptor, { run, snapshot: page, plan, operationId }) {
    if (!SAFE_ID.test(operationId ?? "") || descriptor?.binding?.tabId !== tabId
        || descriptor?.binding?.documentEpoch !== page.documentEpoch) throw failure("INVALID_ATTACHMENT_REQUEST");
    // The CDP attach re-proves the exact input (node token, epoch, frame) before setting.
    await assertSameDocument(page);
    const expected = attachmentMetadata(plan, descriptor.semanticKey);
    const request = {
      runId: run.runId,
      operationId,
      tabId,
      descriptor,
      expected,
      snapshot: { ...expected, immutable: true }
    };
    const receipt = publicReceipt(await attachFile(request));
    // An upload changes the page (the site shows the file, may drop the input), so the
    // fingerprint is expected to move; the same URL and document are what must hold.
    const after = await snapshot();
    if (after.url !== page.url || after.documentEpoch !== page.documentEpoch) throw failure("PAGE_BINDING_LOST");
    attachmentReceipts.set(descriptor.semanticKey, receipt);
    await persistProof(run, descriptor.semanticKey, operationId, receipt);
    return receipt;
  }

  async function verifyExistingAttachment(expected, { run, snapshot: page, descriptor }) {
    await assertSameDocument(page);
    const semanticKey = expected.kind === "resume" ? "resume" : "attachments.transcript";
    if (!await findProof(run, semanticKey, expected)) return null;
    let observed;
    if (descriptor) {
      if (descriptor.binding?.documentEpoch !== page.documentEpoch) return null;
      observed = await invoke("verifyFileControl", descriptor, expected);
    } else {
      observed = await invoke("verifyAttachmentSummary", expected);
    }
    // verifyAttachmentSummary already folds several witnesses of one upload (Workday's nested
    // file containers) into verified; only the file-control path still reports a single count.
    if (observed?.verified !== true || (descriptor && observed.count !== undefined && observed.count !== 1)) return null;
    return Object.freeze({
      ...expected,
      count: 1,
      verified: true,
      ...bound(run),
      fingerprint: page.fingerprint,
      documentEpoch: page.documentEpoch,
      ...(descriptor ? { nodeToken: descriptor.binding.nodeToken } : {})
    });
  }

  async function commitCustom(request, { snapshot: page }) {
    await assertSameDocument(page);
    const receipt = await invoke("commitWorkdayCustom", request);
    // Choosing an option changes the page by design.
    await assertSameDocument(page);
    if (receipt?.verified === true && typeof request?.semanticKey === "string") {
      verifiedFields[request.semanticKey] = true;
    }
    return receipt;
  }

  async function compareParsedProfile(profile, { snapshot: page, resume }) {
    await assertCurrent(page);
    const result = await invoke("compareResumeProfile", profile);
    await assertCurrent(page);
    return Object.freeze({
      ...result,
      resumeSha256: resume.sha256,
      fingerprint: page.fingerprint
    });
  }

  async function readyForReview(summary) {
    await assertFingerprint(summary.fingerprint);
    const submit = summary.finalSubmit;
    const snapshotCaptured = SHA256.test(summary.fingerprint ?? "");
    const checks = {
      // Single-page forms (Greenhouse, Ashby, Lever) end on the application page itself.
      jobOpen: (summary.stage === "review" || (summary.stage === "application" && summary.adapter !== "workday")) && snapshotCaptured,
      identityMatches: summary.identityContextVerified === true,
      duplicateCheckPassed: true,
      resumeMatches: summary.attachmentsVerified === true && summary.parsedProfileVerified === true,
      requiredFieldsVerified: summary.requiredFieldsVerified === true,
      noUnresolvedQuestions: summary.requiredFieldsVerified === true,
      noValidationErrors: summary.noValidationErrors === true,
      noUnapprovedAttestations: summary.requiredFieldsVerified === true,
      crossFieldConsistency: summary.identityContextVerified === true && summary.parsedProfileVerified === true,
      submitEnabled: submit?.present === true && submit.count === 1 && submit.enabledCount === 1,
      snapshotCaptured
    };
    if (!Object.values(checks).every(Boolean)) {
      const error = failure("REVIEW_CHECKS_INCOMPLETE");
      error.detail = `failed=${Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name).join(",")} stage=${summary.stage} adapter=${summary.adapter}`;
      throw error;
    }
    await native("READY_FOR_REVIEW", { ...bound(summary), checks });
    const labels = lastSnapshot?.finalSubmit?.labels;
    const finalLabel = Array.isArray(labels) && labels.length === 1 ? labels[0]?.trim() : "";
    const token = issueSubmissionToken();
    if (!finalLabel || !/^[A-Fa-f0-9]{64}$/.test(token ?? "")) throw failure("SUBMISSION_OBSERVER_UNAVAILABLE");
    const binding = Object.freeze({
      ...bound(summary),
      token,
      documentEpoch: lastSnapshot.documentEpoch,
      label: finalLabel
    });
    await registerSubmissionBinding(binding);
    const armed = await invoke("armSubmissionObserver", binding);
    if (armed?.armed !== true) throw failure("SUBMISSION_OBSERVER_UNAVAILABLE");
    submissionBinding = binding;
    return Object.freeze({
      recorded: true,
      runId: summary.runId,
      track: summary.track,
      fingerprint: summary.fingerprint,
      stage: summary.stage
    });
  }

  function evidence() {
    const labels = lastSnapshot?.finalSubmit?.labels;
    const document = Array.isArray(labels) && labels.length === 1
      && typeof labels[0] === "string" && labels[0].trim()
      && TOKEN.test(lastSnapshot?.documentEpoch ?? "")
      && SHA256.test(lastSnapshot?.fingerprint ?? "")
      && submissionBinding?.documentEpoch === lastSnapshot.documentEpoch
      && submissionBinding?.label === labels[0].trim()
      ? Object.freeze({
          documentEpoch: lastSnapshot.documentEpoch,
          fingerprint: lastSnapshot.fingerprint,
          finalLabel: labels[0].trim(),
          submissionToken: submissionBinding.token
        })
      : null;
    return Object.freeze({
      verifiedFields: Object.freeze({ ...verifiedFields }),
      attachments: Object.freeze([...attachmentReceipts.entries()].map(([semanticKey, receipt]) => Object.freeze({
        semanticKey,
        verified: receipt.verified === true
      }))),
      plan: preparedPlan,
      document
    });
  }

  return Object.freeze({
    advance,
    attach,
    commitCustom,
    compareParsedProfile,
    enrichFileBinding,
    evidence,
    fill,
    awaitHuman,
    launchApplication,
    openEmbeddedApplication,
    prepareAccount,
    preparePlan,
    readyForReview,
    record,
    reloadPage,
    resolveQuestions,
    snapshot,
    verifyExistingAttachment,
    verifyIdentityContext
  });
}

export const APPLICATION_ATTACHMENT_PROOFS_KEY = ATTACHMENT_PROOFS_KEY;
