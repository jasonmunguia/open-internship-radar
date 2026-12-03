import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { openJournal } from "../../src/controller/journal.js";

const REQUEST = Object.freeze({
  employer: "Acme Robotics",
  requisition: "JR-2027-42",
  emailTrack: "edu",
  url: "https://careers.example.com/jobs/JR-2027-42?candidate=alex",
  title: "Product Operations Intern",
  source: "extension",
  userSelected: true
});
const LEAK_CANARY = "CANARY-raw-evidence-9137";

function countCanaryRows(databasePath, canary) {
  const database = new DatabaseSync(databasePath);
  try {
    return database.prepare(`
      SELECT COUNT(*) AS count FROM (
        SELECT evidence_json AS stored_text FROM run_transitions
        UNION ALL SELECT actions_json FROM page_attempts
        UNION ALL SELECT readback_summary_json FROM page_attempts
        UNION ALL SELECT upload_receipt_json FROM attachments
        UNION ALL SELECT pre_submit_evidence_json FROM submit_attempts
        UNION ALL SELECT confirmation_number FROM receipts
        UNION ALL SELECT confirmation_url FROM receipts
        UNION ALL SELECT email_receipt_identifier FROM receipts
        UNION ALL SELECT screenshots_json FROM receipts
        UNION ALL SELECT cause FROM exceptions
        UNION ALL SELECT required_resolution FROM exceptions
        UNION ALL SELECT supporting_evidence_json FROM exceptions
      ) WHERE INSTR(stored_text, ?) > 0
    `).get(canary).count;
  } finally {
    database.close();
  }
}

function advanceTo(journal, runId, target) {
  const states = [
    "preflighted",
    "account_ready",
    "resume_ready",
    "filling",
    "verifying",
    "ready_for_user_submit",
    "user_submitting",
    "submitted",
    "receipt_confirmed"
  ];

  for (const state of states) {
    journal.transitionRun(runId, state, { status: state });
    if (state === target) return;
  }
}

test("states move forward and cannot skip proof states", () => {
  const journal = openJournal(":memory:");

  try {
    const run = journal.createRun(REQUEST);
    assert.equal(run.state, "queued");

    journal.transitionRun(run.id, "preflighted", { url: REQUEST.url });
    assert.equal(journal.getRun(run.id).state, "preflighted");
    assert.throws(
      () => journal.transitionRun(run.id, "receipt_confirmed", {}),
      /transition/i
    );
    assert.throws(
      () => journal.transitionRun(run.id, "queued", {}),
      /transition/i
    );
  } finally {
    journal.close();
  }
});

test("every pre-submit state can enter exception and cannot resume silently", () => {
  const preSubmitStates = [
    "queued",
    "preflighted",
    "account_ready",
    "resume_ready",
    "filling",
    "verifying",
    "ready_for_user_submit"
  ];

  for (const [index, state] of preSubmitStates.entries()) {
    const journal = openJournal(":memory:");
    try {
      const run = journal.createRun({
        ...REQUEST,
        requisition: `JR-EXCEPTION-${index}`
      });
      if (state !== "queued") advanceTo(journal, run.id, state);

      journal.transitionRun(run.id, "exception", {
        cause: "field_readback_failed",
        safeResumePoint: state,
        resolution: "Review the field mapping"
      });
      const failedRun = journal.getRun(run.id);
      assert.equal(failedRun.state, "exception");
      assert.equal(failedRun.exceptions[0].cause, "field_readback_failed");
      assert.equal(failedRun.exceptions[0].lastProvenState, state);
      assert.equal(failedRun.exceptions[0].safeResumePoint, state);
      assert.match(failedRun.exceptions[0].requiredResolution, /^sha256:[a-f\d]{64}$/);
      assert.match(
        failedRun.exceptions[0].supportingEvidence.resolution,
        /^sha256:[a-f\d]{64}$/
      );
      assert.throws(
        () => journal.transitionRun(run.id, "filling", {}),
        /transition/i
      );
    } finally {
      journal.close();
    }
  }
});

test("one requisition and track has one active lease", () => {
  const journal = openJournal(":memory:");

  try {
    const run = journal.createRun(REQUEST);
    assert.throws(() => journal.createRun(REQUEST), /active run/i);

    journal.transitionRun(run.id, "exception", { cause: "captcha_required" });
    const retry = journal.createRun(REQUEST);
    assert.notEqual(retry.id, run.id);
  } finally {
    journal.close();
  }
});

test("submitted identities remain duplicate-blocked after their active lease ends", () => {
  const journal = openJournal(":memory:");

  try {
    const run = journal.createRun(REQUEST);
    advanceTo(journal, run.id, "submitted");
    assert.throws(() => journal.createRun(REQUEST), /submitted identity/i);

    journal.transitionRun(run.id, "receipt_confirmed", {
      confirmationNumber: "C-42",
      confirmationUrl: "https://careers.example.com/confirmation?applicant=alex"
    });
    assert.deepEqual(journal.getRun(run.id).receipts[0], {
      confirmationNumber: "C-42",
      confirmationUrl: "https://careers.example.com/confirmation",
      emailReceiptIdentifier: null,
      screenshots: []
    });
    assert.throws(() => journal.createRun(REQUEST), /submitted identity/i);
  } finally {
    journal.close();
  }
});

test("unknown submission outcomes require reconciliation and block a second run", () => {
  const journal = openJournal(":memory:");

  try {
    const run = journal.createRun(REQUEST);
    advanceTo(journal, run.id, "user_submitting");

    assert.throws(
      () => journal.transitionRun(run.id, "reconciliation_required", {}),
      /unknown outcome/i
    );
    journal.transitionRun(run.id, "reconciliation_required", {
      outcome: "unknown",
      cause: "browser_disconnected"
    });
    const uncertainRun = journal.getRun(run.id);
    assert.equal(uncertainRun.state, "reconciliation_required");
    assert.equal(uncertainRun.submitAttempts.length, 1);
    assert.equal(uncertainRun.submitAttempts[0].outcome, "unknown");
    assert.equal(uncertainRun.submitAttempts[0].reconciliationState, "required");
    assert.throws(() => journal.createRun(REQUEST), /active run/i);
    assert.throws(
      () => journal.transitionRun(run.id, "user_submitting", {}),
      /transition/i
    );
  } finally {
    journal.close();
  }
});

test("unknown evidence on a submitted transition routes atomically to reconciliation", () => {
  const journal = openJournal(":memory:");

  try {
    const run = journal.createRun(REQUEST);
    advanceTo(journal, run.id, "user_submitting");

    const reconciled = journal.transitionRun(run.id, "submitted", {
      outcome: "unknown",
      cause: "submission_outcome_uncertain"
    });
    assert.equal(reconciled.state, "reconciliation_required");
    assert.equal(reconciled.submitAttempts[0].outcome, "unknown");
    assert.equal(reconciled.submitAttempts[0].reconciliationState, "required");
    assert.equal(
      reconciled.transitions.at(-1).nextState,
      "reconciliation_required"
    );
    assert.throws(
      () => journal.transitionRun(run.id, "receipt_confirmed", {}),
      /transition/i
    );
  } finally {
    journal.close();
  }
});

test("file-backed journals recover state and use WAL mode", () => {
  const directory = mkdtempSync(join(tmpdir(), "application-journal-"));
  const databasePath = join(directory, "runs.sqlite");
  let journal = openJournal(databasePath);

  try {
    const run = journal.createRun(REQUEST);
    journal.transitionRun(run.id, "preflighted", { status: "open" });
    journal.close();

    journal = openJournal(databasePath);
    const recovered = journal.getRun(run.id);
    assert.equal(recovered.state, "preflighted");
    assert.equal(recovered.request.emailTrack, "edu");
    assert.equal(journal.journalMode, "wal");
  } finally {
    journal.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one sanitized application target survives restart and cannot be rebound", () => {
  const directory = mkdtempSync(join(tmpdir(), "application-target-"));
  const databasePath = join(directory, "runs.sqlite");
  let journal = openJournal(databasePath);
  try {
    const run = journal.createRun(REQUEST);
    const target = {
      adapter: "workday",
      url: "https://acme.wd5.myworkdayjobs.com/en-US/jobs/job/Intern/JR-2027-42/apply?token=private",
      requisition: "JR-2027-42"
    };
    journal.recordApplicationTarget(run.id, target);
    assert.deepEqual(journal.getApplicationTarget(run.id), { ...target, url: target.url.split("?")[0] });
    journal.close();
    journal = openJournal(databasePath);
    assert.deepEqual(journal.getApplicationTarget(run.id), { ...target, url: target.url.split("?")[0] });
    assert.throws(() => journal.recordApplicationTarget(run.id, {
      ...target,
      url: target.url.replaceAll("JR-2027-42", "JR-9999"),
      requisition: "JR-9999"
    }), /already bound/i);
  } finally {
    journal.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("page and attachment records persist sanitized evidence without raw secrets", () => {
  const directory = mkdtempSync(join(tmpdir(), "application-journal-redaction-"));
  const databasePath = join(directory, "runs.sqlite");
  const journal = openJournal(databasePath);

  try {
    const run = journal.createRun(REQUEST);
    journal.recordPage(run.id, {
      stage: "account",
      fingerprint: "<input value='private-dom-value'>",
      adapter: "workday",
      actions: [{ semanticKey: "password", password: "do-not-store-me" }],
      readbackSummary: {
        status: "passed",
        fullAnswers: "private-answer-value",
        url: `data:text/plain,${LEAK_CANARY}`
      }
    });
    journal.recordAttachment(run.id, {
      kind: "resume",
      sourcePath: "/Users/example/Desktop/Resumes/variants/rendered/PM.pdf",
      outputPath: "/tmp/Alex_Applicant_Acme_Analyst_Resume.pdf",
      sha256: "a".repeat(64),
      sizeBytes: 12345,
      pageCount: 1,
      uploadReceipt: { status: "attached", mailboxBody: "private-mail-body" }
    });
    journal.transitionRun(run.id, "preflighted", {
      url: REQUEST.url,
      status: LEAK_CANARY,
      password: "transition-password",
      applicationAnswers: { salary: "private-salary-answer" },
      nested: { [LEAK_CANARY]: LEAK_CANARY }
    });

    const persisted = journal.getRun(run.id);
    assert.equal(persisted.pages.length, 1);
    assert.equal(persisted.attachments.length, 1);
    assert.equal(persisted.pages[0].actions[0].password, "[REDACTED]");
    assert.equal(persisted.attachments[0].uploadReceipt.mailboxBody, "[REDACTED]");
    assert.equal(persisted.transitions.at(-1).evidence.password, "[REDACTED]");
    assert.match(persisted.pages[0].fingerprint, /^sha256:[a-f\d]{64}$/);
    assert.equal(
      persisted.transitions.at(-1).evidence.url,
      "https://careers.example.com/jobs/JR-2027-42"
    );
    assert.equal(persisted.pages[0].readbackSummary.url, "[REDACTED]");
    assert.match(persisted.transitions.at(-1).evidence.status, /^sha256:[a-f\d]{64}$/);
    assert.equal(JSON.stringify(persisted.transitions.at(-1).evidence).includes(LEAK_CANARY), false);
    const failedRun = journal.transitionRun(run.id, "exception", {
      cause: "field_readback_failed",
      resolution: LEAK_CANARY,
      [LEAK_CANARY]: LEAK_CANARY
    });
    assert.equal(failedRun.exceptions[0].cause, "field_readback_failed");
    assert.match(failedRun.exceptions[0].requiredResolution, /^sha256:[a-f\d]{64}$/);
  } finally {
    journal.close();
  }

  const bytes = readFileSync(databasePath);
  for (const forbidden of [
    "do-not-store-me",
    "private-answer-value",
    "private-dom-value",
    "private-mail-body",
    "transition-password",
    "private-salary-answer"
  ]) {
    assert.equal(bytes.includes(Buffer.from(forbidden)), false, forbidden);
  }
  assert.equal(countCanaryRows(databasePath, LEAK_CANARY), 0);
  rmSync(directory, { recursive: true, force: true });
});

test("receipt screenshot paths remain usable across restart without leaking free text", () => {
  const directory = mkdtempSync(join(tmpdir(), "application-journal-receipt-"));
  const databasePath = join(directory, "runs.sqlite");
  const normalizedScreenshotPath = join(directory, "receipt.png");
  let journal = openJournal(databasePath);

  try {
    const run = journal.createRun(REQUEST);
    advanceTo(journal, run.id, "submitted");
    journal.transitionRun(run.id, "receipt_confirmed", {
      confirmationNumber: "C-42",
      screenshots: [
        join(directory, "captures", "..", "receipt.png"),
        { path: join(directory, "receipt-detail.png"), sha256: "b".repeat(64) }
      ],
      notes: LEAK_CANARY
    });
    journal.close();

    journal = openJournal(databasePath);
    const receipt = journal.getRun(run.id).receipts[0];
    assert.deepEqual(receipt.screenshots, [
      normalizedScreenshotPath,
      { path: join(directory, "receipt-detail.png"), sha256: "b".repeat(64) }
    ]);
    assert.equal(countCanaryRows(databasePath, LEAK_CANARY), 0);
  } finally {
    journal.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("receipt screenshot paths reject relative and NUL-containing references", () => {
  const journal = openJournal(":memory:");

  try {
    const firstRun = journal.createRun(REQUEST);
    advanceTo(journal, firstRun.id, "submitted");
    assert.throws(
      () => journal.transitionRun(firstRun.id, "receipt_confirmed", {
        screenshots: ["relative/receipt.png"]
      }),
      /screenshot path must be absolute/i
    );
    assert.equal(journal.getRun(firstRun.id).state, "submitted");

    assert.throws(
      () => journal.transitionRun(firstRun.id, "receipt_confirmed", {
        screenshots: ["/tmp/receipt\0.png"]
      }),
      /screenshot path/i
    );
    assert.equal(journal.getRun(firstRun.id).state, "submitted");
  } finally {
    journal.close();
  }
});

test('request description hash is immutable across another email track and journal restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'journal-request-hash-'));
  const path = join(directory, 'journal.sqlite');
  let journal = openJournal(path);
  try {
    const edu = journal.createRun({ ...REQUEST, descriptionHash: 'a'.repeat(64) });
    journal.createRun({ ...REQUEST, emailTrack: 'personal', descriptionHash: 'b'.repeat(64) });
    journal.close();
    journal = openJournal(path);
    assert.equal(journal.getRun(edu.id).request.descriptionHash, 'a'.repeat(64));
  } finally { journal.close(); rmSync(directory, { recursive: true, force: true }); }
});
