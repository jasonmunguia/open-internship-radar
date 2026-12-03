import assert from "node:assert/strict";
import test from "node:test";

import { runUntilReview } from "../../extension/orchestrator.js";
import { activateApplicationLaunch, documentEpoch, findApplicationLaunch, findSafeAdvance, inspectFinalSubmit, scanAndFill } from "../../extension/content-api.js";
import { existsSync } from "node:fs";

// Captured live pages are private and absent from the public copy: those tests skip there.
const missingLive = (...names) => names.some(name => !existsSync(new URL(`../fixtures/live/${name}`, import.meta.url))) && "captured live page not present";

const run = Object.freeze({
  runId: "run-fixture-1",
  track: "edu",
  identityEmailSha256: "b".repeat(64),
  employerHost: "tenant.myworkdayjobs.com",
  url: "https://tenant.myworkdayjobs.com/apply"
});

function fingerprint(character) {
  return character.repeat(64);
}

function greenResult(overrides = {}) {
  const result = {
    counts: { scanned: 2, matched: 2, filled: 2, verified: 2 },
    mappings: [],
    residualRequired: [],
    attachments: [],
    customControls: [],
    safeAdvance: null,
    finalSubmit: null,
    validationMessages: [],
    ...overrides
  };
  if (!Object.hasOwn(overrides, "mappings")) {
    const attachmentKeys = result.attachments.map(item => item.semanticKey);
    result.mappings = Array.from({ length: result.counts.matched }, (_, index) => ({
      label: `Synthetic field ${index + 1}`,
      kind: attachmentKeys[index] ? "file" : "text",
      semanticKey: attachmentKeys[index] ?? `fixture.field${index + 1}`
    }));
  }
  return result;
}

function safeAdvance(label = "Save and Continue", token = "s", epoch = "e".repeat(32)) {
  return {
    kind: "safe-next",
    label,
    control: "button",
    enabled: true,
    binding: {
      documentEpoch: epoch,
      nodeToken: token.repeat(32)
    }
  };
}

function scriptedDriver({ snapshots, results, plan, onCommitCustom, onAdvance, onAttach, onEnrichFileBinding, onParsedProfile, onPrepareAccount, onVerifyIdentity, onExistingResume, onReadyForReview, onLaunchApplication, onRecord } = {}) {
  let index = 0;
  const calls = [];
  return {
    calls,
    clicks: [],
    skip() { index += 1; },
    async snapshot() {
      calls.push(["snapshot", index]);
      return { documentEpoch: results?.[index]?.attachments?.[0]?.binding?.documentEpoch
        ?? results?.[index]?.safeAdvance?.binding?.documentEpoch
        ?? snapshots[index]?.applicationLaunch?.binding?.documentEpoch
        ?? "e".repeat(32), ...snapshots[index] };
    },
    async preparePlan() {
      calls.push(["preparePlan", index]);
      return plan ?? {
        track: "edu",
        identityEmailSha256: run.identityEmailSha256,
        answers: {
          identity: { track: "edu" },
          education: { fullTimeEnrollment: { value: "Yes" } }
        },
        resume: {
          path: "/tmp/Synthetic Resume.pdf",
          label: "Synthetic Resume.pdf",
          sha256: "a".repeat(64),
          sizeBytes: 1024,
          pageCount: 1,
          graduationYear: 2028,
          identity: { track: "edu", emailSha256: run.identityEmailSha256 },
          resumeProfile: { version: 1, education: [], experience: [] }
        }
      };
    },
    async prepareAccount(context) {
      calls.push(["prepareAccount", index]);
      const receipt = onPrepareAccount?.(context, index) ?? {
        verified: true,
        mode: "created",
        track: context.run.track,
        employerHost: context.run.employerHost,
        applicationHost: new URL(context.snapshot.url).hostname,
        fingerprint: context.snapshot.fingerprint,
        documentEpoch: context.snapshot.documentEpoch,
        emailSha256: context.run.identityEmailSha256
      };
      index += 1;
      return receipt;
    },
    async verifyIdentityContext(context) {
      calls.push(["verifyIdentityContext", index]);
      return onVerifyIdentity?.(context, index) ?? {
        verified: true,
        mode: "guest",
        track: context.run.track,
        employerHost: context.run.employerHost,
        applicationHost: new URL(context.snapshot.url).hostname,
        fingerprint: context.snapshot.fingerprint,
        documentEpoch: context.snapshot.documentEpoch,
        emailSha256: context.run.identityEmailSha256
      };
    },
    async fill() {
      calls.push(["fill", index]);
      return results[index];
    },
    async verifyExistingAttachment(expected, context) {
      calls.push(["verifyExistingAttachment", index]);
      return onExistingResume?.(expected, context) ?? {
        ...expected, count: 1, verified: true, runId: context.run.runId, track: context.run.track,
        fingerprint: context.snapshot.fingerprint, documentEpoch: context.snapshot.documentEpoch,
        nodeToken: context.descriptor?.binding?.nodeToken
      };
    },
    async commitCustom(request) {
      calls.push(["commitCustom", request.semanticKey]);
      const receipt = onCommitCustom?.(request, index) ?? {
        committed: true,
        verified: true,
        semanticKey: request.semanticKey,
        role: request.role,
        locator: request.locator,
        optionPath: request.optionPath
      };
      index += 1;
      return receipt;
    },
    async launchApplication(action, context) {
      calls.push(["launchApplication", action.kind]);
      const override = onLaunchApplication?.(action, context);
      if (override) return override;
      const destinationUrl = snapshots[index + 1]?.url;
      index += 1;
      return {
        launched: true,
        bindingVerified: true,
        fromFingerprint: context.snapshot.fingerprint,
        fromHost: new URL(context.snapshot.url).hostname,
        destinationUrl,
        documentEpoch: action.binding.documentEpoch,
        nodeToken: action.binding.nodeToken
      };
    },
    async enrichFileBinding(descriptor, context) {
      calls.push(["enrichFileBinding", descriptor.semanticKey]);
      const enriched = {
        ...descriptor,
        binding: {
          ...descriptor.binding,
          tabId: 42,
          backendNodeId: 7,
          frameKind: "top",
          frameId: "frame-main",
          sessionId: null
        }
      };
      return onEnrichFileBinding?.(enriched, descriptor, context) ?? enriched;
    },
    async attach(descriptor, context) {
      calls.push(["attach", descriptor.semanticKey, context.operationId]);
      const expected = (plan?.resume ?? {
        label: "Synthetic Resume.pdf",
        sha256: "a".repeat(64),
        sizeBytes: 1024
      });
      return onAttach?.(descriptor) ?? {
        kind: descriptor.semanticKey === "resume" ? "resume" : "transcript",
        basename: expected.label,
        sha256: expected.sha256,
        sizeBytes: expected.sizeBytes,
        count: 1,
        verified: true
      };
    },
    async compareParsedProfile(profile, context) {
      calls.push(["compareParsedProfile", profile.version]);
      return onParsedProfile?.(profile, context) ?? {
        verified: true,
        resumeSha256: context.resume.sha256,
        fingerprint: context.snapshot.fingerprint,
        diff: { missing: 0, conflicting: 0, extra: 0 }
      };
    },
    async record(summary) {
      calls.push(["record", summary.stage]);
      return onRecord?.(summary) ?? {
        recorded: true,
        runId: summary.runId,
        track: summary.track,
        fingerprint: summary.fingerprint,
        stage: summary.stage
      };
    },
    async advance(action) {
      calls.push(["advance", action.kind]);
      this.clicks.push(action.kind);
      const override = onAdvance?.(action, index);
      index += 1;
      return override ?? {
        navigated: true,
        bindingVerified: true,
        fromFingerprint: snapshots[index - 1].fingerprint,
        fromHost: new URL(snapshots[index - 1].url).hostname,
        documentEpoch: action.binding.documentEpoch,
        nodeToken: action.binding.nodeToken
      };
    },
    async readyForReview(summary) {
      calls.push(["readyForReview", summary.stage]);
      return onReadyForReview?.(summary) ?? {
        recorded: true,
        runId: summary.runId,
        track: summary.track,
        fingerprint: summary.fingerprint,
        stage: summary.stage
      };
    }
  };
}

test("stops at final submit after verification and never passes it to an actuator", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("a"),
      signals: { activeStep: "Review" }
    }],
    results: [greenResult({
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.equal(result.stage, "review");
  assert.deepEqual(driver.clicks, []);
  assert.equal(driver.calls.some(([name]) => name === "readyForReview"), true);
});

test("launches from one bound job-posting action and adopts the exact resulting ATS host", async () => {
  const landingRun = {
    ...run,
    employerHost: "careers.example.test",
    url: "https://careers.example.test/job/1"
  };
  const launch = {
    kind: "application-launch",
    label: "Apply Now",
    control: "button",
    enabled: true,
    binding: { documentEpoch: "e".repeat(32), nodeToken: "l".repeat(32) }
  };
  const driver = scriptedDriver({
    snapshots: [
      {
        url: landingRun.url,
        fingerprint: fingerprint("a"),
        signals: { pageKind: "Job Posting", applicationForm: false },
        applicationLaunch: launch
      },
      {
        url: "https://tenant.myworkdayjobs.com/apply",
        fingerprint: fingerprint("b"),
        signals: { activeStep: "Review" }
      }
    ],
    results: [undefined, greenResult({
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })]
  });

  const result = await runUntilReview(landingRun, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.equal(result.adapter, "workday");
  assert.equal(driver.calls.filter(([name]) => name === "launchApplication").length, 1);
});

async function liveWorkdayLaunchPages() {
  const { default: posting } = await import("../fixtures/live/workday-gilead-posting.json", { with: { type: "json" } });
  const { default: dialog } = await import("../fixtures/live/workday-gilead-start-dialog.json", { with: { type: "json" } });
  const launch = label => ({
    kind: "application-launch",
    label,
    control: "button",
    enabled: true,
    binding: { documentEpoch: "e".repeat(32), nodeToken: "l".repeat(32) }
  });
  return {
    run: { ...run, employerHost: new URL(posting.url).hostname, url: posting.url },
    posting: { url: posting.url, fingerprint: fingerprint("a"), signals: posting.signals, applicationLaunch: launch("Apply") },
    dialog: { url: dialog.url, fingerprint: fingerprint("c"), signals: dialog.signals, applicationLaunch: launch("Autofill with Resume") }
  };
}

test("a live Workday posting launches through the start dialog's resume autofill choice", { skip: missingLive("workday-gilead-posting.json", "workday-gilead-start-dialog.json") }, async () => {
  const pages = await liveWorkdayLaunchPages();
  const driver = scriptedDriver({
    snapshots: [
      pages.posting,
      pages.dialog,
      { url: pages.posting.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }
    ],
    results: [undefined, undefined, greenResult({
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })]
  });

  const result = await runUntilReview(pages.run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.equal(driver.calls.filter(([name]) => name === "launchApplication").length, 2);
});

test("a start dialog with no resolvable button yet is given a moment before failing", { skip: missingLive("workday-gilead-posting.json", "workday-gilead-start-dialog.json") }, async () => {
  const pages = await liveWorkdayLaunchPages();
  const driver = scriptedDriver({
    snapshots: [
      pages.posting,
      { ...pages.dialog, applicationLaunch: null },
      { url: pages.posting.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }
    ],
    results: [undefined, undefined, greenResult({
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })]
  });
  let snaps = 0;
  const original = driver.snapshot;
  driver.snapshot = async (...args) => { snaps += 1; const page = await original(...args); return snaps === 2 ? page : (snaps === 3 ? { ...pages.dialog, documentEpoch: page.documentEpoch } : page); };
  const result = await runUntilReview(pages.run, driver);
  assert.equal(result.state, "ready_for_user_submit");
});

test("the start dialog launches even though Apply Manually reads as a submit button", { skip: missingLive("workday-gilead-posting.json", "workday-gilead-start-dialog.json") }, async () => {
  const pages = await liveWorkdayLaunchPages();
  const dialog = { ...pages.dialog, finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Apply Manually"] } };
  const driver = scriptedDriver({
    snapshots: [pages.posting, dialog, { url: pages.posting.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }],
    results: [undefined, undefined, greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })]
  });
  const result = await runUntilReview(pages.run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.deepEqual(driver.calls.filter(([name]) => name === "launchApplication").length, 2);
});

test("an Apply button it can't safely pick is handed to the user, and the run continues once they click it", { skip: missingLive("workday-gilead-posting.json", "workday-gilead-start-dialog.json") }, async () => {
  const pages = await liveWorkdayLaunchPages();
  const ambiguous = { ...pages.posting, finalSubmit: { kind: "final-submit", present: true, count: 2, enabledCount: 2, labels: ["Apply", "Apply"] } };
  const driver = scriptedDriver({
    snapshots: [ambiguous, pages.dialog, { url: pages.posting.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }],
    results: [undefined, undefined, greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })]
  });
  const waits = [];
  driver.awaitHuman = async request => { waits.push(request.reason); driver.skip(); return { resolved: true }; };
  const result = await runUntilReview(pages.run, driver);
  assert.deepEqual(waits, ["LAUNCH_NEEDS_CLICK"]);
  assert.equal(result.state, "ready_for_user_submit");
  // The engine never clicked the ambiguous posting button itself; only the start dialog's choice.
  assert.equal(driver.calls.filter(([name]) => name === "launchApplication").length, 1);
});

test("an Apply hand-off nobody answers still stops with the real reason", { skip: missingLive("workday-gilead-posting.json", "workday-gilead-start-dialog.json") }, async () => {
  const pages = await liveWorkdayLaunchPages();
  const ambiguous = { ...pages.posting, finalSubmit: { kind: "final-submit", present: true, count: 2, enabledCount: 2, labels: ["Apply", "Apply"] } };
  const driver = scriptedDriver({ snapshots: [ambiguous], results: [] });
  driver.awaitHuman = async () => ({ resolved: false });
  const result = await runUntilReview(pages.run, driver);
  assert.equal(result.exception, "APPLICATION_LAUNCH_UNRESOLVED");
  assert.match(result.detail, /finalSubmit=.*handoff=no-click/);
  assert.equal(driver.calls.filter(([name]) => name === "launchApplication").length, 0);
});

test("the Workday start dialog is chosen at most once per run", { skip: missingLive("workday-gilead-posting.json", "workday-gilead-start-dialog.json") }, async () => {
  const pages = await liveWorkdayLaunchPages();
  const driver = scriptedDriver({
    snapshots: [pages.posting, pages.dialog, { ...pages.dialog, fingerprint: fingerprint("d") }],
    results: []
  });

  assert.equal((await runUntilReview(pages.run, driver)).exception, "APPLICATION_LAUNCH_UNAVAILABLE");
  assert.equal(driver.calls.filter(([name]) => name === "launchApplication").length, 2);
});

test("a CAPTCHA pauses the run for the user and resumes once solved", async () => {
  const driver = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Create Account", captcha: true } },
      { url: run.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }
    ],
    results: [undefined, greenResult({
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })]
  });
  const waits = [];
  driver.awaitHuman = async request => { waits.push(request.reason); driver.skip(); return { resolved: true }; };
  assert.equal((await runUntilReview(run, driver)).state, "ready_for_user_submit");
  assert.deepEqual(waits, ["CAPTCHA_REQUIRED"]);
});

test("an unsolved CAPTCHA stops the run with a typed exception", async () => {
  const captchaPage = { url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Create Account", captcha: true } };
  const unsolved = scriptedDriver({ snapshots: [captchaPage], results: [] });
  unsolved.awaitHuman = async () => ({ resolved: false });
  assert.equal((await runUntilReview(run, unsolved)).exception, "CAPTCHA_REQUIRED");
  assert.equal((await runUntilReview(run, scriptedDriver({ snapshots: [captchaPage], results: [] }))).exception, "CAPTCHA_REQUIRED");
});

test("unknown required questions get one resolver pass, then the page is filled again", async () => {
  const unresolved = greenResult({
    counts: { scanned: 3, matched: 2, filled: 2, verified: 2 },
    residualRequired: [{ label: "Willing to travel?", kind: "select-one", reason: "unmapped-required", question: "Are you willing to travel up to 25% of the time?", options: ["Yes", "No"] }]
  });
  const green = greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } });
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Review" } }],
    results: [unresolved]
  });
  // Round one is consumed by the Workday parsed-profile check; the resolver runs on round two.
  const fills = [unresolved, unresolved, green];
  let fillCount = 0;
  driver.fill = async () => fills[Math.min(fillCount++, fills.length - 1)];
  const asked = [];
  driver.resolveQuestions = async questions => {
    asked.push(questions);
    return { entries: { ai_0: { kind: "options", exact: [questions[0].question], patterns: [], guards: [], control: "choice", scope: "employer", employer: "tenant.myworkdayjobs.com", options: ["Yes"] } }, asked: 1, accepted: 1 };
  };
  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0][0].options, ["Yes", "No"]);
  assert.ok(result.readbacks.some(item => item.semanticKey === "questions.resolved" && item.count === 1));
});

test("resolver answers are scoped to the form page's host, not the career site the run started on", async () => {
  const unresolved = greenResult({
    counts: { scanned: 3, matched: 2, filled: 2, verified: 2 },
    residualRequired: [{ label: "Sponsor?", kind: "select-one", reason: "unmapped-required", question: "Will you require sponsorship?", options: ["Yes", "No"] }]
  });
  const green = greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } });
  const formUrl = "https://job-boards.greenhouse.io/embed/job_app?for=samsara&token=8103119";
  const driver = scriptedDriver({ snapshots: [{ url: formUrl, fingerprint: fingerprint("a"), signals: { activeStep: "Review" } }], results: [unresolved] });
  const fills = [unresolved, unresolved, green];
  const plans = [];
  let fillCount = 0;
  driver.fill = async ({ plan }) => { plans.push(plan); return fills[Math.min(fillCount++, fills.length - 1)]; };
  driver.resolveQuestions = async questions => ({ entries: { ai_0: { kind: "options", exact: [questions[0].question], patterns: [], guards: [], control: "choice", scope: "employer", employer: "www.samsara.com", options: ["No"] } }, asked: 1, accepted: 1 });
  const embedRun = Object.freeze({ ...run, employerHost: "www.samsara.com", applicationHost: "job-boards.greenhouse.io", url: "https://www.samsara.com/company/careers/roles/8103119?gh_jid=8103119" });
  const outcome = await runUntilReview(embedRun, driver);
  assert.ok(plans.length, JSON.stringify({ state: outcome.state, exception: outcome.exception, detail: outcome.detail }));
  assert.equal(plans.at(-1).answers.recorded.ai_0.employer, "job-boards.greenhouse.io");
});

test("a resolver that returns nothing leaves the page as an unresolved-fields exception", async () => {
  const unresolved = greenResult({
    counts: { scanned: 3, matched: 2, filled: 2, verified: 2 },
    residualRequired: [{ label: "Why us?", kind: "textarea", reason: "unmapped-required", question: "Why do you want to work here?", options: [] }]
  });
  const driver = scriptedDriver({ snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Review" } }], results: [unresolved] });
  let asks = 0;
  driver.resolveQuestions = async () => { asks += 1; return { entries: {}, asked: 1, accepted: 0 }; };
  assert.equal((await runUntilReview(run, driver)).exception, "REQUIRED_FIELDS_UNRESOLVED");
  assert.equal(asks, 1);
});

test("a Workday posting with stray visible inputs still launches through Apply", { skip: missingLive("workday-hp-posting.json") }, async () => {
  const { default: posting } = await import("../fixtures/live/workday-hp-posting.json", { with: { type: "json" } });
  const hpRun = { ...run, employerHost: new URL(posting.url).hostname, url: posting.url };
  const launch = { kind: "application-launch", label: "Apply", control: "a", enabled: true, binding: { documentEpoch: "e".repeat(32), nodeToken: "l".repeat(32) } };
  const driver = scriptedDriver({
    snapshots: [
      { url: posting.url, fingerprint: fingerprint("a"), signals: posting.signals, applicationLaunch: launch },
      { url: posting.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }
    ],
    results: [undefined, greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })]
  });
  assert.equal((await runUntilReview(hpRun, driver)).state, "ready_for_user_submit");
  assert.equal(driver.calls.filter(([name]) => name === "launchApplication").length, 1);
});

test("rejects an unrecognized cross-origin application launch", async () => {
  const landingRun = {
    ...run,
    employerHost: "careers.example.test",
    url: "https://careers.example.test/job/1"
  };
  const action = {
    kind: "application-launch",
    label: "Apply",
    control: "button",
    enabled: true,
    binding: { documentEpoch: "e".repeat(32), nodeToken: "l".repeat(32) }
  };
  const driver = scriptedDriver({
    snapshots: [{
      url: landingRun.url,
      fingerprint: fingerprint("a"),
      signals: { pageKind: "Job Posting", applicationForm: false },
      applicationLaunch: action
    }],
    results: [],
    onLaunchApplication: (_, context) => ({
      launched: true,
      bindingVerified: true,
      fromFingerprint: context.snapshot.fingerprint,
      fromHost: context.currentHost,
      destinationUrl: "https://unrelated.example/apply",
      documentEpoch: action.binding.documentEpoch,
      nodeToken: action.binding.nodeToken
    })
  });
  assert.equal((await runUntilReview(landingRun, driver)).exception, "APPLICATION_LAUNCH_FAILED");
});

test("review readiness must be durably bound to the current run and page", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("a"),
      signals: { activeStep: "Review" }
    }],
    results: [greenResult({
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })],
    onReadyForReview: summary => ({
      recorded: true,
      runId: summary.runId,
      track: summary.track,
      fingerprint: fingerprint("b"),
      stage: summary.stage
    })
  });
  assert.equal((await runUntilReview(run, driver)).exception, "REVIEW_STATE_NOT_RECORDED");
});

test("page records must be durably bound before any navigation", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("a"),
      signals: { activeStep: "Application Questions" }
    }],
    results: [greenResult({ safeAdvance: safeAdvance() })],
    onRecord: summary => ({
      recorded: true,
      runId: summary.runId,
      track: summary.track,
      fingerprint: fingerprint("b"),
      stage: summary.stage
    })
  });
  assert.equal((await runUntilReview(run, driver)).exception, "PAGE_RECORD_FAILED");
  assert.deepEqual(driver.clicks, []);
});

test("rejects a prepared resume whose identity or graduation contract is incomplete", async () => {
  const basePlan = {
    track: "edu",
    identityEmailSha256: run.identityEmailSha256,
    answers: { identity: { track: "edu" } },
    resume: {
      path: "/tmp/Synthetic Resume.pdf",
      label: "Synthetic Resume.pdf",
      sha256: "a".repeat(64),
      sizeBytes: 1024,
      pageCount: 1,
      graduationYear: 2028,
      identity: { track: "edu", emailSha256: run.identityEmailSha256 }
    }
  };
  for (const resume of [
    { ...basePlan.resume, identity: { ...basePlan.resume.identity, track: "personal" } },
    { ...basePlan.resume, graduationYear: 2027, year: 2028 },
    { ...basePlan.resume, sizeBytes: 0 }
  ]) {
    const driver = scriptedDriver({
      snapshots: [{
        url: run.url,
        fingerprint: fingerprint("c"),
        signals: { activeStep: "Review" }
      }],
      results: [greenResult()],
      plan: { ...basePlan, resume }
    });
    assert.equal((await runUntilReview(run, driver)).exception, "INVALID_APPLICATION_PLAN");
  }
});

test("rescans immediately after each verified Workday custom-control commit", async () => {
  const custom = {
    semanticKey: "education.fullTimeEnrollment",
    role: "combobox",
    label: "Are you enrolled full time?",
    ariaLabel: "Are you enrolled full time?",
    dataAutomationId: "question-full-time",
    locatorMatchCount: 1,
    options: ["No", "Yes"],
    preferred: ["Yes"],
    verified: false
  };
  const driver = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("b"), signals: { activeStep: "Application Questions" } },
      { url: run.url, fingerprint: fingerprint("c"), signals: { activeStep: "Application Questions" } },
      { url: run.url, fingerprint: fingerprint("d"), signals: { activeStep: "Review" } }
    ],
    results: [
      greenResult({
        counts: { scanned: 1, matched: 0, filled: 0, verified: 0 },
        customControls: [custom],
        residualRequired: [{ label: custom.label, kind: "combobox", reason: "unsupported-control" }]
      }),
      greenResult({ safeAdvance: safeAdvance() }),
      greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })
    ]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.equal(result.rescans, 2);
  assert.equal(result.readbacks.every(item => item.verified), true);
  assert.deepEqual(driver.clicks, ["safe-next"]);
  assert.deepEqual(
    driver.calls.filter(([name]) => ["commitCustom", "snapshot", "advance"].includes(name)).map(([name]) => name),
    ["snapshot", "commitCustom", "snapshot", "advance", "snapshot", "snapshot"]
  );
});

test("uploads a bound resume once before checking parser-created rows", async () => {
  const partialBinding = {
    documentEpoch: "e".repeat(32),
    nodeToken: "n".repeat(32)
  };
  const driver = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("e"), signals: { activeStep: "Autofill with a Resume" } },
      { url: run.url, fingerprint: fingerprint("f"), signals: { activeStep: "My Experience" } },
      { url: run.url, fingerprint: fingerprint("1"), signals: { activeStep: "Review" } }
    ],
    results: [
      greenResult({
        counts: { scanned: 1, matched: 1, filled: 0, verified: 0 },
        attachments: [{
          semanticKey: "resume",
          controlType: "file",
          label: "Upload resume",
          ariaLabel: "",
          question: "upload resume",
          name: "resume",
          id: "resume",
          binding: partialBinding,
          required: true
        }],
        safeAdvance: safeAdvance()
      }),
      greenResult({ safeAdvance: safeAdvance() }),
      greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })
    ]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.equal(driver.calls.filter(([name]) => name === "attach").length, 1);
  assert.equal(driver.calls.findIndex(([name]) => name === "attach")
    < driver.calls.findIndex(([name]) => name === "compareParsedProfile"), true);
  assert.equal(driver.calls.some(([name]) => name === "rebuildParsedProfile"), false);
});

test("a Workday resume cannot reach review when parser-created row verification is unavailable", async () => {
  const descriptor = {
    semanticKey: "resume",
    controlType: "file",
    label: "Upload resume",
    ariaLabel: "",
    question: "upload resume",
    name: "resume",
    id: "resume",
    binding: { documentEpoch: "e".repeat(32), nodeToken: "n".repeat(32) },
    required: true
  };
  const driver = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("e"), signals: { activeStep: "Autofill with a Resume" } },
      { url: run.url, fingerprint: fingerprint("f"), signals: { activeStep: "Review" } }
    ],
    results: [
      greenResult({
        counts: { scanned: 1, matched: 1, filled: 0, verified: 0 },
        attachments: [descriptor],
        safeAdvance: safeAdvance()
      }),
      greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })
    ]
  });

  delete driver.compareParsedProfile;
  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "PARSED_PROFILE_UNVERIFIED");
  assert.equal(driver.calls.some(([name]) => name === "readyForReview"), false);
});

test("reverifies a file input when the same stage has a new page fingerprint", async () => {
  const descriptor = {
    semanticKey: "resume",
    controlType: "file",
    label: "Upload resume",
    ariaLabel: "",
    question: "upload resume",
    name: "resume",
    id: "resume",
    accept: ".pdf",
    multiple: false,
    binding: { documentEpoch: "e".repeat(32), nodeToken: "n".repeat(32) },
    required: true
  };
  const nextDescriptor = {
    ...descriptor,
    binding: { documentEpoch: "f".repeat(32), nodeToken: "o".repeat(32) }
  };
  const driver = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("e"), signals: { activeStep: "Autofill with a Resume" } },
      { url: run.url, fingerprint: fingerprint("f"), signals: { activeStep: "Autofill with a Resume" } },
      { url: run.url, fingerprint: fingerprint("1"), signals: { activeStep: "My Experience" } },
      { url: run.url, fingerprint: fingerprint("2"), signals: { activeStep: "Review" } }
    ],
    results: [
      greenResult({
        counts: { scanned: 1, matched: 1, filled: 0, verified: 0 },
        attachments: [descriptor],
        safeAdvance: safeAdvance("Save and Continue", "a")
      }),
      greenResult({
        counts: { scanned: 1, matched: 1, filled: 0, verified: 0 },
        attachments: [nextDescriptor],
        safeAdvance: safeAdvance("Save and Continue", "b", nextDescriptor.binding.documentEpoch)
      }),
      greenResult({ safeAdvance: safeAdvance("Save and Continue", "c") }),
      greenResult({
        finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
      })
    ]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  const attachmentCalls = driver.calls.filter(([name]) => name === "attach");
  assert.equal(attachmentCalls.length, 2);
  assert.notEqual(attachmentCalls[0][2], attachmentCalls[1][2]);
});

test("rejects file-binding enrichment that changes file-control intent", async () => {
  const descriptor = {
    semanticKey: "resume",
    controlType: "file",
    label: "Upload resume",
    ariaLabel: "",
    question: "upload resume",
    name: "resume",
    id: "resume",
    accept: ".pdf",
    multiple: false,
    binding: { documentEpoch: "e".repeat(32), nodeToken: "n".repeat(32) },
    required: true
  };
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("3"),
      signals: { activeStep: "Autofill with a Resume" }
    }],
    results: [greenResult({
      counts: { scanned: 1, matched: 1, filled: 0, verified: 0 },
      attachments: [descriptor]
    })],
    onEnrichFileBinding: enriched => ({ ...enriched, accept: "*/*", multiple: true })
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.exception, "FILE_BINDING_UNRESOLVED");
  assert.equal(driver.calls.some(([name]) => name === "attach"), false);
});

test("does not advance with residual fields, validation errors, unstable readback, or failed attachment", async () => {
  const cases = [
    greenResult({ residualRequired: [{ label: "Unknown", kind: "text", reason: "unmapped-required" }] }),
    greenResult({ validationMessages: [{ message: "Validation error", hidden: false }] }),
    greenResult({ counts: { scanned: 1, matched: 1, filled: 1, verified: 0 } }),
    greenResult({
      attachments: [{
        semanticKey: "resume",
        controlType: "file",
        label: "Upload resume",
        ariaLabel: "",
        question: "upload resume",
        name: "resume",
        id: "resume",
        binding: { documentEpoch: "e".repeat(32), nodeToken: "n".repeat(32) },
        required: true
      }]
    })
  ];

  for (let index = 0; index < cases.length; index += 1) {
    const driver = scriptedDriver({
      snapshots: [{ url: run.url, fingerprint: String(index + 2).repeat(64), signals: { activeStep: "My Information" } }],
      results: [cases[index]],
      onAttach: () => ({ kind: "resume", verified: false })
    });
    const result = await runUntilReview(run, driver);
    assert.equal(result.state, "exception");
    assert.deepEqual(driver.clicks, []);
  }
});

test("does not advance when a written non-file field did not read back", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("5"),
      signals: { activeStep: "My Information" }
    }],
    results: [greenResult({
      counts: { scanned: 1, matched: 1, filled: 1, verified: 0 },
      safeAdvance: safeAdvance()
    })]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.exception, "FIELD_READBACK_MISMATCH");
  assert.deepEqual(driver.clicks, []);
});

test("rejects malformed custom-control semantic keys with a stable exception", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("4"),
      signals: { activeStep: "Application Questions" }
    }],
    results: [greenResult({
      counts: { scanned: 0, matched: 0, filled: 0, verified: 0 },
      customControls: [{ semanticKey: null, verified: false }]
    })]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.exception, "CUSTOM_CONTROL_ANSWER_UNRESOLVED");
  assert.deepEqual(driver.clicks, []);
});

test("hidden validation templates do not block an otherwise verified review", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("7"),
      signals: { activeStep: "Review" }
    }],
    results: [greenResult({
      validationMessages: [{ message: "Validation error", hidden: true }],
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })]
  });
  assert.equal((await runUntilReview(run, driver)).state, "ready_for_user_submit");
});

test("bounds repeated page fingerprints instead of looping forever", async () => {
  const repeated = {
    url: run.url,
    fingerprint: fingerprint("9"),
    signals: { activeStep: "Application Questions" }
  };
  const driver = scriptedDriver({
    snapshots: [repeated, repeated, repeated, repeated],
    results: [
      greenResult({ safeAdvance: safeAdvance("Continue") }),
      greenResult({ safeAdvance: safeAdvance("Continue") }),
      greenResult({ safeAdvance: safeAdvance("Continue") }),
      greenResult({ safeAdvance: safeAdvance("Continue") })
    ]
  });

  const result = await runUntilReview(run, driver, { maxSameFingerprint: 2 });
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "PAGE_REPEAT_LIMIT");
  assert.equal(driver.clicks.length, 2);
});

test("rejects Workday stage regression and unsafe driver surfaces", async () => {
  const driver = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("7"), signals: { activeStep: "My Experience" } },
      { url: run.url, fingerprint: fingerprint("8"), signals: { activeStep: "My Information" } }
    ],
    results: [
      greenResult({ safeAdvance: safeAdvance("Continue") }),
      greenResult()
    ]
  });
  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "WORKDAY_STAGE_REGRESSION");
  assert.deepEqual(driver.clicks, ["safe-next"]);

  await assert.rejects(
    runUntilReview(run, { snapshot() {} }),
    /INVALID_PAGE_DRIVER/
  );
});

test("never advances a driver-supplied action whose combined label contains final intent", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("6"),
      signals: { activeStep: "Application Questions" }
    }],
    results: [greenResult({
      safeAdvance: safeAdvance("Continue | Submit application")
    })]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "INVALID_SAFE_ACTION");
  assert.deepEqual(driver.clicks, []);
});

test("never advances unobserved navigation wording", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("6"),
      signals: { activeStep: "Application Questions" }
    }],
    results: [greenResult({ safeAdvance: safeAdvance("Review and Continue") })]
  });
  const result = await runUntilReview(run, driver);
  assert.equal(result.exception, "INVALID_SAFE_ACTION");
  assert.deepEqual(driver.clicks, []);
});

test("Workday accepts final Submit only on the verified review stage", async () => {
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("6"),
      signals: { activeStep: "Application Questions" }
    }],
    results: [greenResult({
      finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] }
    })]
  });
  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "UNEXPECTED_FINAL_ACTION");
  assert.equal(driver.calls.some(([name]) => name === "readyForReview"), false);
});

test("a claimed preverified custom control needs a matching readback receipt", async () => {
  const custom = {
    semanticKey: "education.fullTimeEnrollment",
    role: "combobox",
    label: "Are you enrolled full time?",
    ariaLabel: "Are you enrolled full time?",
    dataAutomationId: "question-full-time",
    locatorMatchCount: 1,
    options: ["No", "Yes"],
    preferred: ["Yes"],
    verified: true,
    receipt: null
  };
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("5"),
      signals: { activeStep: "Application Questions" }
    }],
    results: [greenResult({
      counts: { scanned: 1, matched: 0, filled: 0, verified: 0 },
      customControls: [custom],
      residualRequired: [{ label: custom.label, kind: "combobox", reason: "unsupported-control" }]
    })]
  });

  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "CUSTOM_CONTROL_READBACK_INVALID");
  assert.equal(driver.calls.some(([name]) => name === "advance"), false);
  assert.equal(driver.calls.some(([name]) => name === "commitCustom"), false);
});

test("derives custom-control choices from the bound answer plan, never page input", async () => {
  const custom = {
    semanticKey: "education.fullTimeEnrollment",
    role: "combobox",
    label: "Are you enrolled full time?",
    ariaLabel: "Are you enrolled full time?",
    dataAutomationId: "question-full-time",
    locatorMatchCount: 1,
    options: ["No", "Yes"],
    preferred: ["Yes"],
    verified: false
  };
  let committed;
  const driver = scriptedDriver({
    snapshots: [{
      url: run.url,
      fingerprint: fingerprint("2"),
      signals: { activeStep: "Application Questions" }
    }],
    results: [greenResult({
      counts: { scanned: 1, matched: 0, filled: 0, verified: 0 },
      customControls: [custom],
      residualRequired: [{ label: custom.label, kind: "combobox", reason: "unsupported-control" }]
    })],
    plan: {
      track: "edu",
      identityEmailSha256: run.identityEmailSha256,
      answers: {
        identity: { track: "edu" },
        education: { fullTimeEnrollment: { value: "No" } }
      },
      resume: {
        path: "/tmp/Synthetic Resume.pdf",
        label: "Synthetic Resume.pdf",
        sha256: "a".repeat(64),
        sizeBytes: 1024,
        pageCount: 1,
        graduationYear: 2028,
        identity: { track: "edu", emailSha256: run.identityEmailSha256 }
      }
    },
    onCommitCustom(request) {
      committed = request;
      return {
        committed: true,
        verified: true,
        semanticKey: request.semanticKey,
        role: request.role,
        locator: request.locator,
        optionPath: request.optionPath
      };
    }
  });

  await runUntilReview(run, driver);
  assert.deepEqual(committed.optionPath, ["No"]);
});

test("prepares an account once, rescans, and refuses a repeated account stage", async () => {
  const first = {
    url: run.url,
    fingerprint: fingerprint("3"),
    signals: { activeStep: "Create Account" }
  };
  const driver = scriptedDriver({ snapshots: [first, first], results: [] });

  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "ACCOUNT_STAGE_STALLED");
  assert.equal(result.rescans, 1);
  assert.equal(driver.calls.filter(([name]) => name === "prepareAccount").length, 1);
  assert.equal(driver.calls.some(([name]) => name === "preparePlan"), false);
});

test("account readiness is bound to the selected identity and employer", async () => {
  const account = {
    url: run.url,
    fingerprint: fingerprint("3"),
    signals: { activeStep: "Create Account" }
  };
  for (const receipt of [
    { verified: true, mode: "created", track: "personal", employerHost: run.employerHost, applicationHost: run.employerHost, emailSha256: run.identityEmailSha256 },
    { verified: true, mode: "created", track: run.track, employerHost: "other.example", applicationHost: run.employerHost, emailSha256: run.identityEmailSha256 },
    { verified: true, mode: "created", track: run.track, employerHost: run.employerHost, applicationHost: run.employerHost, emailSha256: "c".repeat(64) }
  ]) {
    const driver = scriptedDriver({
      snapshots: [account],
      results: [],
      onPrepareAccount: () => receipt
    });
    const result = await runUntilReview(run, driver);
    assert.equal(result.state, "exception");
    assert.equal(result.exception, "ACCOUNT_NOT_VERIFIED");
  }
});

test("a guest or authenticated page must prove the selected identity context", async () => {
  const page = {
    url: run.url,
    fingerprint: fingerprint("4"),
    signals: { activeStep: "Application Questions" }
  };
  const driver = scriptedDriver({
    snapshots: [page],
    results: [greenResult()],
    onVerifyIdentity: () => ({
      verified: true,
      mode: "authenticated",
      track: "personal",
      employerHost: run.employerHost,
      applicationHost: run.employerHost,
      emailSha256: run.identityEmailSha256
    })
  });
  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "ACCOUNT_NOT_VERIFIED");
  assert.equal(driver.calls.some(([name]) => name === "preparePlan"), false);
});

test("requires an atomic bound navigation receipt for the scanned page", async () => {
  for (const badReceipt of [
    { navigated: true },
    { navigated: true, bindingVerified: true, fromFingerprint: fingerprint("0"), documentEpoch: "e".repeat(32), nodeToken: "s".repeat(32) },
    { navigated: true, bindingVerified: true, fromFingerprint: fingerprint("4"), documentEpoch: "e".repeat(32), nodeToken: "x".repeat(32) }
  ]) {
    const driver = scriptedDriver({
      snapshots: [{
        url: run.url,
        fingerprint: fingerprint("4"),
        signals: { activeStep: "Application Questions" }
      }],
      results: [greenResult({ safeAdvance: safeAdvance("Continue") })],
      onAdvance: () => badReceipt
    });

    const result = await runUntilReview(run, driver);
    assert.equal(result.state, "exception");
    assert.equal(result.exception, "SAFE_ADVANCE_BINDING_FAILED");
  }
});

test("rejects duplicate attachment intent and receipts that do not match the prepared file", async () => {
  const descriptor = {
    semanticKey: "resume",
    controlType: "file",
    label: "Upload resume",
    ariaLabel: "",
    question: "upload resume",
    name: "resume",
    id: "resume",
    binding: { documentEpoch: "e".repeat(32), nodeToken: "n".repeat(32) },
    required: true
  };
  const snapshot = {
    url: run.url,
    fingerprint: fingerprint("5"),
    signals: { activeStep: "Autofill with a Resume" }
  };

  const duplicate = scriptedDriver({
    snapshots: [snapshot],
    results: [greenResult({ attachments: [descriptor, { ...descriptor, binding: {
      documentEpoch: "e".repeat(32), nodeToken: "o".repeat(32)
    } }] })]
  });
  assert.equal((await runUntilReview(run, duplicate)).exception, "INVALID_FILL_RESULT");
  assert.equal(duplicate.calls.some(([name]) => name === "attach"), false);

  const mismatch = scriptedDriver({
    snapshots: [snapshot],
    results: [greenResult({ attachments: [descriptor] })],
    onAttach: () => ({
      kind: "resume",
      basename: "Wrong.pdf",
      sha256: "c".repeat(64),
      sizeBytes: 1024,
      count: 1,
      verified: true
    })
  });
  assert.equal((await runUntilReview(run, mismatch)).exception, "ATTACHMENT_NOT_VERIFIED");
});

function actionDocument(text, ariaLabel = "") {
  const attributes = new Map();
  const epoch = new Map();
  let clicks = 0;
  const action = {
    tagName: "BUTTON", innerText: text, textContent: text, disabled: false,
    isConnected: true, hidden: false, readOnly: false,
    getAttribute: name => attributes.get(name) ?? (name === "aria-label" ? ariaLabel || null : null),
    setAttribute: (name, value) => attributes.set(name, String(value)),
    closest: () => null, matches: () => false, getClientRects: () => [{ width: 100, height: 20 }],
    click() { clicks += 1; }
  };
  const root = {
    contains: node => node === action,
    defaultView: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    documentElement: {
      getAttribute: name => epoch.get(name) ?? null,
      setAttribute: (name, value) => epoch.set(name, String(value))
    },
    querySelectorAll: () => [action]
  };
  action.ownerDocument = root;
  return { root, get clicks() { return clicks; } };
}

test("a job-description heading cannot turn a final Apply into a launch", async () => {
  for (const signals of [
    { heading: "Job Description", applicationForm: true },
    { heading: "Job Description" },
    { heading: "Job Description", activeStep: "Review", applicationForm: false }
  ]) {
    const page = actionDocument("Apply");
    const input = { ...run, employerHost: "jobs.lever.co", url: "https://jobs.lever.co/synthetic/apply" };
    const driver = scriptedDriver({
      snapshots: [{ url: input.url, fingerprint: fingerprint("a"), signals,
        applicationLaunch: findApplicationLaunch(page.root), finalSubmit: inspectFinalSubmit(page.root) }],
      results: [greenResult({ finalSubmit: inspectFinalSubmit(page.root) })],
      onLaunchApplication(action) { activateApplicationLaunch(action, page.root); return { destinationUrl: input.url }; }
    });
    await runUntilReview(input, driver, { maxRounds: 1 });
    assert.equal(page.clicks, 0);
  }
});

test("checks the selected identity again on every document before filling", async () => {
  const driver = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Information" } },
      { url: run.url, fingerprint: fingerprint("b"), documentEpoch: "f".repeat(32), signals: { activeStep: "Review" } }
    ],
    results: [greenResult({ safeAdvance: safeAdvance() }), greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1 } })],
    onVerifyIdentity({ snapshot }, index) { return {
      verified: true, mode: "authenticated", track: index ? "personal" : "edu",
      employerHost: run.employerHost, applicationHost: run.employerHost, emailSha256: run.identityEmailSha256,
      fingerprint: snapshot.fingerprint, documentEpoch: snapshot.documentEpoch
    }; }
  });
  const output = await runUntilReview(run, driver);
  assert.equal(output.exception, "ACCOUNT_NOT_VERIFIED");
  assert.equal(driver.calls.filter(([name]) => name === "fill").length, 1);
});

const attachmentFixture = () => ({ semanticKey: "resume", controlType: "file", label: "Upload resume",
  binding: { documentEpoch: "e".repeat(32), nodeToken: "n".repeat(32) } });

test("rescans attachment-induced required fields before navigating", async () => {
  const results = [greenResult({ counts: { scanned: 1, matched: 1, filled: 0, verified: 0 },
    attachments: [attachmentFixture()], safeAdvance: safeAdvance() })];
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Resume Import" } }], results,
    onAttach() { results[0] = greenResult({ residualRequired: [{ reason: "unmapped-required" }], safeAdvance: safeAdvance() }); }
  });
  const output = await runUntilReview(run, driver);
  assert.equal(output.exception, "REQUIRED_FIELDS_UNRESOLVED");
  assert.equal(driver.clicks.length, 0);
  assert.equal(driver.calls.filter(([name]) => name === "snapshot").length, 2);
});

test("requires selected-resume proof even when no file input is visible", async () => {
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Review" } }],
    results: [greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1 } })]
  });
  delete driver.verifyExistingAttachment;
  const output = await runUntilReview(run, driver);
  assert.equal(output.exception, "RESUME_NOT_VERIFIED");
  assert.equal(driver.calls.some(([name]) => name === "readyForReview"), false);
});

test("attachment uncertainty survives the orchestration exception boundary", async () => {
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Resume Import" } }],
    results: [greenResult({ counts: { scanned: 1, matched: 1, filled: 0, verified: 0 }, attachments: [attachmentFixture()] })],
    onAttach() { throw Object.assign(new Error("redacted"), { code: "FILE_BINDING_CHANGED", uncertain: true }); }
  });
  const output = await runUntilReview(run, driver);
  assert.equal(output.exception, "FILE_BINDING_CHANGED");
  assert.equal(output.uncertain, true);
  assert.equal(driver.clicks.length, 0);
});

test("accepts combined safe signals from the actual Task10 descriptor", async () => {
  const page = actionDocument("Save and Continue", "Continue");
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Information" } }],
    results: [greenResult({ safeAdvance: findSafeAdvance(page.root) })]
  });
  await runUntilReview(run, driver, { maxRounds: 1 });
  assert.equal(driver.clicks.length, 1);
});

test("existing resume receipts must match the selected file, run, and current document", async () => {
  for (const bad of [
    { sha256: "c".repeat(64) }, { runId: "another-run" }, { track: "personal" },
    { fingerprint: fingerprint("b") }, { documentEpoch: "f".repeat(32) }, { verified: false }, { count: 2 }
  ]) {
    const driver = scriptedDriver({
      snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Review" } }],
      results: [greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1 } })],
      onExistingResume(expected, { snapshot }) { return { ...expected, count: 1, verified: true,
        runId: run.runId, track: run.track, fingerprint: snapshot.fingerprint,
        documentEpoch: snapshot.documentEpoch, ...bad }; }
    });
    assert.equal((await runUntilReview(run, driver)).exception, "RESUME_NOT_VERIFIED");
    assert.equal(driver.calls.some(([name]) => name === "fill"), false);
  }
});

test("identity evidence from another document cannot authorize a current fill", async () => {
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Information" } }],
    results: [greenResult({ safeAdvance: safeAdvance() })],
    onVerifyIdentity() { return { verified: true, mode: "guest", track: run.track,
      employerHost: run.employerHost, applicationHost: run.employerHost, emailSha256: run.identityEmailSha256,
      fingerprint: fingerprint("a"), documentEpoch: "f".repeat(32) }; }
  });
  assert.equal((await runUntilReview(run, driver)).exception, "ACCOUNT_NOT_VERIFIED");
  assert.equal(driver.calls.some(([name]) => name === "fill"), false);
});

test("parser mutation is rescanned before any navigation", async () => {
  let mutated = false;
  const results = [greenResult({ safeAdvance: safeAdvance() })];
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Experience" } }], results,
    onParsedProfile(profile, { resume, snapshot }) {
      const changed = !mutated;
      mutated = true;
      results[0] = greenResult({ residualRequired: [{ reason: "unmapped-required" }], safeAdvance: safeAdvance() });
      return { verified: true, resumeSha256: resume.sha256, fingerprint: snapshot.fingerprint,
        diff: { missing: 0, conflicting: 0, extra: 0 }, mutated: changed };
    }
  });
  const output = await runUntilReview(run, driver);
  assert.equal(output.exception, "REQUIRED_FIELDS_UNRESOLVED");
  assert.equal(driver.clicks.length, 0);
  assert.equal(driver.calls.filter(([name]) => name === "snapshot").length, 3);
});

test("a post-upload fingerprint change triggers readback rather than another set", async () => {
  const snapshots = [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Resume Import" } }];
  const driver = scriptedDriver({ snapshots,
    results: [greenResult({ counts: { scanned: 1, matched: 1, filled: 0, verified: 0 },
      attachments: [attachmentFixture()], safeAdvance: safeAdvance() })],
    onAttach() { snapshots[0] = { ...snapshots[0], fingerprint: fingerprint("b") }; }
  });
  await runUntilReview(run, driver, { maxRounds: 2 });
  assert.equal(driver.calls.filter(([name]) => name === "attach").length, 1);
  assert.equal(driver.calls.filter(([name]) => name === "verifyExistingAttachment").length, 1);
  assert.equal(driver.clicks.length, 1);
});

test("an unambiguous job posting accepts combined launch signals from Task10", async () => {
  const page = actionDocument("Apply Now", "Apply");
  const input = { ...run, employerHost: "jobs.lever.co", url: "https://jobs.lever.co/synthetic/1" };
  const driver = scriptedDriver({
    snapshots: [{ url: input.url, fingerprint: fingerprint("a"), signals: { heading: "Job Description", applicationForm: false },
      applicationLaunch: findApplicationLaunch(page.root), finalSubmit: inspectFinalSubmit(page.root) },
    { url: input.url, fingerprint: fingerprint("b"), signals: { heading: "Review" } }],
    results: [undefined, greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1 } })],
    onLaunchApplication(action) { activateApplicationLaunch(action, page.root); }
  });
  assert.equal((await runUntilReview(input, driver)).state, "ready_for_user_submit");
  assert.equal(page.clicks, 1);
});

test("conflicting final-action evidence defeats otherwise valid job-posting launch context", async () => {
  for (const override of [{ enabledCount: 0 }, { count: 2 }, { labels: ["Submit"] }]) {
    const page = actionDocument("Apply");
    const input = { ...run, employerHost: "jobs.lever.co", url: "https://jobs.lever.co/synthetic/1" };
    const driver = scriptedDriver({
      snapshots: [{ url: input.url, fingerprint: fingerprint("a"), signals: { heading: "Job Description", applicationForm: false },
        applicationLaunch: findApplicationLaunch(page.root), finalSubmit: { ...inspectFinalSubmit(page.root), ...override } }],
      results: [],
      onLaunchApplication(action) { activateApplicationLaunch(action, page.root); return { destinationUrl: input.url }; }
    });
    await runUntilReview(input, driver, { maxRounds: 1 });
    assert.equal(page.clicks, 0);
  }
});


test("a launch from another document is rejected before the actual click guard", async () => {
  const page = actionDocument("Apply");
  const input = { ...run, employerHost: "jobs.lever.co", url: "https://jobs.lever.co/synthetic/apply" };
  const driver = scriptedDriver({
    snapshots: [{ url: input.url, documentEpoch: "z".repeat(32), fingerprint: fingerprint("a"),
      signals: { pageKind: "Job Posting", applicationForm: false },
      applicationLaunch: findApplicationLaunch(page.root), finalSubmit: inspectFinalSubmit(page.root) }],
    results: [],
    onLaunchApplication(action) { activateApplicationLaunch(action, page.root); return { destinationUrl: input.url }; }
  });
  const output = await runUntilReview(input, driver, { maxRounds: 1 });
  assert.equal(page.clicks, 0);
  assert.equal(driver.calls.some(([name]) => name === "launchApplication"), false);
  assert.equal(output.exception, "ACTION_DOCUMENT_MISMATCH");
});

test("another document's safe action never reaches advance", async () => {
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, documentEpoch: "z".repeat(32), fingerprint: fingerprint("a"), signals: { activeStep: "Application Questions" } }],
    results: [greenResult({ safeAdvance: safeAdvance() })]
  });
  const output = await runUntilReview(run, driver, { maxRounds: 1 });
  assert.equal(driver.clicks.length, 0);
  assert.equal(output.exception, "ACTION_DOCUMENT_MISMATCH");
});

test("another document's file descriptor never reaches enrichment or attachment", async () => {
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, documentEpoch: "z".repeat(32), fingerprint: fingerprint("a"), signals: { activeStep: "Resume Import" } }],
    results: [greenResult({ counts: { scanned: 1, matched: 1, filled: 0, verified: 0 }, attachments: [attachmentFixture()] })]
  });
  const output = await runUntilReview(run, driver, { maxRounds: 1 });
  assert.equal(driver.calls.some(([name]) => ["enrichFileBinding", "attach"].includes(name)), false);
  assert.equal(output.exception, "FILE_DOCUMENT_MISMATCH");
});

test("real content rescans reuse attachment proof and only read back the same live file node", async () => {
  const page = actionDocument("Upload resume");
  const file = page.root.querySelectorAll()[0];
  Object.assign(file, { tagName: "INPUT", type: "file", required: true, name: "resume", labels: [{ textContent: "Upload resume" }] });
  page.root.querySelectorAll = selector => selector.includes("[aria-invalid=") ? [] : [file];
  const driver = scriptedDriver({ snapshots: [], results: [] });
  const tokens = [];
  driver.snapshot = async () => ({ url: run.url, documentEpoch: documentEpoch(page.root),
    fingerprint: fingerprint("a"), signals: { activeStep: "Resume Import" } });
  driver.fill = async ({ plan }) => {
    const result = await scanAndFill(plan, page.root);
    tokens.push(result.attachments[0].binding.nodeToken);
    return result;
  };
  const output = await runUntilReview(run, driver, { maxRounds: 4, stallPollMs: 0 });
  assert.equal(driver.calls.filter(([name]) => name === "attach").length, 1);
  // One proof read-back per rescan: the first pass plus the eight stall re-looks.
  assert.equal(driver.calls.filter(([name]) => name === "verifyExistingAttachment").length, 9);
  assert.equal(new Set(tokens).size, 1);
  assert.equal(output.rounds, 2);
  assert.equal(output.exception, "PAGE_STALLED");
});


test("navigation rechecks the approved document after durable page recording", async () => {
  const action = safeAdvance();
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Information" } }],
    results: [greenResult({ safeAdvance: action })],
    onRecord(summary) { action.binding.documentEpoch = "z".repeat(32); return { ...summary, recorded: true }; }
  });
  const output = await runUntilReview(run, driver, { maxRounds: 1 });
  assert.equal(driver.clicks.length, 0);
  assert.equal(output.exception, "ACTION_DOCUMENT_MISMATCH");
});

test("file enrichment cannot move a descriptor into another document before attachment", async () => {
  const descriptor = attachmentFixture();
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Resume Import" } }],
    results: [greenResult({ counts: { scanned: 1, matched: 1, filled: 0, verified: 0 }, attachments: [descriptor] })],
    onEnrichFileBinding(enriched, original) {
      original.binding.documentEpoch = "z".repeat(32);
      enriched.binding.documentEpoch = "z".repeat(32);
      return enriched;
    }
  });
  const output = await runUntilReview(run, driver, { maxRounds: 1 });
  assert.equal(driver.calls.some(([name]) => name === "attach"), false);
  assert.equal(output.exception, "FILE_DOCUMENT_MISMATCH");
});


test("the approved snapshot cannot be retargeted while recording a page", async () => {
  const action = safeAdvance();
  let approved;
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Information" } }],
    results: [greenResult({ safeAdvance: action })],
    onVerifyIdentity(context) { approved = context.snapshot; },
    onRecord(summary) {
      approved.documentEpoch = "z".repeat(32);
      action.binding.documentEpoch = "z".repeat(32);
      return { ...summary, recorded: true };
    }
  });
  const output = await runUntilReview(run, driver, { maxRounds: 1 });
  assert.equal(driver.clicks.length, 0);
  assert.equal(output.state, "exception");
});

test("Workday's 'Something went wrong, refresh' page is reloaded instead of stopping the run", { skip: missingLive("workday-gilead-posting.json", "workday-gilead-start-dialog.json") }, async () => {
  const pages = await liveWorkdayLaunchPages();
  const driver = scriptedDriver({
    snapshots: [pages.posting],
    results: []
  });
  let snaps = 0;
  let reloads = 0;
  const original = driver.snapshot;
  driver.reloadPage = async () => { reloads += 1; return { reloaded: true }; };
  driver.snapshot = async (...args) => {
    snaps += 1;
    const page = await original(...args);
    return { ...page, signals: { ...page.signals, siteError: true } };
  };
  const result = await runUntilReview(pages.run, driver);
  assert.equal(reloads, 2);
  assert.equal(result.state, "exception");
  assert.equal(result.exception, "SITE_ERROR_PAGE");
});

test("a step that changes under the fill is re-snapshotted instead of stopping the run", async () => {
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }],
    results: [greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })]
  });
  let fills = 0;
  const original = driver.fill;
  driver.fill = async (...args) => {
    fills += 1;
    if (fills <= 2) throw Object.assign(new Error("PAGE_BINDING_LOST"), { code: "PAGE_BINDING_LOST" });
    return original(...args);
  };
  const result = await runUntilReview(run, driver, { stallPollMs: 0 });
  // Two thrown fills were retried; the page then filled normally (Review fills twice).
  assert.ok(fills >= 3);
  assert.notEqual(result.exception, "PAGE_BINDING_LOST");
});

test("an empty fill result from a re-rendering step is retried", async () => {
  const driver = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }],
    results: [greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })]
  });
  let fills = 0;
  const original = driver.fill;
  driver.fill = async (...args) => { fills += 1; return fills === 1 ? undefined : original(...args); };
  const result = await runUntilReview(run, driver, { stallPollMs: 0 });
  assert.ok(fills >= 2);
  assert.notEqual(result.exception, "INVALID_FILL_RESULT");
});

test("a frozen driver is accepted and a thrown code names the driver call", async () => {
  const base = scriptedDriver({ snapshots: [{ url: run.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }], results: [] });
  base.fill = async () => { throw Object.assign(new Error("X"), { code: "CUSTOM_STOP" }); };
  const result = await runUntilReview(run, Object.freeze({ ...base }), { stallPollMs: 0 });
  assert.equal(result.exception, "CUSTOM_STOP");
  assert.match(result.exceptionDetail ?? result.detail ?? "", /at=fill/);
});

test("adding six work-history rows (one pass each) converges in one run", async () => {
  const green = greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } });
  const adding = greenResult({ rescanRequired: true, sectionsChanged: true,
    residualRequired: [{ label: "Job Title*", kind: "text", reason: "unmapped-required", question: "Job Title", options: [] }] });
  const driver = scriptedDriver({ snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "Review" } }], results: [green] });
  let fillCount = 0;
  driver.fill = async () => (fillCount++ < 6 ? adding : green);
  const result = await runUntilReview(run, driver);
  assert.equal(result.state, "ready_for_user_submit");
  assert.ok(fillCount >= 7);
});

test("a Save and Continue that times out (Workday network error) is retried, twice at most", async () => {
  let attempts = 0;
  const flaky = scriptedDriver({
    snapshots: [
      { url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Experience" } },
      { url: run.url, fingerprint: fingerprint("b"), signals: { activeStep: "Review" } }
    ],
    results: [greenResult({ safeAdvance: safeAdvance() }), greenResult({ finalSubmit: { kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Submit"] } })],
    onAdvance() {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("NAVIGATION_TIMEOUT"), { code: "NAVIGATION_TIMEOUT" });
      return undefined;
    }
  });
  assert.equal((await runUntilReview(run, flaky)).state, "ready_for_user_submit");
  assert.equal(attempts, 2);

  let tries = 0;
  const stuck = scriptedDriver({
    snapshots: [{ url: run.url, fingerprint: fingerprint("a"), signals: { activeStep: "My Experience" } }],
    results: [greenResult({ safeAdvance: safeAdvance() })],
    onAdvance() { tries += 1; throw Object.assign(new Error("NAVIGATION_TIMEOUT"), { code: "NAVIGATION_TIMEOUT" }); }
  });
  const stopped = await runUntilReview(run, stuck);
  assert.equal(stopped.state, "exception");
  assert.equal(stopped.exception, "NAVIGATION_TIMEOUT");
  assert.equal(tries, 3, "first attempt plus two retries, then the timeout stops the run");
});
