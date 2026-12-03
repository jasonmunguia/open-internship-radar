import assert from "node:assert/strict";
import test from "node:test";

import { buildReviewReport, REVIEW_REPORTS_KEY } from "../../extension/review-model.js";

const hash = character => character.repeat(64);

test("review report exposes proof needed for manual review without answers or paths", () => {
  const report = buildReviewReport({
    run: { runId: "run-1", track: "edu" },
    job: { employer: "Example Corp", title: "Operations Intern", requisition: "REQ-42", url: "https://jobs.example/42" },
    plan: {
      answers: { identity: { email: "private@example.test" } },
      resume: { path: "/Users/example/private/BA.pdf", label: "BA.pdf", sha256: hash("a"), graduationYear: 2028 },
      transcript: { path: "/Users/example/private/Current Transcript.pdf", label: "Current Transcript.pdf", sha256: hash("b") }
    },
    result: {
      state: "ready_for_user_submit",
      adapter: "workday",
      stage: "review",
      rounds: 8,
      readbacks: [{ semanticKey: "education.major", verified: true }],
      attachments: [
        { semanticKey: "resume", verified: true },
        { semanticKey: "attachments.transcript", verified: true }
      ],
      finalSubmit: { present: true, count: 1, enabledCount: 1 }
    },
    verifiedFields: {
      "identity.email": true,
      "education.major": true
    },
    createdAt: 1_700_000_000_000
  });

  assert.equal(report.runId, "run-1");
  assert.equal(report.identityTrack, "EDU");
  assert.deepEqual(report.resume, { file: "BA.pdf", sha256: hash("a"), graduationYear: 2028, verified: true });
  assert.deepEqual(report.transcript, { file: "Current Transcript.pdf", sha256: hash("b"), verified: true });
  assert.deepEqual(report.finalAction, { present: true, enabled: true, clickCount: 0 });
  assert.deepEqual(report.verifiedFields, ["education.major", "identity.email"]);
  assert.equal(report.storageKey, REVIEW_REPORTS_KEY);
  assert.doesNotMatch(JSON.stringify(report), /private@example|\/Users\/|answers/);
  assert.equal(Object.isFrozen(report), true);
});

test("review report fails closed when required proof is absent or final click occurred", () => {
  const base = {
    run: { runId: "run-1", track: "personal" },
    job: { employer: "Example", title: "Intern", requisition: "1", url: "https://jobs.example/1" },
    plan: { resume: { label: "Resume.pdf", sha256: hash("a"), graduationYear: 2028 } },
    result: {
      state: "ready_for_user_submit", adapter: "generic", stage: "review", rounds: 2,
      readbacks: [], attachments: [{ semanticKey: "resume", verified: true }],
      finalSubmit: { present: true, count: 1, enabledCount: 1 }
    },
    verifiedFields: { "identity.email": true },
    createdAt: 1
  };
  assert.throws(() => buildReviewReport({ ...base, result: { ...base.result, state: "exception" } }), /INVALID_REVIEW_REPORT/);
  assert.throws(() => buildReviewReport({ ...base, clickCount: 1 }), /INVALID_REVIEW_REPORT/);
  assert.throws(() => buildReviewReport({ ...base, result: { ...base.result, attachments: [] } }), /INVALID_REVIEW_REPORT/);
});

test("an available transcript stays out of review evidence when the form never requested it", () => {
  const report = buildReviewReport({
    run: { runId: "run-2", track: "edu" },
    job: { employer: "Example", title: "Intern", requisition: "2", url: "https://jobs.example/2" },
    plan: {
      resume: { label: "Resume.pdf", sha256: hash("a"), graduationYear: 2028 },
      transcript: { label: "Current Transcript.pdf", sha256: hash("b") }
    },
    result: {
      state: "ready_for_user_submit", adapter: "generic", stage: "review", rounds: 2,
      attachments: [{ semanticKey: "resume", verified: true }],
      finalSubmit: { present: true, count: 1, enabledCount: 1 }
    },
    verifiedFields: { "identity.email": true },
    createdAt: 2
  });
  assert.equal(report.transcript, null);
});

test("review report shows the tailoring pipeline's SHIP list, gaps and gates, or flags a standing fallback", () => {
  const base = {
    run: { runId: "run-2", track: "edu" },
    job: { employer: "Example Corp", title: "GTM Intern", requisition: "REQ-7", url: "https://jobs.example/7" },
    result: { state: "ready_for_user_submit", adapter: "greenhouse", stage: "review", rounds: 2, readbacks: [],
      attachments: [{ semanticKey: "resume", verified: true }], finalSubmit: { present: true, count: 1, enabledCount: 1 } },
    verifiedFields: { "identity.email": true },
    createdAt: 1
  };
  const tailored = buildReviewReport({ ...base, plan: { resume: {
    path: "/Users/example/Resumes/applications/2026-10-02-x/Alex_Applicant_Acme_Analyst_Resume.pdf", label: "Alex_Applicant_Acme_Analyst_Resume.pdf", sha256: hash("c"), graduationYear: 2028,
    tailoring: { applied: true, pipeline: "resume-delivery-rule-7", ship: ["GTM-GLBX-1", "PM-ACME-2"], gaps: { R1: "SQL: skills line only" },
      gates: { pages: 1, check_fill: 0, check_select: 0 }, rounds: 1, directory: "/Users/example/Resumes/applications/2026-10-02-x" }
  } } });
  assert.deepEqual(tailored.tailoring.ship, ["GTM-GLBX-1", "PM-ACME-2"]);
  assert.deepEqual(tailored.tailoring.gaps, [["R1", "SQL: skills line only"]]);
  assert.deepEqual(tailored.tailoring.gates, { pages: 1, checkFill: 0, checkSelect: 0 });
  assert.equal(tailored.tailoring.folder, "2026-10-02-x");
  assert.doesNotMatch(JSON.stringify(tailored), /\/Users\//);
  const standing = buildReviewReport({ ...base, plan: { resume: { path: "/x/BA.pdf", label: "BA.pdf", sha256: hash("d"), graduationYear: 2028, tailoring: { applied: false, fallback: "model_unavailable" } } } });
  assert.equal(standing.tailoring.standingFallback, true);
  assert.match(standing.tailoring.note, /^STANDING FALLBACK - not tailored \(model_unavailable\)$/);
});

test("review report carries the pre-fetched questions with their answer sources", () => {
  const report = buildReviewReport({
    run: { runId: "run-3", track: "edu" },
    job: { employer: "Notion", title: "SWE Intern", requisition: "REQ-9", url: "https://jobs.ashbyhq.com/notion/x" },
    result: { state: "ready_for_user_submit", adapter: "ashby", stage: "application", rounds: 1, readbacks: [],
      attachments: [{ semanticKey: "resume", verified: true }], finalSubmit: { present: true, count: 1, enabledCount: 1 } },
    verifiedFields: { "identity.email": true },
    createdAt: 1,
    plan: { resume: { path: "/x/R.pdf", label: "R.pdf", sha256: hash("e"), graduationYear: 2028 },
      questions: { ats: "ashby", status: "ok", items: [{ label: "Why Notion?", source: "drafted", required: true, answer: "Because." }, { label: "Pronouns", source: "weird", answer: "" }] } }
  });
  assert.deepEqual(report.questions.items.map(item => item.source), ["drafted", "unanswered"]);
  assert.equal(report.questions.items[0].answer, "Because.");
  assert.equal(buildReviewReport({ ...report, run: { runId: "run-3", track: "edu" }, job: { employer: "Notion", title: "SWE Intern", requisition: "REQ-9", url: "https://jobs.ashbyhq.com/notion/x" },
    result: { state: "ready_for_user_submit", adapter: "ashby", stage: "application", rounds: 1, readbacks: [], attachments: [{ semanticKey: "resume", verified: true }], finalSubmit: { present: true, count: 1, enabledCount: 1 } },
    verifiedFields: { "identity.email": true }, createdAt: 1, plan: { resume: { path: "/x/R.pdf", label: "R.pdf", sha256: hash("e"), graduationYear: 2028 } } }).questions, null);
});
