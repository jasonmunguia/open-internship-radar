import assert from "node:assert/strict";
import test from "node:test";

import { reviewView, selectReviewReport } from "../../extension/review.js";

const report = Object.freeze({
  storageKey: "applicationReviewReports",
  version: 1,
  runId: "run-1",
  state: "ready_for_user_submit",
  identityTrack: "EDU",
  job: { employer: "Example", title: "Business Intern", requisition: "REQ-1", url: "https://careers.example/job/REQ-1" },
  adapter: "workday",
  stage: "review",
  rounds: 8,
  resume: { file: "BA_edu_2028.pdf", sha256: "a".repeat(64), graduationYear: 2028, verified: true },
  transcript: null,
  verifiedFields: ["identity.email", "major"],
  residuals: [],
  finalAction: { present: true, enabled: true, clickCount: 0 },
  createdAt: 1234
});

test("review page selects exactly one run-bound report and exposes no submit actuator", () => {
  assert.equal(selectReviewReport([report], "run-1"), report);
  assert.throws(() => selectReviewReport([report, report], "run-1"), /review/i);
  assert.throws(() => selectReviewReport([{ ...report, state: "submitted" }], "run-1"), /review/i);
  const view = reviewView(report);
  assert.equal(view.identity, "EDU");
  assert.equal(view.resume, "BA_edu_2028.pdf · 2028 · aaaaaaaa");
  assert.equal(view.transcript, "Not requested by this application");
  assert.equal(view.finalAction, "Enabled and untouched (0 clicks)");
  assert.deepEqual(view.fields, ["identity.email", "major"]);
  assert.equal(Object.values(view).some(value => typeof value === "string" && /password/i.test(value)), false);
});

test("review page lists the tailored resume's SHIP bullets, gaps and gate exit codes", () => {
  const view = reviewView({ ...report, tailoring: { standingFallback: false, ship: ["GTM-GLBX-1", "PM-ACME-2"], gaps: [["R1", "SQL: skills line only"]],
    gates: { pages: 1, checkFill: 0, checkSelect: 0 }, rounds: 1, folder: "2026-10-02-x" } });
  assert.equal(view.tailoringShip, "GTM-GLBX-1, PM-ACME-2");
  assert.equal(view.tailoringGaps, "R1: SQL: skills line only");
  assert.equal(view.tailoringGates, "1 page · check_fill exit 0 · check_select exit 0 · 1 fix round(s)");
  assert.match(reviewView(report).tailoringShip, /^STANDING FALLBACK - not tailored/);
});

test("review page marks drafted answers as drafts and lists unanswered pre-fetched questions", () => {
  const questions = { ats: "ashby", status: "ok", reason: "", items: [
    { label: "Why do you want to work at Notion?", source: "drafted", required: true, answer: "Because.", reason: "" },
    { label: "School", source: "policy", required: true, answer: "ESU", reason: "" },
    { label: "Pronouns", source: "unanswered", required: true, answer: "", reason: "no bank or policy answer" }
  ] };
  const view = reviewView({ ...report, questions });
  assert.equal(view.questions.summary, "3 from ashby: 1 bank/policy, 1 drafted, 1 unanswered");
  assert.deepEqual(view.questions.items.map(item => item.text), [
    "[DRAFTED - review before submitting] (required) Why do you want to work at Notion? -> Because.",
    "[POLICY] (required) School -> ESU",
    "[UNANSWERED - needs you] (required) Pronouns (no bank or policy answer)"
  ]);
  assert.equal(reviewView({ ...report, questions: { ats: "workday", status: "unsupported", reason: "questions: unknown", items: [] } }).questions.summary, "questions: unknown (workday: questions: unknown)");
  assert.equal(reviewView(report).questions.summary, "No pre-fetched questions for this run");
});

test("review page renders single-page ATS reports reviewed on the application page, not Workday ones", () => {
  assert.equal(reviewView({ ...report, adapter: "ashby", stage: "application" }).adapter, "ashby");
  assert.throws(() => reviewView({ ...report, adapter: "workday", stage: "application" }), /review/i);
});
