import assert from "node:assert/strict";
import test from "node:test";

import {
  detectAdapter,
  detectStage
} from "../../extension/orchestrator.js";
import {
  buildWorkdayCustomCommit,
  detectWorkdayStage,
  verifyWorkdayCustomCommit
} from "../../extension/adapters/workday.js";
import { existsSync } from "node:fs";

// Captured live pages are private and absent from the public copy: those tests skip there.
const missingLive = (...names) => names.some(name => !existsSync(new URL(`../fixtures/live/${name}`, import.meta.url))) && "captured live page not present";

test("detects supported ATS hosts and rejects suffix-spoofed hosts", () => {
  assert.equal(detectAdapter("https://tenant.myworkdayjobs.com/job/1", {}), "workday");
  assert.equal(detectAdapter("https://careers.example.test/job/1", { dataAutomationId: true }), "workday");
  assert.equal(detectAdapter("https://boards.greenhouse.io/example/jobs/1", {}), "greenhouse");
  assert.equal(detectAdapter("https://jobs.lever.co/example/1", {}), "lever");
  assert.equal(detectAdapter("https://jobs.ashbyhq.com/example/1", {}), "ashby");
  assert.equal(detectAdapter("https://jobs.smartrecruiters.com/Example/1", {}), "smartrecruiters");
  assert.equal(detectAdapter("https://evilmyworkdayjobs.com/job/1", {}), "generic");
  assert.throws(() => detectAdapter("javascript:alert(1)", {}), /INVALID_APPLICATION_URL/);
});

test("recognizes every observed Workday stage from the active step only", () => {
  const stages = new Map([
    ["Job Posting", "landing"],
    ["Create Account", "account"],
    ["Verify Your Email", "account"],
    ["Autofill with a Resume", "resume_import"],
    ["My Information", "my_information"],
    ["My Experience", "my_experience"],
    ["Application Questions", "application_questions"],
    ["Voluntary Disclosures", "voluntary_disclosures"],
    ["Self Identify", "self_identify"],
    ["Review", "review"]
  ]);
  for (const [activeStep, expected] of stages) {
    assert.equal(detectWorkdayStage({ signals: { activeStep, applicationForm: false } }), expected);
    assert.equal(detectStage({
      url: "https://tenant.myworkdayjobs.com/apply",
      signals: { activeStep, applicationForm: false }
    }), expected);
  }
});

test("does not infer a Workday stage from inactive progress labels or Submit alone", () => {
  assert.equal(detectWorkdayStage({
    signals: {
      stepLabels: ["My Information", "My Experience", "Application Questions", "Review"]
    },
    finalSubmit: { present: true }
  }), "unknown");
  assert.equal(detectWorkdayStage({ signals: {}, finalSubmit: { present: true } }), "unknown");
});

test("non-Workday adapters expose only conservative primary stage signals", () => {
  const hosts = [
    "https://boards.greenhouse.io/example/jobs/1",
    "https://jobs.lever.co/example/1",
    "https://jobs.ashbyhq.com/example/1",
    "https://jobs.smartrecruiters.com/Example/1"
  ];
  for (const url of hosts) {
    assert.equal(detectStage({ url, signals: { pageKind: "Job Posting", applicationForm: false } }), "landing");
    assert.equal(detectStage({ url, signals: { heading: "Create Account" } }), "account");
    assert.equal(detectStage({ url, signals: { heading: "Email Verification" } }), "account");
    assert.equal(detectStage({ url, signals: { activeStep: "Upload Resume" } }), "resume_import");
    assert.equal(detectStage({ url, signals: { pageKind: "Review Application" } }), "review");
    assert.equal(detectStage({ url, signals: { applicationForm: true } }), "application");
    assert.equal(detectStage({
      url,
      signals: { heading: "Candidate privacy notice", stepLabels: ["Review Application"] }
    }), "unknown");
  }
});

test("landing classification requires affirmative absence of an application form and consistent primary signals", () => {
  for (const url of ["https://jobs.lever.co/example/1", "https://tenant.myworkdayjobs.com/job/1"]) {
    for (const signals of [
      { heading: "Job Description" }, { heading: "Job Description", applicationForm: true },
      { heading: "Job Description", activeStep: "Review", applicationForm: false }
    ]) assert.notEqual(detectStage({ url, signals }), "landing");
    assert.equal(detectStage({ url, signals: { heading: "Job Description", applicationForm: false } }), "landing");
  }
});

test("generic job postings may keep their role title as the visible heading", () => {
  const url = "https://jobs.gem.com/example/role";
  assert.equal(detectStage({
    url,
    signals: {
      heading: "Operations Internships - Fall 2026",
      pageKind: "Job Posting",
      applicationForm: false
    }
  }), "landing");
  assert.equal(detectStage({
    url,
    signals: {
      heading: "Operations Internships - Fall 2026",
      applicationForm: false
    }
  }), "unknown");
});

test("builds a custom-control request only from unique accessibility and automation evidence", () => {
  const descriptor = {
    semanticKey: "eligibility.fullTimeEnrollment",
    role: "combobox",
    label: "Are you enrolled full time?",
    ariaLabel: "Are you enrolled full time?",
    dataAutomationId: "question-full-time",
    locatorMatchCount: 1,
    options: ["No", "Yes"]
  };
  assert.deepEqual(buildWorkdayCustomCommit(descriptor, ["Yes"]), {
    semanticKey: "eligibility.fullTimeEnrollment",
    role: "combobox",
    locator: {
      accessibleName: "Are you enrolled full time?",
      dataAutomationId: "question-full-time"
    },
    optionPath: ["Yes"]
  });
  assert.throws(
    () => buildWorkdayCustomCommit({ ...descriptor, dataAutomationId: "" }, ["Yes"]),
    /WORKDAY_CUSTOM_CONTROL_UNRESOLVED/
  );
  assert.throws(
    () => buildWorkdayCustomCommit({ ...descriptor, locatorMatchCount: 2 }, ["Yes"]),
    /WORKDAY_CUSTOM_CONTROL_UNRESOLVED/
  );
  assert.throws(
    () => buildWorkdayCustomCommit({ ...descriptor, options: ["Yes", " yes "] }, ["Yes"]),
    /WORKDAY_CUSTOM_OPTION_AMBIGUOUS/
  );
});

test("supports exact hierarchical Workday choices and exact committed readback", () => {
  const descriptor = {
    semanticKey: "address.country",
    role: "listbox",
    label: "Country",
    ariaLabel: "Country",
    dataAutomationId: "country-selector",
    locatorMatchCount: 1,
    optionPaths: [
      ["North America", "Canada"],
      ["North America", "United States"]
    ]
  };
  const request = buildWorkdayCustomCommit(descriptor, [["North America", "United States"]]);
  assert.deepEqual(request.optionPath, ["North America", "United States"]);
  assert.deepEqual(
    buildWorkdayCustomCommit(descriptor, ["United States"]).optionPath,
    ["North America", "United States"]
  );
  assert.equal(verifyWorkdayCustomCommit({
    committed: true,
    verified: true,
    semanticKey: "address.country",
    role: "listbox",
    locator: request.locator,
    optionPath: ["North America", "United States"]
  }, request), true);
  assert.equal(verifyWorkdayCustomCommit({
    committed: true,
    verified: true,
    semanticKey: "address.country",
    role: "listbox",
    locator: request.locator,
    optionPath: ["United States"]
  }, request), false);

  assert.throws(() => buildWorkdayCustomCommit({
    ...descriptor,
    optionPaths: [
      ["North America", "Georgia"],
      ["Europe", "Georgia"]
    ]
  }, ["Georgia"]), /WORKDAY_CUSTOM_OPTION_AMBIGUOUS/);
});

test("a live Workday posting whose heading is the role title is a landing page", { skip: missingLive("workday-gilead-posting.json") }, async () => {
  const { default: posting } = await import("../fixtures/live/workday-gilead-posting.json", { with: { type: "json" } });
  assert.equal(detectAdapter(posting.url, posting.signals), "workday");
  assert.equal(detectStage(posting), "landing");
  assert.equal(detectWorkdayStage({
    signals: { ...posting.signals, dataAutomationIds: posting.signals.dataAutomationIds.filter(id => id !== "jobPostingPage") }
  }), "unknown");
});

test("the live Workday start dialog is a launch choice, not a landing page", { skip: missingLive("workday-gilead-start-dialog.json") }, async () => {
  const { default: dialog } = await import("../fixtures/live/workday-gilead-start-dialog.json", { with: { type: "json" } });
  assert.equal(detectStage(dialog), "launch_choice");
});

test("live Workday progress bar step names map to stages", { skip: missingLive("workday-gilead-create-account.json") }, async () => {
  const { default: account } = await import("../fixtures/live/workday-gilead-create-account.json", { with: { type: "json" } });
  assert.equal(detectStage(account), "account");
  for (const [activeStep, expected] of [
    ["Create Account/Sign In", "account"],
    ["Autofill with Resume", "resume_import"],
    ["My Information", "my_information"],
    ["My Experience", "my_experience"],
    ["Application Questions", "application_questions"],
    ["Voluntary Disclosures", "voluntary_disclosures"],
    ["Review", "review"]
  ]) assert.equal(detectWorkdayStage({ signals: { activeStep } }), expected);
});

test("a live Workday posting with visible search inputs is still a landing page", { skip: missingLive("workday-hp-posting.json") }, async () => {
  const { default: posting } = await import("../fixtures/live/workday-hp-posting.json", { with: { type: "json" } });
  assert.equal(posting.signals.applicationForm, true);
  assert.equal(detectStage(posting), "landing");
});

test("a live Workday start dialog without its container id is still a launch choice", { skip: missingLive("workday-hp-start-dialog.json") }, async () => {
  const { default: dialog } = await import("../fixtures/live/workday-hp-start-dialog.json", { with: { type: "json" } });
  assert.equal(detectStage(dialog), "launch_choice");
});

test("a bare Workday apply-flow shell is loading, not an unknown stage", () => {
  assert.equal(detectWorkdayStage({ signals: { heading: "EU Agency Contractor Job Site", activeStep: "", dataAutomationIds: ["header", "applyFlowPage", "jobTitleHeading", "progressBar", "footerContainer"] } }), "loading");
  assert.equal(detectWorkdayStage({ signals: { heading: "", activeStep: "", dataAutomationIds: ["applyFlowPage", "signInContent", "email", "password"] } }), "account");
});

test("Intel's Self Identify step (applyFlowSelfIdentifyPage) is self_identify, not an endless loading page", { skip: missingLive("workday-intel-self-identify-ids.json") }, async () => {
  const { default: page } = await import("../fixtures/live/workday-intel-self-identify-ids.json", { with: { type: "json" } });
  assert.equal(detectWorkdayStage({ url: page.url, signals: { activeStep: "Self Identify", dataAutomationId: true, dataAutomationIds: page.automationIds, applicationForm: true } }), "self_identify");
});
