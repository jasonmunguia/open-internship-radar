import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTENT_SCRIPT_FILES,
  createContentInvoker,
  createPageDriver
} from "../../extension/page-driver.js";

const emailSha256 = "e".repeat(64);
const snapshot = Object.freeze({
  url: "https://tenant.wd5.myworkdayjobs.com/apply",
  fingerprint: "f".repeat(64),
  documentEpoch: "d".repeat(32),
  signals: { activeStep: "My Information", dataAutomationId: true },
  finalSubmit: { present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
});
const run = Object.freeze({
  runId: "run-fixture",
  track: "edu",
  employerHost: "careers.example.test",
  identityEmailSha256: emailSha256,
  url: "https://careers.example.test/job/REQ-1"
});
const plan = Object.freeze({
  runId: run.runId,
  track: "edu",
  identityEmailSha256: emailSha256,
  answers: { identity: { track: "edu", email: "selected@school.example" } },
  resume: {
    path: "/private/PM.pdf",
    label: "PM.pdf",
    sha256: "a".repeat(64),
    sizeBytes: 1234,
    pageCount: 1,
    graduationYear: 2028,
    identity: { track: "edu", emailSha256 }
  }
});

test("content invoker installs the original runtime once per document and calls only the top frame", async () => {
  let installed = false;
  const calls = [];
  const chrome = {
    scripting: {
      async executeScript(options) {
        calls.push(structuredClone({ target: options.target, files: options.files, args: options.args }));
        if (options.files) { installed = true; return [{ result: null }]; }
        if (options.args?.length === 1) return [{ result: installed }];
        return [{ result: { method: options.args[0], values: options.args[1] } }];
      }
    }
  };
  const invoke = createContentInvoker(chrome, 42);
  assert.deepEqual(await invoke("snapshotDocument"), { method: "snapshotDocument", values: [] });
  assert.deepEqual(await invoke("verifySelectedIdentity", { email: "selected@example.test" }), {
    method: "verifySelectedIdentity", values: [{ email: "selected@example.test" }]
  });
  assert.deepEqual(calls.filter(call => call.files).map(call => call.files), [[...CONTENT_SCRIPT_FILES]]);
  assert.equal(calls.every(call => call.target.tabId === 42 && call.target.frameIds[0] === 0), true);
});

function fixture(overrides = {}) {
  const calls = [];
  const invoker = async (method, ...args) => {
    calls.push(["content", method, structuredClone(args)]);
    if (method === "snapshotDocument") return snapshot;
    if (method === "verifySelectedIdentity") return { verified: true, mode: "guest" };
    if (method === "scanApplicationPage") return {
      counts: { scanned: 1, matched: 1, filled: 1, verified: 1 },
      mappings: [{ semanticKey: "identity.email", label: "Email", kind: "email" }],
      residualRequired: [], attachments: [], customControls: [], validationMessages: []
    };
    if (method === "armSubmissionObserver") return { armed: true };
    throw new Error(`unexpected content call ${method}`);
  };
  const native = async (type, payload) => {
    calls.push(["native", type, structuredClone(payload)]);
    if (type === "PREPARE_PAGE") return plan;
    if (type === "SAVE_PAGE_RESULT") return { ...payload, state: "filling" };
    if (type === "READY_FOR_REVIEW") return { ...payload, state: "ready_for_user_submit" };
    throw new Error(`unexpected native call ${type}`);
  };
  const chrome = { storage: { local: { async get() { return {}; }, async set(value) { calls.push(["storage", structuredClone(value)]); } } } };
  const driver = createPageDriver(chrome, {
    tabId: 42,
    identity: { track: "edu", email: "selected@school.example" },
    job: { employer: "Example", requisition: "REQ-1", title: "Intern", url: run.url },
    native,
    contentInvoker: invoker,
    issueSubmissionToken: () => "a".repeat(64),
    registerSubmissionBinding: async binding => {
      calls.push(["registerSubmissionBinding", structuredClone(binding)]);
    },
    ...overrides
  });
  return { driver, calls };
}

test("page driver binds identity, plan, fill, page record, and review receipts", async () => {
  const { driver, calls } = fixture();
  assert.deepEqual(await driver.snapshot({ run }), snapshot);
  assert.deepEqual(await driver.verifyIdentityContext({ run, snapshot }), {
    verified: true,
    mode: "guest",
    runId: run.runId,
    track: "edu",
    employerHost: run.employerHost,
    applicationHost: "tenant.wd5.myworkdayjobs.com",
    fingerprint: snapshot.fingerprint,
    documentEpoch: snapshot.documentEpoch,
    emailSha256
  });
  assert.equal((await driver.preparePlan({ run, snapshot, accountReady: true })).resume.label, "PM.pdf");
  const filled = await driver.fill({ run, snapshot, plan, adapter: "workday", stage: "my_information" });
  assert.equal(filled.counts.verified, 1);
  assert.deepEqual(calls.find(call => call[0] === "content" && call[1] === "scanApplicationPage")[2][1], {
    url: snapshot.url,
    fingerprint: snapshot.fingerprint,
    documentEpoch: snapshot.documentEpoch
  });
  assert.deepEqual(driver.evidence().verifiedFields, { "identity.email": true });

  const record = await driver.record({ runId: run.runId, track: "edu", adapter: "workday", stage: "my_information", fingerprint: snapshot.fingerprint, counts: filled.counts });
  assert.equal(record.recorded, true);
  const ready = await driver.readyForReview({
    runId: run.runId,
    track: "edu",
    stage: "review",
    fingerprint: snapshot.fingerprint,
    identityContextVerified: true,
    requiredFieldsVerified: true,
    noValidationErrors: true,
    attachmentsVerified: true,
    parsedProfileVerified: true,
    finalSubmit: { present: true, count: 1, enabledCount: 1 }
  });
  assert.equal(ready.recorded, true);
  assert.deepEqual(driver.evidence().document, {
    documentEpoch: snapshot.documentEpoch,
    fingerprint: snapshot.fingerprint,
    finalLabel: "Submit",
    submissionToken: "a".repeat(64)
  });
  assert.deepEqual(calls.find(call => call[0] === "content" && call[1] === "armSubmissionObserver")[2][0], {
    runId: run.runId,
    track: run.track,
    employerHost: run.employerHost,
    token: "a".repeat(64),
    documentEpoch: snapshot.documentEpoch,
    label: "Submit"
  });
  assert.ok(calls.findIndex(call => call[0] === "registerSubmissionBinding")
    < calls.findIndex(call => call[0] === "content" && call[1] === "armSubmissionObserver"));
  assert.equal(calls.some(call => call[0] === "native" && call[1] === "READY_FOR_REVIEW"), true);
  assert.equal(JSON.stringify(calls.filter(call => call[0] === "storage")).includes("selected@school.example"), false);
});

test("attachment requests preserve the canonical selected file while storage gets only a receipt", async () => {
  const attached = [];
  const receipt = { kind: "resume", basename: "PM.pdf", sha256: "a".repeat(64), sizeBytes: 1234, count: 1, verified: true };
  const { driver, calls } = fixture({
    enrichFileBinding: async descriptor => ({
      ...descriptor,
      binding: { ...descriptor.binding, tabId: 42, backendNodeId: 73, frameKind: "top", frameId: "frame-1", sessionId: null }
    }),
    attachFile: async request => { attached.push(structuredClone(request)); return receipt; }
  });
  await driver.preparePlan({ run, snapshot, accountReady: true });
  const descriptor = {
    semanticKey: "resume", controlType: "file", label: "Upload resume", ariaLabel: "", question: "upload resume",
    name: "resume", id: "resume", accept: ".pdf", multiple: false, required: true,
    binding: { documentEpoch: snapshot.documentEpoch, nodeToken: "n".repeat(32) }
  };
  const enriched = await driver.enrichFileBinding(descriptor, { run, snapshot });
  const actual = await driver.attach(enriched, { run, snapshot, plan, operationId: "attachment:resume:fixture" });
  assert.deepEqual(actual, receipt);
  assert.equal(attached[0].snapshot.canonicalRealpath, "/private/PM.pdf");
  assert.equal(attached[0].expected.sha256, "a".repeat(64));
  const storage = JSON.stringify(calls.filter(call => call[0] === "storage"));
  assert.equal(storage.includes("/private/PM.pdf"), false);
});

test("a navigation during native preparation is detected before any field write", async () => {
  let current = snapshot;
  let writes = 0;
  const invoke = async method => {
    if (method === "snapshotDocument") return current;
    if (method === "scanApplicationPage") { writes += 1; throw new Error("must not write"); }
    throw new Error(`unexpected content call ${method}`);
  };
  const native = async type => {
    if (type !== "PREPARE_PAGE") throw new Error(`unexpected native call ${type}`);
    current = {
      ...snapshot,
      url: "https://foreign.example/apply",
      fingerprint: "9".repeat(64),
      documentEpoch: "x".repeat(32)
    };
    return plan;
  };
  const { driver } = fixture({ contentInvoker: invoke, native });
  const approved = await driver.snapshot({ run });
  const prepared = await driver.preparePlan({ run, snapshot: approved, accountReady: true });
  await assert.rejects(
    driver.fill({ run, snapshot: approved, plan: prepared, adapter: "workday", stage: "my_information" }),
    { code: "PAGE_BINDING_LOST" }
  );
  assert.equal(writes, 0);
});

test("account preparation consumes a bounded mailbox code and proves the selected identity", async () => {
  let phase = "account";
  const calls = [];
  const invoke = async (method, ...args) => {
    calls.push(["content", method, structuredClone(args)]);
    if (method === "snapshotDocument") return snapshot;
    if (method === "verifySelectedIdentity") return phase === "verified"
      ? { verified: true, mode: "authenticated" }
      : { verified: false, mode: "unknown" };
    if (method === "accountInventory") return phase === "account"
      ? { mode: "create", verification: false, emailCount: 1, passwordCount: 2, constraints: { minLength: 13 } }
      : { mode: "verify", verification: true, emailCount: 0, passwordCount: 0, constraints: {} };
    if (method === "prepareAccountStep") { phase = "verify"; return { activated: true }; }
    if (method === "applyVerificationCode") { phase = "verified"; return { activated: true }; }
    throw new Error(`unexpected content call ${method}`);
  };
  const native = async (type, payload) => {
    calls.push(["native", type, structuredClone(payload)]);
    if (type === "GET_PASSWORD") return { password: "private-secret" };
    if (type === "GET_VERIFICATION") return { artifact: { type: "code", code: "654321" } };
    throw new Error(`unexpected native call ${type}`);
  };
  const { driver } = fixture({ contentInvoker: invoke, native, navigationPollMs: 0, navigationAttempts: 5 });
  await driver.snapshot({ run });
  const receipt = await driver.prepareAccount({
    run: { ...run, startedAt: "2026-09-13T03:00:00.000Z" },
    snapshot
  });
  assert.equal(receipt.verified, true);
  assert.equal(receipt.mode, "created");
  assert.equal(calls.find(call => call[0] === "native" && call[1] === "GET_PASSWORD")[2].purpose, "create");
  assert.equal(calls.filter(call => call[0] === "native" && call[1] === "GET_VERIFICATION").length, 1);
  assert.equal(calls.filter(call => call[0] === "content" && call[1] === "applyVerificationCode").length, 1);
  assert.equal(JSON.stringify(calls.filter(call => call[0] === "storage")).includes("private-secret"), false);
});

test("account credentials are never written after navigation during a native lookup", async () => {
  let current = snapshot;
  let writes = 0;
  const invoke = async method => {
    if (method === "snapshotDocument") return current;
    if (method === "verifySelectedIdentity") return { verified: false, mode: "unknown" };
    if (method === "accountInventory") return {
      mode: "create", verification: false, emailCount: 1, passwordCount: 2,
      constraints: { minLength: 13 }
    };
    if (method === "prepareAccountStep") { writes += 1; return { activated: true }; }
    throw new Error(`unexpected content call ${method}`);
  };
  const native = async type => {
    if (type !== "GET_PASSWORD") throw new Error(`unexpected native call ${type}`);
    current = {
      ...snapshot,
      url: "https://foreign.example/account",
      fingerprint: "9".repeat(64),
      documentEpoch: "x".repeat(32)
    };
    return { password: "private-secret" };
  };
  const { driver } = fixture({ contentInvoker: invoke, native, navigationPollMs: 0, navigationAttempts: 1 });
  const approved = await driver.snapshot({ run });
  await assert.rejects(driver.prepareAccount({ run, snapshot: approved }), { code: "PAGE_BINDING_LOST" });
  assert.equal(writes, 0);
});

test("identity verification never inherits proof from an earlier document on the same host", async () => {
  let current = snapshot;
  let verification = { verified: true, mode: "guest" };
  const invoke = async method => {
    if (method === "snapshotDocument") return current;
    if (method === "verifySelectedIdentity") return verification;
    throw new Error(`unexpected content call ${method}`);
  };
  const { driver } = fixture({ contentInvoker: invoke });
  const first = await driver.snapshot({ run });
  assert.equal((await driver.verifyIdentityContext({ run, snapshot: first })).verified, true);

  current = { ...snapshot, fingerprint: "9".repeat(64), documentEpoch: "x".repeat(32) };
  verification = { verified: false, mode: "unknown" };
  const second = await driver.snapshot({ run });
  assert.deepEqual(await driver.verifyIdentityContext({ run, snapshot: second }), {
    verified: false,
    mode: "unknown",
    runId: run.runId,
    track: "edu",
    employerHost: run.employerHost,
    applicationHost: "tenant.wd5.myworkdayjobs.com",
    fingerprint: current.fingerprint,
    documentEpoch: current.documentEpoch,
    emailSha256
  });
});

test("awaitHuman notifies once and resumes when the CAPTCHA clears", async () => {
  const notes = [];
  const pages = [true, true, false].map(captcha => ({ ...snapshot, signals: { ...snapshot.signals, ...(captcha ? { captcha } : {}) } }));
  let reads = 0;
  const { driver } = fixture({
    contentInvoker: async method => {
      if (method !== "snapshotDocument") throw new Error(method);
      return pages[Math.min(reads++, pages.length - 1)];
    },
    setTimer: fn => fn(),
    notify: async note => { notes.push(note); return true; }
  });
  const receipt = await driver.awaitHuman({ run, snapshot: pages[0], reason: "CAPTCHA_REQUIRED" });
  assert.equal(receipt.resolved, true);
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, /CAPTCHA/);
  assert.equal(notes[0].tabId, 42);
});

test("awaitHuman gives up after its wait budget", async () => {
  const stuck = { ...snapshot, signals: { ...snapshot.signals, captcha: true } };
  const { driver } = fixture({
    contentInvoker: async () => stuck,
    setTimer: fn => fn(),
    humanWaitAttempts: 3,
    notify: async () => true
  });
  assert.equal((await driver.awaitHuman({ run, snapshot: stuck, reason: "CAPTCHA_REQUIRED" })).resolved, false);
});

test("content installation waits for a loading tab and retries a failed injection", async () => {
  let status = "loading";
  let injections = 0;
  const chrome = {
    tabs: { async get() { return { id: 42, status }; } },
    scripting: {
      async executeScript(options) {
        if (options.files) {
          injections += 1;
          if (injections === 1) throw new Error("Frame with ID 0 is showing error page");
          return [{ result: null }];
        }
        if (options.args?.length === 1) return [{ result: injections >= 2 }];
        return [{ result: "ok" }];
      }
    }
  };
  setTimeout(() => { status = "complete"; }, 300);
  const invoke = createContentInvoker(chrome, 42);
  assert.equal(await invoke("snapshotDocument"), "ok");
  assert.equal(injections, 2);
});

test("a sign-in submit that navigates before the content call returns counts as the action", async () => {
  let phase = "login";
  const invoke = async method => {
    if (method === "snapshotDocument") return phase === "done" ? { ...snapshot, fingerprint: "7".repeat(64), documentEpoch: "y".repeat(32) } : snapshot;
    if (method === "verifySelectedIdentity") return phase === "done" ? { verified: true, mode: "authenticated" } : { verified: false, mode: "unknown" };
    if (method === "accountInventory") return { mode: "login", verification: false, emailCount: 1, passwordCount: 1, constraints: {} };
    if (method === "prepareAccountStep") { phase = "done"; return undefined; }
    throw new Error(`unexpected content call ${method}`);
  };
  const native = async type => {
    if (type !== "GET_PASSWORD") throw new Error(`unexpected native call ${type}`);
    return { password: "private-secret", existing: true };
  };
  const { driver } = fixture({ contentInvoker: invoke, native, navigationPollMs: 0, navigationAttempts: 3 });
  const approved = await driver.snapshot({ run });
  const receipt = await driver.prepareAccount({ run, snapshot: approved });
  assert.equal(receipt.verified, true);
  assert.equal(receipt.mode, "authenticated");
});

test("a header that already shows the account while the old sign-in form lingers waits instead of signing in again", async () => {
  let reads = 0;
  let submits = 0;
  const invoke = async method => {
    if (method === "snapshotDocument") return snapshot;
    if (method === "verifySelectedIdentity") {
      reads += 1;
      return reads < 3 ? { verified: false, mode: "signing_in" } : { verified: true, mode: "authenticated" };
    }
    if (method === "accountInventory") return { mode: "login", verification: false, emailCount: 1, passwordCount: 1, constraints: {} };
    if (method === "prepareAccountStep") { submits += 1; return { activated: true, label: "Sign In" }; }
    throw new Error(`unexpected content call ${method}`);
  };
  const native = async type => {
    if (type !== "GET_PASSWORD") throw new Error(`unexpected native call ${type}`);
    return { password: "private-secret", existing: true };
  };
  const { driver } = fixture({ contentInvoker: invoke, native, navigationPollMs: 0, navigationAttempts: 5 });
  const approved = await driver.snapshot({ run });
  const receipt = await driver.prepareAccount({ run, snapshot: approved });
  assert.equal(receipt.mode, "authenticated");
  assert.equal(submits, 0, "the lingering form is never submitted a second time");
});

test("awaitHuman for an Apply hand-off asks the user to click, shows the wait, and resumes once the application opens", async () => {
  const posting = { ...snapshot, url: "https://tenant.wd5.myworkdayjobs.com/job/REQ-1", applicationLaunch: { label: "Apply" } };
  const pages = [posting, posting, { ...snapshot, url: "https://tenant.wd5.myworkdayjobs.com/job/REQ-1/apply" }];
  const notes = [];
  let reads = 0;
  const { driver, calls } = fixture({
    contentInvoker: async () => pages[Math.min(reads++, pages.length - 1)],
    setTimer: fn => fn(),
    notify: async note => { notes.push(note); return true; }
  });
  const receipt = await driver.awaitHuman({ run, snapshot: posting, reason: "LAUNCH_NEEDS_CLICK" });
  assert.equal(receipt.resolved, true);
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, /Click Apply/);
  const marker = calls.find(call => call[0] === "storage" && call[1].humanWait);
  assert.equal(marker[1].humanWait.reason, "LAUNCH_NEEDS_CLICK");
  assert.equal(marker[1].humanWait.runId, run.runId);
});

test("an Apply hand-off also resumes on Workday's start dialog, and stops if the application opens on another site", async () => {
  const posting = { ...snapshot, url: "https://tenant.wd5.myworkdayjobs.com/job/REQ-1", applicationLaunch: { label: "Apply" } };
  const dialog = { ...posting, applicationLaunch: { label: "Autofill with Resume" } };
  let { driver } = fixture({ contentInvoker: async () => dialog, setTimer: fn => fn(), notify: async () => true });
  assert.equal((await driver.awaitHuman({ run, snapshot: posting, reason: "LAUNCH_NEEDS_CLICK" })).resolved, true);
  ({ driver } = fixture({ contentInvoker: async () => ({ ...snapshot, url: "https://elsewhere.example.test/apply" }), setTimer: fn => fn(), notify: async () => true }));
  const moved = await driver.awaitHuman({ run, snapshot: posting, reason: "LAUNCH_NEEDS_CLICK" });
  assert.equal(moved.resolved, false);
  assert.equal(moved.movedHost, "elsewhere.example.test");
  ({ driver } = fixture({ contentInvoker: async () => posting, setTimer: fn => fn(), humanWaitAttempts: 3, notify: async () => true }));
  assert.equal((await driver.awaitHuman({ run, snapshot: posting, reason: "LAUNCH_NEEDS_CLICK" })).resolved, false);
});
