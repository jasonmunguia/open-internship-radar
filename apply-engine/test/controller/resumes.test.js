import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  classifyRole,
  selectGraduationYear,
  selectStandingResume
} from "../../src/controller/resumes.js";
import { attachmentPlan, inspectPdf, prepareCanonicalTranscript } from "../../src/controller/files.js";
import { APPLICANT, APPLICANT_IS_EXAMPLE } from "../../src/controller/applicant.js";

const RENDERED_ROOT = join(homedir(), "Desktop", "Resumes", "variants", "rendered");
const TRANSCRIPT_PATH = APPLICANT.paths.transcript;
// The applicant's own rendered resumes and transcript: tests that open them skip when absent.
const NO_RENDERED = (APPLICANT_IS_EXAMPLE || !existsSync(join(RENDERED_ROOT, "PM.pdf"))) && "no configured applicant with rendered resumes";
const NO_TRANSCRIPT = (APPLICANT_IS_EXAMPLE || !existsSync(TRANSCRIPT_PATH)) && "no configured applicant with a transcript";
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const ROUTES = [
  { role: "ba", track: "edu", year: 2028, framing: "corporate", file: "BA.pdf" },
  { role: "ba", track: "edu", year: 2027, framing: "corporate", file: "BA_27.pdf" },
  { role: "ba", track: "personal", year: 2028, framing: "corporate", file: "BA_p.pdf" },
  { role: "ba", track: "personal", year: 2027, framing: "corporate", file: "BA_p27.pdf" },
  { role: "gtm", track: "edu", year: 2028, framing: "corporate", file: "GTM.pdf" },
  { role: "gtm", track: "edu", year: 2027, framing: "corporate", file: "GTM_27.pdf" },
  { role: "gtm", track: "personal", year: 2028, framing: "corporate", file: "GTM_p.pdf" },
  { role: "gtm", track: "personal", year: 2027, framing: "corporate", file: "GTM_p27.pdf" },
  { role: "pm", track: "edu", year: 2028, framing: "corporate", file: "PM.pdf" },
  { role: "pm", track: "edu", year: 2027, framing: "corporate", file: "PM_27.pdf" },
  { role: "pm", track: "personal", year: 2028, framing: "corporate", file: "PM_p.pdf" },
  { role: "pm", track: "personal", year: 2027, framing: "corporate", file: "PM_p27.pdf" },
  { role: "pm", track: "edu", year: 2028, framing: "startup", file: "PM_s.pdf" },
  { role: "pm", track: "edu", year: 2027, framing: "startup", file: "PM_s27.pdf" },
  { role: "pm", track: "personal", year: 2028, framing: "startup", file: "PM_ps.pdf" },
  { role: "pm", track: "personal", year: 2027, framing: "startup", file: "PM_ps27.pdf" }
];

test("all sixteen standing combinations resolve to their exact files", () => {
  for (const route of ROUTES) {
    assert.equal(basename(selectStandingResume(route)), route.file);
  }
});

test("personal 2027 business analyst selects BA_p27", () => {
  assert.match(
    selectStandingResume({ role: "ba", track: "personal", year: 2027 }),
    /BA_p27\.pdf$/
  );
});

test("unsupported standing combinations fail closed", () => {
  assert.throws(
    () => selectStandingResume({ role: "ba", track: "edu", year: 2028, framing: "startup" }),
    /standing resume/i
  );
  assert.throws(
    () => selectStandingResume({ role: "program_manager", track: "edu", year: 2028 }),
    /standing resume/i
  );
});

test("role classification reports decisive evidence and avoids substring matches", () => {
  const result = classifyRole({
    title: "Business Analyst Intern",
    description: "Build financial models and process analyses."
  });

  assert.equal(result.status, "selected");
  assert.equal(result.role, "ba");
  assert.equal(result.confidence, "high");
  assert.match(result.reasons.join(" "), /business analyst/i);

  const falseMatch = classifyRole({
    title: "Program Manager Intern",
    description: "Own program management for product launches."
  });
  assert.equal(falseMatch.status, "tailoring_required");
  assert.equal(falseMatch.role, null);
  assert.deepEqual(falseMatch.candidates, []);
});

test("mixed role evidence returns an explicit tailoring decision", () => {
  const result = classifyRole({
    title: "Product Management and Go-to-Market Strategy Intern",
    description: "Partner with product managers and the sales organization."
  });

  assert.equal(result.status, "tailoring_required");
  assert.equal(result.role, null);
  assert.equal(result.confidence, "ambiguous");
  assert.deepEqual(result.candidates, ["gtm", "pm"]);
  assert.equal(result.reasons.length >= 2, true);
});

test("one decisive title role outranks incidental description references", () => {
  const result = classifyRole({
    title: "Go-to-Market Strategy Intern",
    description: "Work with product managers and business analysts across launches."
  });

  assert.equal(result.status, "selected");
  assert.equal(result.role, "gtm");
  assert.equal(result.confidence, "high");
  assert.match(result.reasons.join(" "), /title contains "go-to-market"/i);
});

test("description collaborator mentions remain inspectable but cannot select a role", () => {
  const result = classifyRole({
    title: "Software Engineering Intern",
    description: "Work closely with product managers to ship reliable systems."
  });

  assert.equal(result.status, "tailoring_required");
  assert.equal(result.role, null);
  assert.equal(result.confidence, "insufficient");
  assert.deepEqual(result.candidates, ["pm"]);
  assert.match(result.reasons.join(" "), /description contains "product managers"/i);
});

test("graduation selection uses only explicit graduation evidence", () => {
  assert.equal(
    selectGraduationYear({ description: "Applicants must graduate in 2027." }),
    2027
  );
  assert.equal(
    selectGraduationYear({ description: "Graduation date between December 2026 and June 2027." }),
    2027
  );
  assert.equal(
    selectGraduationYear({ description: "Students graduating in 2027 or 2028 may apply." }),
    2028
  );
  assert.equal(
    selectGraduationYear({ description: "Students graduating after June 2027 may apply." }),
    2028
  );
  assert.equal(
    selectGraduationYear({ description: "Applicants must graduate in 2027; 2028 graduates are ineligible." }),
    2027
  );
  assert.equal(
    selectGraduationYear({ title: "Winter/Spring 2027 Product Internship" }),
    2028
  );
  assert.equal(selectGraduationYear({ description: "Currently pursuing a bachelor's degree." }), 2028);
});

test("graduation clauses choose 2027 only when their upper bound excludes 2028", () => {
  const cases = [
    ["Applicants must graduate in 2027 or later.", 2028],
    ["Class of 2027 preferred, but all current undergraduates are eligible.", 2028],
    ["Graduation date must be between December 2027 and June 2029.", 2028],
    ["Applicants must graduate in May 2027.", 2027],
    ["Applicants need a graduation date of June 2027.", 2027],
    ["Graduation date must be between December 2026 and June 2027.", 2027],
    ["Students graduating in 2027 or 2028 may apply.", 2028],
    ["Candidates must graduate no later than June 2027.", 2027],
    ["Candidates must graduate by December 2027.", 2027]
  ];

  for (const [description, expected] of cases) {
    assert.equal(selectGraduationYear({ description }), expected, description);
  }
  assert.equal(
    selectGraduationYear({ title: "Winter 2027 Software Engineering Internship" }),
    2028
  );
});

test("graduation constraint direction is resolved before exact-year routing", () => {
  const cases = [
    ["Applicants must graduate in 2027 at the earliest.", 2028],
    ["Applicants must graduate no earlier than 2027.", 2028],
    ["Applicants must graduate after December 2026 and before June 2027.", 2027],
    ["Graduation is not required for this 2027 internship.", 2028],
    ["Our graduation celebration is scheduled for 2027.", 2028]
  ];

  for (const [description, expected] of cases) {
    assert.equal(selectGraduationYear({ description }), expected, description);
  }
});

test("explicit class-of and required-graduation restrictions select 2027", () => {
  const cases = [
    ["Applicants must be class of 2027 only.", 2027],
    ["Class of 2027 required.", 2027],
    ["Graduation in 2027 is required.", 2027],
    ["Graduation date in June 2027 is mandatory.", 2027],
    ["A 2027 graduation is not required.", 2028],
    ["You will collaborate with members of the class of 2027.", 2028]
  ];

  for (const [description, expected] of cases) {
    assert.equal(selectGraduationYear({ description }), expected, description);
  }
});

test("class-of negation cannot establish a 2027 requirement", async t => {
  const cases = [
    ["Class of 2027 is not required.", 2028],
    ["Applicants must not be class of 2027.", 2028],
    ["Applicants must be class of 2027 only.", 2027],
    ["Graduation in 2027 is required.", 2027],
    ["Class of 2027 is not required, but graduation in 2027 is required.", 2027],
    ["A cover letter is not required, but applicants must be class of 2027 only.", 2027]
  ];

  for (const [description, expected] of cases) {
    await t.test(description, () => {
      assert.equal(selectGraduationYear({ description }), expected);
    });
  }
});

test("PDF inspection proves every standing file hash, page count, email, and year", { skip: NO_RENDERED }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "resume-routing-"));
  try {
    for (const route of ROUTES) {
      const selected = selectStandingResume(route);
      const copy = join(directory, route.file);
      copyFileSync(selected, copy);
      const inspected = await inspectPdf(copy);

      const expectedHash = createHash("sha256").update(readFileSync(copy)).digest("hex");
      assert.equal(inspected.sha256, expectedHash);
      assert.equal(inspected.pageCount, 1);
      assert.match(
        inspected.text,
        new RegExp(escapeRegExp(APPLICANT.tracks[route.track].resumeEmail), "i")
      );
      assert.match(inspected.text, new RegExp(`Jun\\s+${route.year}`));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("PDF inspection fails closed for missing, unreadable, and non-PDF files", { skip: NO_RENDERED }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "resume-invalid-"));
  const textPath = join(directory, "not-a-pdf.pdf");
  const wrongExtension = join(directory, "resume.txt");
  writeFileSync(textPath, "not actually a PDF");
  copyFileSync(join(RENDERED_ROOT, "PM.pdf"), wrongExtension);

  try {
    await assert.rejects(inspectPdf(join(directory, "missing.pdf")), /PDF inspection failed/i);
    await assert.rejects(inspectPdf(textPath), /PDF inspection failed/i);
    await assert.rejects(inspectPdf(wrongExtension), /PDF inspection failed/i);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("transcript is attached only when requested", { skip: NO_TRANSCRIPT }, () => {
  const policy = {
    attachments: {
      transcript: {
        path: TRANSCRIPT_PATH,
        label: "Current Transcript.pdf",
        rule: "Attach whenever an application requests a transcript."
      }
    }
  };

  assert.deepEqual(attachmentPlan(policy, { fields: ["Resume"] }), { transcript: null });
  assert.equal(
    attachmentPlan(policy, { fields: ["Transcript"] }).transcript.label,
    "Current Transcript.pdf"
  );
  assert.equal(
    attachmentPlan(policy, { questions: [{ label: "Upload unofficial transcript" }] }).transcript.path,
    TRANSCRIPT_PATH
  );
});

test("transcript routing requires an affirmative attachment request", { skip: NO_TRANSCRIPT }, () => {
  const policy = { attachments: { transcript: {} } };
  const rejected = [
    { questions: ["No transcript required"] },
    { questions: ["Do not upload a transcript"] },
    { questions: ["Apply without a transcript"] }
  ];
  for (const job of rejected) {
    assert.deepEqual(attachmentPlan(policy, job), { transcript: null });
  }

  const accepted = [
    { fields: ["Transcript"] },
    { questions: ["Please upload an unofficial transcript"] },
    { questions: ["Provide your transcript"] },
    { fileControls: [{ label: "Academic Transcript", type: "file" }] }
  ];
  for (const job of accepted) {
    assert.equal(attachmentPlan(policy, job).transcript.path, TRANSCRIPT_PATH);
  }
});

test("transcript negation is scoped to the transcript clause", { skip: NO_TRANSCRIPT }, () => {
  const policy = { attachments: { transcript: {} } };

  assert.equal(
    attachmentPlan(policy, { questions: ["No cover letter required; upload transcript"] }).transcript.path,
    TRANSCRIPT_PATH
  );
  assert.deepEqual(
    attachmentPlan(policy, { questions: ["No cover letter or transcript required"] }),
    { transcript: null }
  );
});

test("the canonical transcript is a readable PDF when requested", { skip: NO_TRANSCRIPT }, async () => {
  const inspected = await inspectPdf(TRANSCRIPT_PATH);

  assert.equal(inspected.path, TRANSCRIPT_PATH);
  assert.equal(inspected.label, "Current Transcript.pdf");
  assert.equal(inspected.pageCount > 0, true);
  assert.match(inspected.sha256, /^[a-f\d]{64}$/);
});

test("canonical transcript preparation returns an immutable realpath-bound snapshot", { skip: NO_TRANSCRIPT }, async () => {
  const result = await prepareCanonicalTranscript();
  assert.equal(result.label, "Current Transcript.pdf");
  assert.equal(result.path, result.canonicalRealpath);
  assert.equal(result.immutable, true);
  assert.match(result.sha256, /^[a-f\d]{64}$/);
  assert.ok(result.sizeBytes > 0);
  assert.ok(result.pageCount > 0);
});

test("a requested transcript must exist at the canonical path", { skip: NO_TRANSCRIPT }, () => {
  const policy = {
    attachments: {
      transcript: {
        path: "/tmp/wrong-transcript.pdf",
        label: "Wrong.pdf"
      }
    }
  };

  assert.equal(
    attachmentPlan(policy, { fileControls: [{ name: "academic_transcript" }] }).transcript.path,
    TRANSCRIPT_PATH
  );
});
