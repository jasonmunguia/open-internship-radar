import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createModelClient } from "../../src/controller/model-client.js";
import {
  buildTailoredSnapshot,
  createPdfLatexCompiler,
  proposeTailoring,
  resolveTailoringDecision,
  runPdfLatexProcess,
  validateTailoring
} from "../../src/controller/tailoring.js";

const SOURCE_TEXT = [
  "Synthetic Applicant",
  "student@school.example",
  "Education",
  "Synthetic University | Bachelor of Arts in Business Economics | Sep 2024--Jun 2028",
  "Experience",
  "Old verified bullet"
].join("\n");
const START = SOURCE_TEXT.indexOf("Old verified bullet");
const REPLACEMENT = "Built a synthetic process covering 12 verified records";

function normalizedRow(value) {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function editableClaimSpan(sourceText, expected = "Old verified bullet", parser = "plain_line", organization = "synthetic company") {
  const start = sourceText.indexOf(expected);
  const lineStart = sourceText.lastIndexOf("\n", start - 1) + 1;
  const nextNewline = sourceText.indexOf("\n", start + expected.length);
  const lineEnd = nextNewline < 0 ? sourceText.length : nextNewline;
  return {
    start,
    end: start + expected.length,
    expected,
    containerStart: lineStart,
    containerEnd: lineEnd,
    containerExpected: sourceText.slice(lineStart, lineEnd),
    parser,
    organization
  };
}

function profileBinding(exactResumeText, profile) {
  const row = normalizedRow(exactResumeText);
  const fields = {};
  let searchFrom = 0;
  for (const [key, value] of Object.entries(profile)) {
    if (key === "section") continue;
    const expected = normalizedRow(value);
    const start = row.indexOf(expected, searchFrom);
    if (start < 0) throw new Error("Synthetic profile fixture is not ordered in its canonical row.");
    fields[key] = { start, end: start + expected.length, expected };
    searchFrom = start + expected.length;
  }
  return {
    version: "canonical_field_spans_v1",
    rowSha256: sha256(row),
    fields
  };
}

function evidenceIndex(sourceText = SOURCE_TEXT) {
  const educationText = "Synthetic University | Bachelor of Arts in Business Economics | Sep 2024--Jun 2028";
  const educationProfile = {
    section: "education",
    institution: "Synthetic University",
    degree: "Bachelor of Arts",
    major: "Business Economics",
    startDate: "Sep 2024",
    endDate: "Jun 2028"
  };
  return {
    sourceText,
    editableSpans: [editableClaimSpan(sourceText)],
    items: {
      "evidence.bullet": {
        verified: true,
        statement: REPLACEMENT,
        organization: "synthetic company"
      },
      "profile.education": {
        verified: true,
        statement: "Synthetic education row",
        exactResumeText: educationText,
        profile: educationProfile,
        profileBinding: profileBinding(educationText, educationProfile)
      },
      "profile.experience": {
        verified: true,
        statement: "Synthetic experience row",
        exactResumeText: REPLACEMENT,
        profile: {
          section: "experience",
          organization: "Synthetic Company",
          title: "Operations Intern",
          startDate: "Jun 2026",
          endDate: "Present"
        }
      }
    }
  };
}

function proposal(overrides = {}) {
  return {
    variant: "BA",
    tailor: true,
    evidenceIds: ["evidence.bullet"],
    replacements: [{
      start: START,
      end: START + "Old verified bullet".length,
      expected: "Old verified bullet",
      replacement: REPLACEMENT,
      evidenceIds: ["evidence.bullet"]
    }],
    ...overrides
  };
}

const selectedEvidence = (...ids) => ({ allowedEvidenceIds: ids.length ? ids : ["evidence.bullet"] });

test("rejects a proposed bullet with an unknown evidence id", () => {
  assert.throws(
    () => validateTailoring(
      proposal({ evidenceIds: ["evidence.unknown"] }),
      evidenceIndex(),
      selectedEvidence("evidence.unknown")
    ),
    /unknown evidence/i
  );
});

test("validates exact, non-overlapping source spans and verified evidence", () => {
  const validated = validateTailoring(proposal(), evidenceIndex(), selectedEvidence());
  assert.equal(validated.replacements[0].expected, "Old verified bullet");
  assert.equal(Object.isFrozen(validated.replacements[0]), true);

  assert.throws(
    () => validateTailoring(proposal({ replacements: [{
      ...proposal().replacements[0],
      expected: "Different source text"
    }] }), evidenceIndex(), selectedEvidence()),
    /exact replacement span/i
  );

  const overlapping = proposal({ replacements: [
    proposal().replacements[0],
    proposal().replacements[0]
  ] });
  assert.throws(() => validateTailoring(overlapping, evidenceIndex(), selectedEvidence()), /overlap/i);

  const unverified = evidenceIndex();
  unverified.items["evidence.bullet"].verified = false;
  assert.throws(() => validateTailoring(proposal(), unverified, selectedEvidence()), /unverified evidence/i);
});

test("accepts only the complete argument of a supported LaTeX claim container", () => {
  const sourceText = String.raw`\resumeItem{Old verified bullet}`;
  const start = sourceText.indexOf("Old verified bullet");
  const index = {
    sourceText,
    editableSpans: [{
      ...editableClaimSpan(sourceText, "Old verified bullet", "latex_command_argument"),
      start,
      end: start + "Old verified bullet".length
    }],
    items: {
      "evidence.bullet": { verified: true, statement: REPLACEMENT, organization: "synthetic company" }
    }
  };
  const validated = validateTailoring(proposal({
    replacements: [{
      ...proposal().replacements[0],
      start,
      end: start + "Old verified bullet".length
    }]
  }), index, selectedEvidence());
  assert.equal(validated.replacements[0].replacement, REPLACEMENT);
});

test("rejects invented claims even when they cite a verified evidence id", () => {
  for (const replacement of [
    `${REPLACEMENT} using InventedDB`,
    "Raised an invented metric by 900% at Imaginary Company"
  ]) {
    assert.throws(
      () => validateTailoring(proposal({
        replacements: [{ ...proposal().replacements[0], replacement }]
      }), evidenceIndex(), selectedEvidence()),
      /outside the verified evidence/i
    );
  }
});

test("accepts a grounded plain-text rewrite and rejects LaTeX, dropped links, and runaway length", () => {
  const accepted = validateTailoring(proposal({
    replacements: [{ ...proposal().replacements[0], replacement: "Covered 12 verified records with a synthetic process", evidenceIds: [] }],
    evidenceIds: []
  }), evidenceIndex(), selectedEvidence());
  assert.equal(accepted.replacements[0].replacement, "Covered 12 verified records with a synthetic process");
  for (const [replacement, reason] of [
    [String.raw`Covered 12 records via \textbf{process}`, /plain text/i],
    ["Covered 12 verified records with a process I built", /first person/i],
    ["Covered", /length/i]
  ]) {
    assert.throws(() => validateTailoring(proposal({
      replacements: [{ ...proposal().replacements[0], replacement, evidenceIds: [] }], evidenceIds: []
    }), evidenceIndex(), selectedEvidence()), reason);
  }
  const linked = String.raw`\section{Experience}
\orgline{Synthetic Company}{Remote}
\item Built \underline{\href{https://example.test/demo}{AI glasses that clone experts}} for 12 clients`;
  const expected = String.raw`Built \underline{\href{https://example.test/demo}{AI glasses that clone experts}} for 12 clients`;
  const index = { sourceText: linked, editableSpans: [editableClaimSpan(linked, expected, "latex_item")], items: {} };
  const span = index.editableSpans[0];
  const base = { start: span.start, end: span.end, expected, evidenceIds: [] };
  assert.throws(() => validateTailoring({ variant: "BA", tailor: true, evidenceIds: [], replacements: [{ ...base, replacement: "Built smart glasses for 12 clients" }] }, index, selectedEvidence()), /linked phrase/i);
  const kept = validateTailoring({ variant: "BA", tailor: true, evidenceIds: [], replacements: [{ ...base, replacement: "Shipped AI glasses that clone experts to 12 clients" }] }, index, selectedEvidence());
  assert.equal(kept.replacements.length, 1);
});

test("rejects a verified claim when its organization differs from the target bullet", () => {
  const index = evidenceIndex();
  index.items["evidence.bullet"].organization = "company beta";
  index.editableSpans[0].organization = "company alpha";
  assert.throws(
    () => validateTailoring(proposal(), index, selectedEvidence()),
    /different organization/i
  );
});

test("proposeTailoring accepts only a strict evidence-bound model proposal", async () => {
  const requests = [];
  const model = createModelClient({
    async request(request) {
      requests.push(request);
      return JSON.stringify(proposal());
    }
  });
  const result = await proposeTailoring({
    company: "Example Company",
    title: "Business Analyst Intern",
    description: "Use verified process evidence."
  }, evidenceIndex(), { model, variant: "BA", ...selectedEvidence() });

  assert.deepEqual(result.evidenceIds, ["evidence.bullet"]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].task, "resume_tailoring");
  assert.equal(JSON.stringify(requests[0]).includes("student@school.example"), false);
  assert.equal(requests[0].context.bullets[0].expected, "Old verified bullet");
  assert.equal(requests[0].context.bullets[0].text, "Old verified bullet");
  assert.ok(Array.isArray(requests[0].context.rules) && requests[0].context.rules.length >= 5);

  const unknown = createModelClient({
    request: async () => JSON.stringify(proposal({ evidenceIds: ["evidence.unknown"] }))
  });
  await assert.rejects(
    proposeTailoring({ title: "Analyst Intern" }, evidenceIndex(), {
      model: unknown,
      variant: "BA",
      ...selectedEvidence("evidence.unknown")
    }),
    /selected candidate.*evidence|unknown evidence/i
  );
});

test("tailoring APIs fail closed when selected candidate evidence is omitted", async () => {
  let modelCalls = 0;
  const model = createModelClient({
    async request() {
      modelCalls += 1;
      return JSON.stringify(proposal());
    }
  });

  assert.throws(
    () => validateTailoring(proposal(), evidenceIndex()),
    /selected candidate evidence/i
  );
  await assert.rejects(
    proposeTailoring({ title: "Analyst Intern" }, evidenceIndex(), { model, variant: "BA" }),
    /selected candidate evidence/i
  );
  assert.equal(modelCalls, 0);
});

test("plain-line edits require a parser-proven experience section", () => {
  const sourceText = ["Synthetic Applicant", "Old verified bullet"].join("\n");
  const index = evidenceIndex(sourceText);
  index.editableSpans = [editableClaimSpan(sourceText)];
  assert.throws(
    () => validateTailoring(proposal({
      replacements: [{
        ...proposal().replacements[0],
        start: sourceText.indexOf("Old verified bullet"),
        end: sourceText.length
      }]
    }), index, selectedEvidence()),
    /experience section/i
  );
});

test("resolves selection-only tailoring with source evidence without exposing header identity", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const requests = [];
  const model = createModelClient({
    async request(request) {
      requests.push(request);
      return JSON.stringify(proposal());
    }
  });
  const selection = {
    variant: "BA",
    tailor: true,
    tailoringState: "required",
    route: "model",
    evidenceIds: [],
    replacements: [],
    candidate: {
      variant: "BA",
      role: "ba",
      track: "edu",
      year: 2028,
      sourcePath: workspace.sourcePath,
      sourceSha256: sha256(SOURCE_TEXT),
      email: "student@school.example",
      graduationMarker: "Jun 2028",
      evidenceIds: ["evidence.bullet"]
    },
    job: {
      company: "Example Company",
      title: "Business Analyst Intern",
      description: "Applicants graduating in 2028 may apply. Use verified process evidence.",
      track: "edu"
    }
  };

  const result = await resolveTailoringDecision(selection, evidenceIndex(), {
    model,
    sourceRoot: workspace.sourceRoot
  });

  assert.equal(result.tailoringState, "resolved");
  assert.deepEqual(result.evidenceIds, ["evidence.bullet"]);
  assert.equal(Object.isFrozen(result.evidenceIndex), true);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests[0]), /Synthetic Applicant|student@school\.example|resume-tailoring/);
});

test("rejects exact source edits outside the approved editable spans", () => {
  const start = SOURCE_TEXT.indexOf("student@school.example");
  const replacement = {
    start,
    end: start + "student@school.example".length,
    expected: "student@school.example",
    replacement: "different@school.example",
    evidenceIds: ["evidence.bullet"]
  };
  assert.throws(
    () => validateTailoring(proposal({ replacements: [replacement] }), evidenceIndex(), selectedEvidence()),
    /approved editable spans/i
  );
});

async function makeWorkspace(sourceText = SOURCE_TEXT, sourceName = "BA.tex") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "resume-tailoring-")));
  const sourceRoot = join(root, "variants", "src");
  const renderedRoot = join(root, "variants", "rendered");
  const applicationsRoot = join(root, "applications");
  await Promise.all([
    mkdir(sourceRoot, { recursive: true }),
    mkdir(renderedRoot, { recursive: true }),
    mkdir(applicationsRoot, { recursive: true })
  ]);
  const sourcePath = join(sourceRoot, sourceName);
  await writeFile(sourcePath, sourceText, { mode: 0o600 });
  return { root, sourceRoot, renderedRoot, applicationsRoot, sourcePath, sourceText };
}

function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function decision(workspace, overrides = {}) {
  return {
    variant: "BA",
    tailor: true,
    route: "model",
    tailoringState: "resolved",
    evidenceIds: ["evidence.bullet"],
    replacements: proposal().replacements,
    candidate: {
      variant: "BA",
      sourcePath: workspace.sourcePath,
      sourceSha256: sha256(workspace.sourceText),
      track: "edu",
      year: 2028,
      email: "student@school.example",
      graduationMarker: "Jun 2028",
      evidenceIds: ["evidence.bullet"]
    },
    job: {
      company: "Example Company",
      title: "Business Analyst Intern",
      description: "Applicants graduating in 2028 may apply.",
      track: "edu",
      snapshotDate: "2026-09-13"
    },
    evidenceIndex: evidenceIndex(workspace.sourceText),
    ...overrides
  };
}

function awaitingSelection(workspace, overrides = {}) {
  const { evidenceIndex: _evidenceIndex, ...base } = decision(workspace, {
    tailoringState: "required",
    evidenceIds: [],
    replacements: []
  });
  return { ...base, ...overrides };
}

function fakeCompilerAndInspector({ pageCount = 1, text, corruptHash = false } = {}) {
  let compiledSource;
  return {
    async compiler({ sourcePath, outputPath }) {
      compiledSource = await readFile(sourcePath, "utf8");
      await writeFile(outputPath, `%PDF-synthetic\n${compiledSource}`);
    },
    async inspectPdf(path) {
      const contents = await readFile(path);
      return {
        path,
        label: basename(path),
        sha256: corruptHash ? "0".repeat(64) : sha256(contents),
        pageCount,
        text: text ?? compiledSource
      };
    }
  };
}

test("builds an immutable application snapshot and proves final resume provenance", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const original = await readFile(workspace.sourcePath);
  const fakes = fakeCompilerAndInspector();

  const result = await buildTailoredSnapshot(decision(workspace), {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    compiler: fakes.compiler,
    inspectPdf: fakes.inspectPdf
  });

  assert.deepEqual(await readFile(workspace.sourcePath), original);
  assert.match(result.path, /applications\/2026-09-13-example-company-business-analyst-intern\/edu-ba-2028\/BA\.pdf$/);
  assert.equal(result.pageCount, 1);
  assert.equal(result.sizeBytes, (await readFile(result.path)).length);
  assert.match(result.sha256, /^[a-f\d]{64}$/);
  assert.equal(result.source.path, await realpath(workspace.sourcePath));
  assert.equal(result.source.variant, "BA");
  assert.equal(result.source.sha256, sha256(original));
  assert.notEqual(result.snapshot.sourceSha256, result.source.sha256);
  assert.equal(result.identity.track, "edu");
  assert.match(result.identity.emailSha256, /^[a-f\d]{64}$/);
  assert.equal("email" in result.identity, false);
  assert.equal(result.graduationYear, 2028);
  assert.equal("year" in result, false);
  assert.equal("variant" in result, false);
  assert.equal(basename(result.path, ".pdf"), result.source.variant);
  assert.equal(basename(result.snapshot.sourcePath, ".tex"), result.source.variant);
  assert.equal(result.resumeProfile.education[0].major, "Business Economics");
  assert.equal(Object.isFrozen(result.resumeProfile.education[0]), true);
  assert.deepEqual(result.resumeProfile.experience, []);
  assert.deepEqual(result.resumeProfile.residuals, [{
    evidenceId: "profile.experience",
    section: "experience",
    reason: "structured_row_binding_invalid"
  }]);
  assert.equal(Object.isFrozen(result.resumeProfile), true);
  assert.equal((await stat(result.path)).mode & 0o222, 0);
  assert.equal((await stat(result.snapshot.sourcePath)).mode & 0o222, 0);
});

test("builds an untailored standing snapshot under the same provenance contract", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const base = decision(workspace);
  const result = await buildTailoredSnapshot({
    ...base,
    route: "standing",
    tailor: false,
    tailoringState: "not_required",
    evidenceIds: [],
    replacements: [],
    candidate: { ...base.candidate, evidenceIds: [] }
  }, {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    ...fakeCompilerAndInspector({ text: SOURCE_TEXT })
  });

  assert.equal(result.tailoring.applied, false);
  assert.deepEqual(result.tailoring.evidenceIds, []);
  assert.equal(result.source.sha256, result.snapshot.sourceSha256);
  assert.ok(result.sizeBytes > 0);
});

test("snapshot proof rejects conflicting email and graduation identities", async t => {
  const cases = [
    {
      name: "source email",
      source: `${SOURCE_TEXT}\nother@personal.example`,
      inspected: null
    },
    {
      name: "compiled email",
      source: SOURCE_TEXT,
      inspected: `${SOURCE_TEXT.replace("Old verified bullet", REPLACEMENT)}\nother@personal.example`
    },
    {
      name: "source graduation",
      source: `${SOURCE_TEXT}\nExpected graduation: Jun 2027`,
      inspected: null
    },
    {
      name: "compiled graduation",
      source: SOURCE_TEXT,
      inspected: `${SOURCE_TEXT.replace("Old verified bullet", REPLACEMENT)}\nExpected graduation: Jun 2027`
    }
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async t => {
      const workspace = await makeWorkspace(fixture.source);
      t.after(() => rm(workspace.root, { recursive: true, force: true }));
      const rawDecision = decision(workspace, {
        candidate: {
          ...decision(workspace).candidate,
          sourceSha256: sha256(fixture.source)
        },
        evidenceIndex: evidenceIndex(fixture.source)
      });
      await assert.rejects(
        buildTailoredSnapshot(rawDecision, {
          sourceRoot: workspace.sourceRoot,
          renderedRoot: workspace.renderedRoot,
          applicationsRoot: workspace.applicationsRoot,
          ...fakeCompilerAndInspector({
            text: fixture.inspected ?? fixture.source.replace("Old verified bullet", REPLACEMENT)
          })
        }),
        /selection binding|identity|graduation|email/i
      );
    });
  }
});

test("duplicate profile evidence cannot emit duplicate final resume rows", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const index = evidenceIndex();
  index.items["profile.education.duplicate"] = structuredClone(index.items["profile.education"]);
  const result = await buildTailoredSnapshot(decision(workspace, { evidenceIndex: index }), {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    ...fakeCompilerAndInspector()
  });

  assert.deepEqual(result.resumeProfile.education, []);
  assert.deepEqual(
    result.resumeProfile.residuals.filter(item => item.section === "education"),
    [
      { evidenceId: "profile.education", section: "education", reason: "structured_row_duplicate_evidence" },
      { evidenceId: "profile.education.duplicate", section: "education", reason: "structured_row_duplicate_evidence" }
    ]
  );
});

test("malformed profile-bearing evidence becomes a typed residual", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const index = evidenceIndex();
  index.items["profile.malformed"] = {
    verified: true,
    statement: "Synthetic malformed profile row",
    exactResumeText: "Synthetic malformed profile row",
    profile: null,
    profileBinding: {}
  };
  const result = await buildTailoredSnapshot(decision(workspace, { evidenceIndex: index }), {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    ...fakeCompilerAndInspector()
  });

  assert.deepEqual(result.resumeProfile.residuals.find(item => item.evidenceId === "profile.malformed"), {
    evidenceId: "profile.malformed",
    section: "unknown",
    reason: "structured_row_binding_invalid"
  });
});

test("standing source macros produce only final-PDF-verified profile rows", async t => {
  const sourceText = String.raw`student@school.example
\section{Education}
\orgline{Synthetic University}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}
\orgline{Synthetic Company}{Remote}
\roleline{Operations Intern}{Jun 2026--Present}`;
  const finalText = [
    "student@school.example",
    "Education",
    "Synthetic University Los Angeles, CA",
    "Bachelor of Arts in Business Economics Sep 2024 – Jun 2028",
    "Professional Experience",
    "Synthetic Company Remote",
    "Operations Intern Jun 2026 – Present"
  ].join("\n");

  for (const [name, inspectedText, expectedExperience, expectedResiduals] of [
    [
      "verified rows",
      finalText,
      [{
        organization: "Synthetic Company",
        title: "Operations Intern",
        startDate: "Jun 2026",
        endDate: "Present"
      }],
      []
    ],
    [
      "missing rendered field",
      finalText.replace("Operations Intern", "Different Title"),
      [],
      [{
        evidenceId: "source.experience.1",
        section: "experience",
        reason: "structured_row_not_found_in_final_resume"
      }]
    ]
  ]) {
    await t.test(name, async t => {
      const workspace = await makeWorkspace(sourceText);
      t.after(() => rm(workspace.root, { recursive: true, force: true }));
      const base = decision(workspace);
      const result = await buildTailoredSnapshot({
        ...base,
        route: "standing",
        tailor: false,
        tailoringState: "not_required",
        evidenceIds: [],
        replacements: [],
        candidate: {
          ...base.candidate,
          sourceSha256: sha256(sourceText),
          evidenceIds: []
        },
        evidenceIndex: { sourceText, editableSpans: [], items: {} }
      }, {
        sourceRoot: workspace.sourceRoot,
        renderedRoot: workspace.renderedRoot,
        applicationsRoot: workspace.applicationsRoot,
        ...fakeCompilerAndInspector({ text: inspectedText })
      });

      assert.deepEqual(result.resumeProfile.education, [{
        institution: "Synthetic University",
        degree: "Bachelor of Arts",
        major: "Business Economics",
        startDate: "Sep 2024",
        endDate: "Jun 2028"
      }]);
      assert.deepEqual(result.resumeProfile.experience, expectedExperience);
      assert.deepEqual(result.resumeProfile.residuals, expectedResiduals);
    });
  }
});

test("an omitted snapshot date uses the injected clock", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const fakes = fakeCompilerAndInspector();
  const withoutDate = decision(workspace);
  delete withoutDate.job.snapshotDate;
  const result = await buildTailoredSnapshot(withoutDate, {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    compiler: fakes.compiler,
    inspectPdf: fakes.inspectPdf,
    clock: () => new Date("2026-10-02T12:00:00.000Z")
  });
  assert.match(result.path, /applications\/2026-10-02-example-company-business-analyst-intern\//);
});

test("fails closed for files outside the source root and invalid final PDFs", async t => {
  const workspace = await makeWorkspace();
  t.after(async () => {
    await chmod(workspace.sourcePath, 0o600).catch(() => {});
    await rm(workspace.root, { recursive: true, force: true });
  });
  const outside = join(workspace.root, "outside.tex");
  await writeFile(outside, SOURCE_TEXT);

  await assert.rejects(
    buildTailoredSnapshot(decision(workspace, {
      candidate: { ...decision(workspace).candidate, sourcePath: outside }
    }), {
      sourceRoot: workspace.sourceRoot,
      renderedRoot: workspace.renderedRoot,
      applicationsRoot: workspace.applicationsRoot,
      ...fakeCompilerAndInspector()
    }),
    /source root/i
  );

  for (const fixture of [
    { pageCount: 2, text: SOURCE_TEXT.replace("Old verified bullet", REPLACEMENT), pattern: /one page/i },
    { pageCount: 1, text: "Jun 2028 without selected identity", pattern: /identity|email/i },
    { pageCount: 1, text: "student@school.example with no education marker", pattern: /identity|graduation/i },
    { pageCount: 1, text: SOURCE_TEXT.replace("student@school.example", "student@school.example.evil").replace("Old verified bullet", REPLACEMENT), pattern: /identity|email/i },
    { pageCount: 1, text: SOURCE_TEXT.replace("Jun 2028", "Jun 20280").replace("Old verified bullet", REPLACEMENT), pattern: /identity|graduation/i },
    { pageCount: 1, text: SOURCE_TEXT.replace("Old verified bullet", REPLACEMENT), corruptHash: true, pattern: /hash/i }
  ]) {
    const isolated = await makeWorkspace();
    t.after(() => rm(isolated.root, { recursive: true, force: true }));
    const fakes = fakeCompilerAndInspector(fixture);
    await assert.rejects(
      buildTailoredSnapshot(decision(isolated), {
        sourceRoot: isolated.sourceRoot,
        renderedRoot: isolated.renderedRoot,
        applicationsRoot: isolated.applicationsRoot,
        compiler: fakes.compiler,
        inspectPdf: fakes.inspectPdf
      }),
      fixture.pattern
    );
  }

  await assert.rejects(
    buildTailoredSnapshot(decision(workspace), {
      sourceRoot: workspace.sourceRoot,
      renderedRoot: workspace.renderedRoot,
      applicationsRoot: workspace.renderedRoot,
      ...fakeCompilerAndInspector()
    }),
    /standing resume roots/i
  );
});

test("tailoring resolution exposes and accepts only the selected candidate evidence allowlist", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const allowedClaim = "Allowed verified claim for the selected candidate";
  const index = evidenceIndex();
  index.items["evidence.allowed"] = {
    verified: true,
    statement: allowedClaim,
    organization: "synthetic company"
  };
  const selection = awaitingSelection(workspace, {
    candidate: {
      ...awaitingSelection(workspace).candidate,
      evidenceIds: ["evidence.allowed"]
    }
  });
  const requests = [];
  const model = createModelClient({
    async request(request) {
      requests.push(request);
      return JSON.stringify(proposal({
        evidenceIds: ["evidence.allowed"],
        replacements: [{
          ...proposal().replacements[0],
          replacement: allowedClaim,
          evidenceIds: ["evidence.allowed"]
        }]
      }));
    }
  });

  await resolveTailoringDecision(selection, index, {
    model,
    sourceRoot: workspace.sourceRoot
  });

  assert.deepEqual(requests[0].context.evidence, [{
    id: "evidence.allowed",
    statement: allowedClaim,
    organization: "synthetic company"
  }]);

  let outsideCalls = 0;
  const outsideModel = createModelClient({
    async request() {
      outsideCalls += 1;
      return JSON.stringify(proposal());
    }
  });
  await assert.rejects(
    resolveTailoringDecision(selection, index, {
      model: outsideModel,
      sourceRoot: workspace.sourceRoot
    }),
    /selected candidate evidence/i
  );
  assert.equal(outsideCalls, 1);
});

test("selection binding rejects identity, year, variant, source hash, and state drift", async t => {
  const cases = [
    {
      name: "identity track",
      mutate: selection => ({ ...selection, job: { ...selection.job, track: "personal" } })
    },
    {
      name: "graduation year",
      mutate: selection => ({
        ...selection,
        job: { ...selection.job, description: "Applicants must graduate in 2027." }
      })
    },
    {
      name: "source hash",
      mutate: selection => ({
        ...selection,
        candidate: { ...selection.candidate, sourceSha256: "0".repeat(64) }
      })
    },
    {
      name: "noncanonical source path",
      mutate: selection => ({
        ...selection,
        candidate: {
          ...selection.candidate,
          sourcePath: `${dirname(selection.candidate.sourcePath)}/./BA.tex`
        }
      })
    },
    {
      name: "tailoring state",
      mutate: selection => ({ ...selection, tailoringState: "not_required" })
    },
    {
      name: "malformed job evidence",
      mutate: selection => ({
        ...selection,
        job: { ...selection.job, description: { graduationYear: 2027 } }
      })
    },
    {
      name: "blank job identity",
      mutate: selection => ({ ...selection, job: { ...selection.job, title: "   " } })
    }
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async t => {
      const workspace = await makeWorkspace();
      t.after(() => rm(workspace.root, { recursive: true, force: true }));
      let modelCalls = 0;
      const model = createModelClient({
        async request() {
          modelCalls += 1;
          return JSON.stringify(proposal());
        }
      });
      await assert.rejects(
        resolveTailoringDecision(fixture.mutate(awaitingSelection(workspace)), evidenceIndex(), {
          model,
          sourceRoot: workspace.sourceRoot
        }),
        /selection binding/i
      );
      assert.equal(modelCalls, 0);
    });
  }

  await t.test("variant source", async t => {
    const workspace = await makeWorkspace(SOURCE_TEXT, "OTHER.tex");
    t.after(() => rm(workspace.root, { recursive: true, force: true }));
    let modelCalls = 0;
    const model = createModelClient({
      async request() {
        modelCalls += 1;
        return JSON.stringify(proposal());
      }
    });
    const selection = awaitingSelection(workspace, {
      candidate: {
        ...awaitingSelection(workspace).candidate,
        sourcePath: workspace.sourcePath
      }
    });
    await assert.rejects(
      resolveTailoringDecision(selection, evidenceIndex(), {
        model,
        sourceRoot: workspace.sourceRoot
      }),
      /selection binding/i
    );
    assert.equal(modelCalls, 0);
  });
});

test("snapshot construction revalidates candidate evidence ownership", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  let compilerCalls = 0;
  const fakes = fakeCompilerAndInspector();

  await assert.rejects(
    buildTailoredSnapshot(decision(workspace, {
      candidate: {
        ...decision(workspace).candidate,
        evidenceIds: ["evidence.different"]
      }
    }), {
      sourceRoot: workspace.sourceRoot,
      renderedRoot: workspace.renderedRoot,
      applicationsRoot: workspace.applicationsRoot,
      async compiler(specification) {
        compilerCalls += 1;
        return fakes.compiler(specification);
      },
      inspectPdf: fakes.inspectPdf
    }),
    /selected candidate evidence/i
  );
  assert.equal(compilerCalls, 0);
});

test("editable spans must cover a parser-proven complete claim container", () => {
  const sourceText = `Prefix ${SOURCE_TEXT} Suffix`;
  const start = sourceText.indexOf("Old verified bullet");
  const index = evidenceIndex(sourceText);
  index.editableSpans = [editableClaimSpan(sourceText)];
  assert.throws(
    () => validateTailoring(proposal({
      replacements: [{
        ...proposal().replacements[0],
        start,
        end: start + "Old verified bullet".length
      }]
    }), index, selectedEvidence()),
    /claim container/i
  );
});

test("snapshot source is read-only before compile and must remain byte-identical", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  let compilerMode;
  const stable = fakeCompilerAndInspector();
  await buildTailoredSnapshot(decision(workspace), {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    async compiler(specification) {
      compilerMode = (await stat(specification.sourcePath)).mode;
      return stable.compiler(specification);
    },
    inspectPdf: stable.inspectPdf
  });
  assert.equal(compilerMode & 0o222, 0);

  const mutatedWorkspace = await makeWorkspace();
  t.after(() => rm(mutatedWorkspace.root, { recursive: true, force: true }));
  let compiledSource;
  await assert.rejects(
    buildTailoredSnapshot(decision(mutatedWorkspace), {
      sourceRoot: mutatedWorkspace.sourceRoot,
      renderedRoot: mutatedWorkspace.renderedRoot,
      applicationsRoot: mutatedWorkspace.applicationsRoot,
      async compiler({ sourcePath, outputPath }) {
        await chmod(sourcePath, 0o600);
        compiledSource = `${await readFile(sourcePath, "utf8")}\nInjected after validation`;
        await writeFile(sourcePath, compiledSource);
        await writeFile(outputPath, `%PDF-synthetic\n${compiledSource}`);
      },
      async inspectPdf(path) {
        const contents = await readFile(path);
        return { path, sha256: sha256(contents), pageCount: 1, text: compiledSource };
      }
    }),
    /snapshot source.*changed|immutable snapshot source/i
  );
});

test("every tailored claim must appear exactly once in extracted PDF text", async t => {
  for (const [name, text] of [
    ["missing", SOURCE_TEXT],
    ["duplicated", SOURCE_TEXT.replace("Old verified bullet", `${REPLACEMENT}\n${REPLACEMENT}`)]
  ]) {
    await t.test(name, async t => {
      const workspace = await makeWorkspace();
      t.after(() => rm(workspace.root, { recursive: true, force: true }));
      await assert.rejects(
        buildTailoredSnapshot(decision(workspace), {
          sourceRoot: workspace.sourceRoot,
          renderedRoot: workspace.renderedRoot,
          applicationsRoot: workspace.applicationsRoot,
          ...fakeCompilerAndInspector({ text })
        }),
        /tailored claim/i
      );
    });
  }
});

test("an empty compiler output cannot produce a prepared resume artifact", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  await assert.rejects(
    buildTailoredSnapshot(decision(workspace), {
      sourceRoot: workspace.sourceRoot,
      renderedRoot: workspace.renderedRoot,
      applicationsRoot: workspace.applicationsRoot,
      async compiler({ outputPath }) {
        await writeFile(outputPath, Buffer.alloc(0));
      },
      async inspectPdf(path) {
        return {
          path,
          sha256: sha256(Buffer.alloc(0)),
          pageCount: 1,
          text: SOURCE_TEXT.replace("Old verified bullet", REPLACEMENT)
        };
      }
    }),
    /empty|size/i
  );
});

test("profile fields cannot use a substring of the verified canonical field", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const index = evidenceIndex();
  index.items["profile.education"].profile.major = "Economics";
  const result = await buildTailoredSnapshot(decision(workspace, { evidenceIndex: index }), {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    ...fakeCompilerAndInspector()
  });

  assert.deepEqual(result.resumeProfile.education, []);
  assert.deepEqual(result.resumeProfile.residuals.find(item => item.evidenceId === "profile.education"), {
    evidenceId: "profile.education",
    section: "education",
    reason: "structured_row_binding_invalid"
  });
});

test("overlapping occurrences make a verified profile row ambiguous", async t => {
  const sourceText = `${SOURCE_TEXT}\nabababa`;
  const workspace = await makeWorkspace(sourceText);
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const index = evidenceIndex(sourceText);
  index.items["profile.overlap"] = {
    verified: true,
    statement: "Synthetic overlapping row",
    exactResumeText: "ababa",
    profile: {
      section: "education",
      institution: "a",
      degree: "b",
      major: "a",
      startDate: "b",
      endDate: "a"
    },
    profileBinding: {
      version: "canonical_field_spans_v1",
      rowSha256: sha256("ababa"),
      fields: {
        institution: { start: 0, end: 1, expected: "a" },
        degree: { start: 1, end: 2, expected: "b" },
        major: { start: 2, end: 3, expected: "a" },
        startDate: { start: 3, end: 4, expected: "b" },
        endDate: { start: 4, end: 5, expected: "a" }
      }
    }
  };
  const rawDecision = decision(workspace, {
    candidate: {
      ...decision(workspace).candidate,
      sourceSha256: sha256(sourceText)
    },
    evidenceIndex: index
  });
  const result = await buildTailoredSnapshot(rawDecision, {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    ...fakeCompilerAndInspector({ text: sourceText.replace("Old verified bullet", REPLACEMENT) })
  });

  assert.equal(result.resumeProfile.education.some(row => row.evidenceId === "profile.overlap"), false);
  assert.deepEqual(result.resumeProfile.residuals.find(item => item.evidenceId === "profile.overlap"), {
    evidenceId: "profile.overlap",
    section: "education",
    reason: "structured_row_ambiguous_in_final_resume"
  });
});

test("pdfLaTeX compiler passes fixed arguments without a shell", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdflatex-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, "resume.tex");
  const outputPath = join(root, "resume.pdf");
  await writeFile(sourcePath, "synthetic source");
  const calls = [];
  const compiler = createPdfLatexCompiler({
    executable: "/synthetic/bin/pdflatex",
    async runProcess(specification) {
      calls.push(specification);
      await writeFile(outputPath, "%PDF-synthetic");
      return { code: 0, timedOut: false, overflow: false };
    }
  });

  await compiler({ sourcePath, outputPath });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executable, "/synthetic/bin/pdflatex");
  assert.equal(calls[0].shell, false);
  assert.deepEqual(calls[0].arguments.slice(0, 5), [
    "-interaction=nonstopmode",
    "-halt-on-error",
    "-file-line-error",
    "-no-shell-escape",
    `-output-directory=${dirname(outputPath)}`
  ]);
  assert.equal(calls[0].arguments.at(-1), basename(sourcePath));
  assert.equal(calls[0].environment.openin_any, "p");
  assert.equal(calls[0].environment.openout_any, "p");
});

test("tailoring text is escaped before TeX compilation and TeX macros are refused outright", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const macroText = String.raw`Improved results by 25% & tried \input{/private/file}`;
  const index = evidenceIndex();
  index.items["evidence.bullet"].statement = macroText;
  // Backslashes and braces never reach the escaper: the validator fails closed first.
  assert.throws(() => validateTailoring(proposal({
    replacements: [{ ...proposal().replacements[0], replacement: macroText }]
  }), index, selectedEvidence()), /plain text/i);
  const unsafeText = "Improved results by 25% & tried #input_file at $3";
  index.items["evidence.bullet"].statement = unsafeText;
  const tailoredProposal = proposal({
    replacements: [{ ...proposal().replacements[0], replacement: unsafeText }]
  });
  const fakes = fakeCompilerAndInspector({
    text: SOURCE_TEXT.replace("Old verified bullet", unsafeText)
  });
  const result = await buildTailoredSnapshot(decision(workspace, {
    replacements: tailoredProposal.replacements,
    evidenceIndex: index
  }), {
    sourceRoot: workspace.sourceRoot,
    renderedRoot: workspace.renderedRoot,
    applicationsRoot: workspace.applicationsRoot,
    compiler: fakes.compiler,
    inspectPdf: fakes.inspectPdf
  });
  const snapshotSource = await readFile(result.snapshot.sourcePath, "utf8");
  assert.match(snapshotSource, /25\\% \\& tried \\#input\\_file at \\\$3/);
});

test("pdfLaTeX process bounds settle promptly and terminate child processes", async () => {
  const started = Date.now();
  const timeout = await runPdfLatexProcess({
    executable: process.execPath,
    arguments: ["-e", "setTimeout(() => {}, 3000)"],
    cwd: tmpdir(),
    shell: false,
    timeoutMs: 50,
    maxOutputBytes: 4096
  });
  assert.equal(timeout.timedOut, true);
  assert.ok(Date.now() - started < 1000);

  const overflowStarted = Date.now();
  const overflow = await runPdfLatexProcess({
    executable: process.execPath,
    arguments: ["-e", 'process.stdout.write("x".repeat(8192)); setTimeout(() => {}, 3000)'],
    cwd: tmpdir(),
    shell: false,
    timeoutMs: 3000,
    maxOutputBytes: 64
  });
  assert.equal(overflow.overflow, true);
  assert.ok(Date.now() - overflowStarted < 1000);
  await delay(25);
});

test("a second snapshot of the same job the same day gets a numbered directory instead of failing", async t => {
  const workspace = await makeWorkspace();
  t.after(() => rm(workspace.root, { recursive: true, force: true }));
  const build = () => buildTailoredSnapshot(decision(workspace, {
    tailor: false, route: "standing", tailoringState: "not_required", evidenceIds: [], replacements: [],
    evidenceIndex: { sourceText: SOURCE_TEXT, editableSpans: [], items: {} }
  }), {
    sourceRoot: workspace.sourceRoot, renderedRoot: workspace.renderedRoot, applicationsRoot: workspace.applicationsRoot,
    ...fakeCompilerAndInspector({ text: SOURCE_TEXT })
  });
  const first = await build();
  const second = await build();
  assert.match(first.path, /\/edu-ba-2028\/BA\.pdf$/);
  assert.match(second.path, /\/edu-ba-2028-2\/BA\.pdf$/);
});

test("proposeTailoring keeps valid rewrites, drops invalid ones, and reports an empty proposal with reasons", async () => {
  const good = { ...proposal().replacements[0], replacement: "Covered 12 verified records with a synthetic process", evidenceIds: [] };
  // A longer rewrite is allowed (the length cap was deleted; the page gates own layout); a rewrite
  // that drops most of the bullet is still rejected.
  const tooLong = { ...proposal().replacements[0], replacement: "Covered", evidenceIds: [] };
  const longer = { ...proposal().replacements[0], replacement: "Covered 12 verified records with a synthetic process ".repeat(4).trim(), evidenceIds: [] };
  const mixed = createModelClient({ request: async () => JSON.stringify({ variant: "BA", tailor: true, evidenceIds: [], replacements: [good, tooLong] }) });
  const result = await proposeTailoring({ title: "Analyst Intern" }, evidenceIndex(), { model: mixed, variant: "BA", ...selectedEvidence() });
  assert.equal(result.replacements.length, 1);
  assert.deepEqual(result.dropped, ["Replacement length is out of bounds."]);
  const allBad = createModelClient({ request: async () => JSON.stringify({ variant: "BA", tailor: true, evidenceIds: [], replacements: [tooLong] }) });
  await assert.rejects(
    proposeTailoring({ title: "Analyst Intern" }, evidenceIndex(), { model: allBad, variant: "BA", ...selectedEvidence() }),
    error => error.code === "TAILORING_EMPTY" && error.reasons[0] === "Replacement length is out of bounds."
  );
});
