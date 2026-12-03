import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { createModelClient } from "../../src/controller/model-client.js";
import { prepareResume, prepareStandingResume } from "../../src/controller/native-host.js";
import { provesSelectedResumeText } from "../../src/controller/tailoring.js";

const email = "student@university.example";
function fixture(text, year = 2028) {
  return {
    request: { job: { title: "Product Manager Intern" }, track: "edu", identity: { email } },
    dependencies: {
      resumeTools: {
        classifyRole: () => ({ status: "selected", role: "pm" }),
        selectGraduationYear: () => year,
        selectStandingResume: () => "/synthetic/PM.pdf"
      },
      fileTools: { inspectPdf: async () => ({ path: "/synthetic/PM.pdf", label: "PM.pdf", sha256: "a".repeat(64), sizeBytes: 1024, pageCount: 1, text }) }
    }
  };
}

test("standing resume proves exact selected email and actual selected graduation year", async () => {
  for (const year of [2027, 2028]) {
    const { request, dependencies } = fixture(`${email}\nEducation\nSynthetic University | Bachelor of Arts | Sep 2024--Jun ${year}`, year);
    const result = await prepareStandingResume(request, dependencies);
    assert.equal(result.graduationYear, year);
    assert.equal(result.identity.emailSha256, createHash("sha256").update(email).digest("hex"));
    assert.equal(JSON.stringify(result).includes(email), false);
  }
});

for (const [name, text] of [
  ["suffix-only email", `${email}.attacker.invalid\nExpected graduation: June 2028`],
  ["prefix-only email", `other-${email}\nExpected graduation: June 2028`],
  ["conflicting email", `${email} other@personal.example\nExpected graduation: June 2028`],
  ["different year", `${email}\nExpected graduation: June 2027`],
  ["missing graduation", `${email}\nExperience\nIntern June 2028`],
  ["conflicting graduation", `${email}\nExpected graduation: June 2027 or June 2028`],
  ["unrelated university date", `${email}\nExperience\nSynthetic University conference attendee June 2028`],
  ["education award date", `${email}\nEducation\nSynthetic University\nAward recipient June 2028`],
  ["unbounded graduation year", `${email}\nExpected graduation: June 20280`]
]) test(`standing resume rejects ${name} without leaking inspected text`, async () => {
  const { request, dependencies } = fixture(text);
  await assert.rejects(prepareStandingResume(request, dependencies), error => {
    assert.equal(error.message.includes(email), false);
    assert.equal(error.message.includes(text), false);
    return true;
  });
});

test("native Task14 preparation deterministically snapshots a standing resume with a verified profile", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-resume-task14-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "variants", "src");
  const renderedRoot = join(root, "variants", "rendered");
  const applicationsRoot = join(root, "applications");
  await Promise.all([
    mkdir(sourceRoot, { recursive: true }),
    mkdir(renderedRoot, { recursive: true }),
    mkdir(applicationsRoot, { recursive: true })
  ]);
  const sourcePath = join(sourceRoot, "BA.tex");
  const sourceText = String.raw`${email}
\section{Education}
\orgline{Synthetic University}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}
\orgline{Synthetic Company}{Remote}
\roleline{Operations Intern}{Jun 2026--Present}`;
  const finalText = sourceText
    .replace(/\\section\{([^{}]+)\}/g, "$1")
    .replace(/\\(?:orgline|roleline)\{([^{}]+)\}\{([^{}]+)\}/g, "$1 $2")
    .replace(/--/g, " – ");
  await writeFile(sourcePath, sourceText);
  let modelCalls = 0;
  const result = await prepareResume({
    job: {
      employer: "Example Company",
      title: "Business Analyst Intern",
      description: "Applicants graduating in 2028 may apply."
    },
    track: "edu",
    identity: { email }
  }, {
    resumeTools: {
      classifyRole: () => ({ status: "selected", role: "ba", candidates: ["ba"] }),
      selectGraduationYear: () => 2028,
      selectStandingResume: () => join(renderedRoot, "BA.pdf")
    },
    sourceRoot,
    renderedRoot,
    applicationsRoot,
    alwaysTailor: false,
    model: {
      async completeJson() {
        modelCalls += 1;
        throw new Error("model must not be called");
      }
    },
    async compiler({ sourcePath: snapshotSource, outputPath }) {
      await writeFile(outputPath, `%PDF-synthetic\n${await readFile(snapshotSource, "utf8")}`);
    },
    async inspectPdf(path) {
      const contents = await readFile(path);
      return {
        path,
        label: "BA.pdf",
        sha256: createHash("sha256").update(contents).digest("hex"),
        sizeBytes: contents.length,
        pageCount: 1,
        text: finalText
      };
    }
  });

  assert.equal(modelCalls, 0);
  assert.equal(result.source.variant, "BA");
  assert.equal(result.tailoring.applied, false);
  assert.deepEqual(result.resumeProfile.education, [{
    institution: "Synthetic University",
    degree: "Bachelor of Arts",
    major: "Business Economics",
    startDate: "Sep 2024",
    endDate: "Jun 2028"
  }]);
  assert.deepEqual(result.resumeProfile.residuals, []);
});

test("native Task14 preparation fails closed when ambiguous routing has no injected model", async () => {
  await assert.rejects(
    prepareResume({
      job: { employer: "Example Company", title: "Strategy Intern", description: "General strategy work." },
      track: "edu",
      identity: { email }
    }, {
      resumeTools: {
        classifyRole: () => ({ status: "tailoring_required", role: null, candidates: [] }),
        selectGraduationYear: () => 2028,
        selectStandingResume: ({ role }) => `/synthetic/${role}.pdf`
      },
      async loadCandidates() {
        return [{
          variant: "BA",
          role: "ba",
          track: "edu",
          year: 2028,
          framing: "corporate",
          summary: "Synthetic business analysis evidence",
          sourcePath: "/synthetic/BA.tex",
          sourceSha256: "a".repeat(64),
          email,
          graduationMarker: "2028",
          evidenceIds: []
        }];
      }
    }),
    /model.*required|configuration unavailable/i
  );
});

test("native Task14 preparation resolves an injected evidence-bound tailoring route", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-resume-tailoring-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "variants", "src");
  const renderedRoot = join(root, "variants", "rendered");
  const applicationsRoot = join(root, "applications");
  await Promise.all([
    mkdir(sourceRoot, { recursive: true }),
    mkdir(renderedRoot, { recursive: true }),
    mkdir(applicationsRoot, { recursive: true })
  ]);
  const sourceText = String.raw`${email}
\section{Education}
\orgline{Synthetic University}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}
\orgline{Synthetic Company}{Remote}
\roleline{Operations Intern}{Jun 2026--Present}
\item Old verified bullet`;
  const sourcePath = join(sourceRoot, "BA.tex");
  await writeFile(sourcePath, sourceText);
  const start = sourceText.indexOf("Old verified bullet");
  const containerStart = sourceText.lastIndexOf("\n", start) + 1;
  const replacement = "Built a verified synthetic process";
  const tasks = [];
  const model = createModelClient({
    async request(request) {
      tasks.push(request.task);
      if (request.task === "resume_selection") {
        return JSON.stringify({ variant: "BA", tailor: true, evidenceIds: [], replacements: [] });
      }
      return JSON.stringify({
        variant: "BA",
        tailor: true,
        evidenceIds: ["evidence.selected"],
        replacements: [{
          start,
          end: start + "Old verified bullet".length,
          expected: "Old verified bullet",
          replacement,
          evidenceIds: ["evidence.selected"]
        }]
      });
    }
  });
  const result = await prepareResume({
    job: { employer: "Example Company", title: "Strategy Intern", description: "Use verified evidence." },
    track: "edu",
    identity: { email }
  }, {
    resumeTools: {
      classifyRole: () => ({ status: "tailoring_required", role: null, candidates: [] }),
      selectGraduationYear: () => 2028,
      selectStandingResume: () => join(renderedRoot, "BA.pdf")
    },
    sourceRoot,
    renderedRoot,
    applicationsRoot,
    model,
    async loadCandidates() {
      return [{
        variant: "BA",
        role: "ba",
        track: "edu",
        year: 2028,
        framing: "corporate",
        summary: "Synthetic business analysis evidence",
        sourcePath,
        sourceSha256: createHash("sha256").update(sourceText).digest("hex"),
        email,
        graduationMarker: "2028",
        evidenceIds: ["evidence.selected"]
      }];
    },
    async loadEvidence() {
      return {
        sourceText,
        editableSpans: [{
          start,
          end: start + "Old verified bullet".length,
          expected: "Old verified bullet",
          containerStart,
          containerEnd: sourceText.length,
          containerExpected: String.raw`\item Old verified bullet`,
          parser: "latex_item",
          organization: "synthetic company"
        }],
        items: {
          "evidence.selected": {
            verified: true,
            statement: replacement,
            organization: "synthetic company"
          }
        }
      };
    },
    async compiler({ sourcePath: snapshotSource, outputPath }) {
      await writeFile(outputPath, `%PDF-synthetic\n${await readFile(snapshotSource, "utf8")}`);
    },
    async inspectPdf(path) {
      const contents = await readFile(path);
      const tailoredSource = await readFile(join(applicationsRoot, "2026-09-13-example-company-strategy-intern", "edu-ba-2028", "BA.tex"), "utf8");
      const text = tailoredSource
        .replace(/\\section\{([^{}]+)\}/g, "$1")
        .replace(/\\(?:orgline|roleline)\{([^{}]+)\}\{([^{}]+)\}/g, "$1 $2")
        .replace(/\\item\s*/g, "")
        .replace(/--/g, " – ");
      return {
        path,
        label: "BA.pdf",
        sha256: createHash("sha256").update(contents).digest("hex"),
        sizeBytes: contents.length,
        pageCount: 1,
        text
      };
    },
    clock: () => new Date("2026-09-13T12:00:00.000Z")
  });

  assert.deepEqual(tasks, ["resume_selection", "resume_tailoring"]);
  assert.equal(result.tailoring.applied, true);
  assert.deepEqual(result.tailoring.evidenceIds, ["evidence.selected"]);
  assert.deepEqual(result.resumeProfile.residuals, []);
});

test("a clean role classification still runs the tailoring pass when a model is configured", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-resume-always-tailor-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "variants", "src");
  const renderedRoot = join(root, "variants", "rendered");
  const applicationsRoot = join(root, "applications");
  await Promise.all([mkdir(sourceRoot, { recursive: true }), mkdir(renderedRoot, { recursive: true }), mkdir(applicationsRoot, { recursive: true })]);
  const sourceText = String.raw`${email}
\section{Education}
\orgline{Synthetic University}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}
\orgline{Synthetic Company}{Remote}
\roleline{Operations Intern}{Jun 2026--Present}
\item Old verified bullet`;
  const sourcePath = join(sourceRoot, "GTM.tex");
  await writeFile(sourcePath, sourceText);
  const start = sourceText.indexOf("Old verified bullet");
  const containerStart = sourceText.lastIndexOf("\n", start) + 1;
  const replacement = "Built a verified synthetic process";
  const tasks = [];
  const model = createModelClient({
    async request(request) {
      tasks.push(request.task);
      return JSON.stringify({
        variant: "GTM", tailor: true, evidenceIds: ["evidence.selected"],
        replacements: [{ start, end: start + "Old verified bullet".length, expected: "Old verified bullet", replacement, evidenceIds: ["evidence.selected"] }]
      });
    }
  });
  const result = await prepareResume({
    job: { employer: "Example Company", title: "Product Marketing Intern", description: "Clear GTM role." },
    track: "edu",
    identity: { email }
  }, {
    resumeTools: {
      // Decisive: the selector would have returned the standing GTM resume untouched.
      classifyRole: () => ({ status: "selected", role: "gtm", candidates: ["gtm"] }),
      selectGraduationYear: () => 2028,
      selectStandingResume: () => join(renderedRoot, "GTM.pdf")
    },
    sourceRoot, renderedRoot, applicationsRoot, model,
    async loadCandidates() {
      return [{
        variant: "GTM", role: "gtm", track: "edu", year: 2028, framing: "corporate",
        summary: "Synthetic GTM evidence", sourcePath,
        sourceSha256: createHash("sha256").update(sourceText).digest("hex"),
        email, graduationMarker: "2028", evidenceIds: ["evidence.selected"]
      }];
    },
    async loadEvidence() {
      return {
        sourceText,
        editableSpans: [{ start, end: start + "Old verified bullet".length, expected: "Old verified bullet", containerStart, containerEnd: sourceText.length, containerExpected: String.raw`\item Old verified bullet`, parser: "latex_item", organization: "synthetic company" }],
        items: { "evidence.selected": { verified: true, statement: replacement, organization: "synthetic company" } }
      };
    },
    async compiler({ sourcePath: snapshotSource, outputPath }) {
      await writeFile(outputPath, `%PDF-synthetic\n${await readFile(snapshotSource, "utf8")}`);
    },
    async inspectPdf(path) {
      const contents = await readFile(path);
      const tailoredSource = await readFile(join(applicationsRoot, "2026-09-13-example-company-product-marketing-intern", "edu-gtm-2028", "GTM.tex"), "utf8");
      const text = tailoredSource
        .replace(/\\section\{([^{}]+)\}/g, "$1")
        .replace(/\\(?:orgline|roleline)\{([^{}]+)\}\{([^{}]+)\}/g, "$1 $2")
        .replace(/\\item\s*/g, "")
        .replace(/--/g, " – ");
      return { path, label: "GTM.pdf", sha256: createHash("sha256").update(contents).digest("hex"), sizeBytes: contents.length, pageCount: 1, text };
    },
    clock: () => new Date("2026-09-13T12:00:00Z")
  });
  // Selection never needed the model (route stayed "standing"); tailoring did.
  assert.deepEqual(tasks, ["resume_tailoring"]);
  assert.equal(result.source.variant, "GTM");
  assert.equal(result.tailoring.applied, true);
  assert.deepEqual(result.tailoring.evidenceIds, ["evidence.selected"]);
  assert.equal((await readFile(result.snapshot.sourcePath, "utf8")).includes(replacement), true);
});

test("the resume source proof accepts the address wrapped in LaTeX href/underline macros", async () => {
  const wrapped = String.raw`\href{mailto:${email}}{\underline{${email}}} \textbar{}
\section{Education}
\orgline{Example State University (ESU)}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}`;
  assert.equal(provesSelectedResumeText(wrapped, email, 2028), true);
  assert.equal(provesSelectedResumeText(wrapped, email, 2027), false);
  assert.equal(provesSelectedResumeText(wrapped.replace(email, `other-${email}`), email, 2028), false);
});

test("a two-page compile retries the tailoring once with a shorter budget", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-resume-overflow-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "variants", "src");
  const renderedRoot = join(root, "variants", "rendered");
  const applicationsRoot = join(root, "applications");
  await Promise.all([mkdir(sourceRoot, { recursive: true }), mkdir(renderedRoot, { recursive: true }), mkdir(applicationsRoot, { recursive: true })]);
  const sourceText = String.raw`${email}
\section{Education}
\orgline{Synthetic University}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}
\orgline{Synthetic Company}{Remote}
\roleline{Operations Intern}{Jun 2026--Present}
\item Old verified bullet about a synthetic process`;
  const sourcePath = join(sourceRoot, "PM.tex");
  await writeFile(sourcePath, sourceText);
  const expected = "Old verified bullet about a synthetic process";
  const start = sourceText.indexOf(expected);
  const requests = [];
  const model = createModelClient({
    async request(request) {
      requests.push(request);
      const replacement = requests.length === 1 ? "Ran a synthetic process as a verified bullet" : "Ran a synthetic process";
      return JSON.stringify({ variant: "PM", tailor: true, evidenceIds: [], replacements: [{ start, end: start + expected.length, expected, replacement, evidenceIds: [] }] });
    }
  });
  let inspections = 0;
  const result = await prepareResume({
    job: { employer: "Example Company", title: "Product Manager Intern", description: "Clear PM role." },
    track: "edu",
    identity: { email }
  }, {
    resumeTools: {
      classifyRole: () => ({ status: "selected", role: "pm", candidates: ["pm"] }),
      selectGraduationYear: () => 2028,
      selectStandingResume: () => join(renderedRoot, "PM.pdf")
    },
    sourceRoot, renderedRoot, applicationsRoot, model,
    async loadCandidates() {
      return [{ variant: "PM", role: "pm", track: "edu", year: 2028, framing: "corporate", summary: "Synthetic PM", sourcePath,
        sourceSha256: createHash("sha256").update(sourceText).digest("hex"), email, graduationMarker: "2028", evidenceIds: [] }];
    },
    async loadEvidence() {
      return { sourceText, items: {}, editableSpans: [{ start, end: start + expected.length, expected, containerStart: sourceText.lastIndexOf("\n", start) + 1, containerEnd: sourceText.length, containerExpected: String.raw`\item ${expected}`, parser: "latex_item", organization: "synthetic company" }] };
    },
    async compiler({ sourcePath: snapshotSource, outputPath }) {
      await writeFile(outputPath, `%PDF-synthetic\n${await readFile(snapshotSource, "utf8")}`);
    },
    async inspectPdf(path) {
      inspections += 1;
      const contents = await readFile(path);
      const text = contents.toString("utf8")
        .replace(/\\section\{([^{}]+)\}/g, "$1")
        .replace(/\\(?:orgline|roleline)\{([^{}]+)\}\{([^{}]+)\}/g, "$1 $2")
        .replace(/\\item\s*/g, "")
        .replace(/--/g, " – ");
      return { path, label: "PM.pdf", sha256: createHash("sha256").update(contents).digest("hex"), sizeBytes: contents.length, pageCount: inspections === 1 ? 2 : 1, text };
    },
    clock: () => new Date("2026-09-13T12:00:00Z")
  });
  assert.equal(requests.length, 2);
  assert.match(requests[1].context.rules.at(-1), /second page.*Tighten the rewrites/);
  assert.equal(inspections, 2);
  assert.equal(result.tailoring.applied, true);
  assert.equal((await readFile(result.snapshot.sourcePath, "utf8")).includes("Ran a synthetic process"), true);
});

test("an over-long posting description is truncated for resume judgment instead of failing the run", async () => {
  let seen;
  await prepareResume({
    job: { employer: "Example Company", title: "Business Analyst Intern", description: "x".repeat(30000) },
    track: "edu",
    identity: { email }
  }, {
    resumeTools: {
      classifyRole: job => { seen = job; return { status: "selected", role: "ba", candidates: ["ba"] }; },
      selectGraduationYear: () => 2028,
      selectStandingResume: () => "/synthetic/BA.pdf"
    },
    readSource: async () => { throw new Error("no source"); }
  }).catch(() => {});
  assert.equal(seen.description.length, 20000);
});

test("when every rewrite fails twice the run continues with the standing resume", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-resume-fallback-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "variants", "src");
  const renderedRoot = join(root, "variants", "rendered");
  const applicationsRoot = join(root, "applications");
  await Promise.all([mkdir(sourceRoot, { recursive: true }), mkdir(renderedRoot, { recursive: true }), mkdir(applicationsRoot, { recursive: true })]);
  const sourceText = String.raw`${email}
\section{Education}
\orgline{Synthetic University}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}
\orgline{Synthetic Company}{Remote}
\roleline{Operations Intern}{Jun 2026--Present}
\item Old verified bullet about a synthetic process`;
  const sourcePath = join(sourceRoot, "PM.tex");
  await writeFile(sourcePath, sourceText);
  const expected = "Old verified bullet about a synthetic process";
  const start = sourceText.indexOf(expected);
  const requests = [];
  const model = createModelClient({
    async request(request) {
      requests.push(request);
      return JSON.stringify({ variant: "PM", tailor: true, evidenceIds: [], replacements: [{ start, end: start + expected.length, expected, replacement: "Ran a synthetic process in 900 countries", evidenceIds: [] }] });
    }
  });
  const result = await prepareResume({
    job: { employer: "Example Company", title: "Product Manager Intern", description: "Clear PM role." },
    track: "edu",
    identity: { email }
  }, {
    resumeTools: { classifyRole: () => ({ status: "selected", role: "pm", candidates: ["pm"] }), selectGraduationYear: () => 2028, selectStandingResume: () => join(renderedRoot, "PM.pdf") },
    sourceRoot, renderedRoot, applicationsRoot, model,
    async loadCandidates() {
      return [{ variant: "PM", role: "pm", track: "edu", year: 2028, framing: "corporate", summary: "Synthetic PM", sourcePath,
        sourceSha256: createHash("sha256").update(sourceText).digest("hex"), email, graduationMarker: "2028", evidenceIds: [] }];
    },
    async loadEvidence() {
      return { sourceText, items: {}, editableSpans: [{ start, end: start + expected.length, expected, containerStart: sourceText.lastIndexOf("\n", start) + 1, containerEnd: sourceText.length, containerExpected: String.raw`\item ${expected}`, parser: "latex_item", organization: "synthetic company" }] };
    },
    async compiler({ sourcePath: snapshotSource, outputPath }) {
      await writeFile(outputPath, `%PDF-synthetic\n${await readFile(snapshotSource, "utf8")}`);
    },
    async inspectPdf(path) {
      const contents = await readFile(path);
      const text = contents.toString("utf8").replace(/\\section\{([^{}]+)\}/g, "$1").replace(/\\(?:orgline|roleline)\{([^{}]+)\}\{([^{}]+)\}/g, "$1 $2").replace(/\\item\s*/g, "").replace(/--/g, " – ");
      return { path, label: "PM.pdf", sha256: createHash("sha256").update(contents).digest("hex"), sizeBytes: contents.length, pageCount: 1, text };
    },
    clock: () => new Date("2026-09-13T12:00:00Z")
  });
  assert.equal(requests.length, 2);
  assert.match(requests[1].context.rules.at(-1), /rejected entirely.*outside the verified evidence/);
  assert.equal(result.tailoring.applied, false);
  assert.equal((await readFile(result.snapshot.sourcePath, "utf8")).includes(expected), true);
});

test("a tailoring model failure fails the run instead of applying an untailored resume", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-resume-model-down-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "variants", "src");
  const renderedRoot = join(root, "variants", "rendered");
  const applicationsRoot = join(root, "applications");
  await Promise.all([mkdir(sourceRoot, { recursive: true }), mkdir(renderedRoot, { recursive: true }), mkdir(applicationsRoot, { recursive: true })]);
  const sourceText = String.raw`${email}
\section{Education}
\orgline{Synthetic University}{Los Angeles, CA}
\roleline{Bachelor of Arts in Business Economics}{Sep 2024--Jun 2028}
\section{Professional Experience}
\orgline{Synthetic Company}{Remote}
\roleline{Operations Intern}{Jun 2026--Present}
\item Old verified bullet`;
  const sourcePath = join(sourceRoot, "BA.tex");
  await writeFile(sourcePath, sourceText);
  const start = sourceText.indexOf("Old verified bullet");
  const tasks = [];
  const model = createModelClient({
    async request(request) {
      tasks.push(request.task);
      if (request.task === "resume_selection") return JSON.stringify({ variant: "BA", tailor: true, evidenceIds: [], replacements: [] });
      throw new Error("timed out");
    }
  });
  const attempt = prepareResume({
    job: { employer: "Example Company", title: "Strategy Intern", description: "Use verified evidence." },
    track: "edu",
    identity: { email }
  }, {
    resumeTools: {
      classifyRole: () => ({ status: "tailoring_required", role: null, candidates: [] }),
      selectGraduationYear: () => 2028,
      selectStandingResume: () => join(renderedRoot, "BA.pdf")
    },
    sourceRoot, renderedRoot, applicationsRoot, model,
    async loadCandidates() {
      return [{ variant: "BA", role: "ba", track: "edu", year: 2028, framing: "corporate", summary: "Synthetic", sourcePath,
        sourceSha256: createHash("sha256").update(sourceText).digest("hex"), email, graduationMarker: "2028", evidenceIds: ["evidence.selected"] }];
    },
    async loadEvidence() {
      return { sourceText, editableSpans: [{ start, end: start + 19, expected: "Old verified bullet", containerStart: sourceText.lastIndexOf("\n", start) + 1,
        containerEnd: sourceText.length, containerExpected: String.raw`\item Old verified bullet`, parser: "latex_item", organization: "synthetic company" }],
        items: { "evidence.selected": { verified: true, statement: "x", organization: "synthetic company" } } };
    },
    async compiler({ sourcePath: snapshotSource, outputPath }) {
      await writeFile(outputPath, `%PDF-synthetic\n${await readFile(snapshotSource, "utf8")}`);
    },
    async inspectPdf(path) {
      const contents = await readFile(path);
      const text = sourceText.replace(/\\section\{([^{}]+)\}/g, "$1").replace(/\\(?:orgline|roleline)\{([^{}]+)\}\{([^{}]+)\}/g, "$1 $2")
        .replace(/\\item\s*/g, "").replace(/--/g, " – ");
      return { path, label: "BA.pdf", sha256: createHash("sha256").update(contents).digest("hex"), sizeBytes: contents.length, pageCount: 1, text };
    },
    clock: () => new Date("2026-09-13T12:00:00.000Z")
  });
  await assert.rejects(attempt, /Model request failed/);
  assert.deepEqual(tasks, ["resume_selection", "resume_tailoring"]);
});
