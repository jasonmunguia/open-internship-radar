import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { APPLICANT_IS_EXAMPLE } from "../../src/controller/applicant.js";

import {
  applyFix, catalogThirds, companyName, failingItems, runTailorPipeline, validateClauseReader,
  resolveCompany, resumeFileName, roleTitle,
  validateCompose, validateJdReader
} from "../../src/controller/tailor-pipeline.js";

// ---------- a tiny synthetic world (no Python, no LaTeX) ----------

const catalog = {
  "PM-GLBX-1": { aliases: [], lines: 2, clauses: [{ id: "PM-GLBX-1#1", text: "Closed a deal" }, { id: "PM-GLBX-1#2", text: "built pipeline" }] },
  "PM-ACME-1": { aliases: ["GTM-ACME-3"], lines: 2, clauses: [{ id: "PM-ACME-1#1", text: "Raised money" }] },
  "BA-CLUB-1": { aliases: [], lines: 2, clauses: [{ id: "BA-CLUB-1#1", text: "Analyzed records" }] }
};
const items = [{ id: "J1", line: 3, text: "Own pipeline management" }, { id: "J2", line: 4, text: "Equal opportunity employer" }];

function syntheticWorld(t) {
  return mkdtemp(join(tmpdir(), "pipeline-")).then(async root => {
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "variants"), { recursive: true });
    await mkdir(join(root, "applications"), { recursive: true });
    await mkdir(join(root, "scripts"), { recursive: true });
    await writeFile(join(root, "variants", "clause_catalog.json"), JSON.stringify(catalog));
    await writeFile(join(root, "variants", "bullets.md"), "**PM-GLBX-1** notes\n\n**PM-ACME-1** notes\n\n**BA-CLUB-1** notes\n");
    await writeFile(join(root, "applications", "log.md"), "");
    await writeFile(join(root, "SKILL.md"), "7. **JD tailoring — the pipeline** rules here\n8. next");
    return root;
  });
}

const jdAnswer = {
  requirements: [{ id: "R1", text: "pipeline management", weight: 2 }],
  jd_map: [{ j: "J1", requirements: ["R1"], skip: "" }, { j: "J2", requirements: [], skip: "boilerplate" }],
  must_have_terms: ["Salesforce"]
};
const composeAnswer = {
  decisions: [
    { key: "PM-GLBX-1", decision: "SHIP", reason: "pipeline" },
    { key: "PM-ACME-1", decision: "SHIP", reason: "raise" },
    { key: "BA-CLUB-1", decision: "CUT", reason: "repeat coverage" }
  ],
  title: "COO",
  sections: {
    experience: [{ org: "GLBX", items: [{ id: "PM-GLBX-1", latex: "\\item Closed a deal and built pipeline" }] },
      { org: "ACME", items: [{ id: "PM-ACME-1", latex: "\\item Raised money" }] }],
    projects: []
  },
  skills: "Salesforce, Excel",
  gaps: [],
  mirror_map: [{ jd_phrase: "pipeline management", bullet: "PM-GLBX-1", where: "built pipeline" },
    { jd_phrase: "fundraising", bullet: "PM-ACME-1", where: "Raised money" }]
};

// A process runner that plays the five scripts and pdfLaTeX; `gate` decides each round's verdicts.
function fakeProcesses(gate) {
  let round = -1;
  const calls = [];
  const run = async (executable, args) => {
    const script = String(args[0] ?? "").split("/").at(-1);
    calls.push(script || executable);
    if (script === "split_jd.py") return { code: 0, stdout: JSON.stringify(items), stderr: "" };
    if (script === "compose_select.py") { round += 1; return { code: 0, stdout: "## Requirements\n", stderr: "" }; }
    if (script === "assemble.py") return { code: 0, stdout: "\\section{PROFESSIONAL EXPERIENCE}\nalex@university.edu Jun 2028\n\\section{SKILLS}", stderr: "" };
    if (executable.endsWith("pdflatex")) return { code: 0, stdout: "Output written on resume.pdf (1 page)", stderr: "" };
    if (script === "check_fill.py") return args[1] === "--report" ? { code: 0, stdout: "report", stderr: "" } : gate(round).fill;
    if (script === "check_select.py") return gate(round).select;
    throw new Error(`unexpected ${script}`);
  };
  return { run, calls };
}

function fakePdf() {
  return async path => {
    await writeFile(path, "%PDF-1.4 synthetic").catch(() => {});
    return { pageCount: 1, text: "Alex Applicant alex@university.edu Sep 2024 - Jun 2028" };
  };
}

const pass = { fill: { code: 0, stdout: "OK", stderr: "" }, select: { code: 0, stdout: "PASS", stderr: "" } };

function scriptedModel(handlers) {
  const calls = [];
  return {
    calls,
    async completeJson(request) {
      calls.push(request);
      return handlers(request, calls.length);
    }
  };
}

function baseModel(extra = () => null) {
  return scriptedModel(request => {
    const special = extra(request);
    if (special) return special;
    if (request.task === "resume_pipeline_read" && request.context.role === "JD reader") return jdAnswer;
    if (request.task === "resume_pipeline_read") {
      const ids = request.context.bullets.flatMap(bullet => bullet.clauses.map(clause => clause.id));
      return { clause_map: ids.map(clause => ({ clause, items: clause === "PM-GLBX-1#2" ? ["J1"] : [] })) };
    }
    if (request.task === "resume_pipeline_compose") return composeAnswer;
    throw new Error(`unexpected task ${request.task}`);
  });
}

async function runSynthetic(t, { model, gate = () => pass }) {
  const root = await syntheticWorld(t);
  const processes = fakeProcesses(gate);
  const result = await runTailorPipeline({
    job: { title: "GTM Intern", company: "Acme", description: "Own pipeline management\nEqual opportunity employer" },
    track: "edu", identity: { email: "alex@alt.university.edu" }, graduationYear: 2028
  }, {
    model, resumesRoot: root, skillPath: join(root, "SKILL.md"), runProcess: processes.run,
    inspectPdf: fakePdf(), pdflatex: "/x/pdflatex", python: "/x/python3", log: async () => {},
    clock: () => new Date("2026-10-02T12:00:00")
  });
  return { result, processes, root };
}

// ---------- Stage 1 ----------

test("Stage 1 launches the JD reader and three bullet readers together, re-asking only missing ids", async t => {
  let inFlight = 0;
  let peak = 0;
  const reasks = [];
  const model = {
    calls: [],
    async completeJson(request) {
      this.calls.push(request);
      if (request.task === "resume_pipeline_compose") return composeAnswer;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 20));
      inFlight -= 1;
      const role = request.context.role;
      if (role === "JD reader") return { ...jdAnswer, jd_map: jdAnswer.jd_map.slice(0, 1) };          // J2 missing
      if (role === "JD reader (completion)") { reasks.push(request.context.jd_items.map(item => item.id)); return { jd_map: jdAnswer.jd_map.slice(1) }; }
      const ids = request.context.bullets.flatMap(bullet => bullet.clauses.map(clause => clause.id));
      if (role === "bullet reader (completion)") { reasks.push(request.context.missing_clause_ids); return { clause_map: request.context.missing_clause_ids.map(clause => ({ clause, items: [] })) }; }
      return { clause_map: ids.filter(id => id !== "PM-GLBX-1#2").map(clause => ({ clause, items: [] })) };   // one clause unread
    }
  };
  const { result } = await runSynthetic(t, { model });
  assert.equal(peak, 4, "all four Stage 1 readers were in flight at once");
  assert.deepEqual(reasks.sort(), [["J2"], ["PM-GLBX-1#2"]].sort());
  assert.equal(result.tailoring.gates.check_select, 0);
});

test("a reader that keeps leaving ids out fails closed after two re-asks", async t => {
  const model = baseModel(request => (request.context.role?.startsWith("JD reader") ? { ...jdAnswer, jd_map: jdAnswer.jd_map.slice(0, 1) } : null));
  await assert.rejects(runSynthetic(t, { model }), error => error.code === "JD_READ_INCOMPLETE" && error.detail.includes("J2"));
});

test("reader validation keeps only known ids and reports the rest as missing", () => {
  const jd = validateJdReader({ requirements: [{ id: "R1", text: "x", weight: 9 }], jd_map: [{ j: "J1", requirements: ["R7"], skip: "" }], must_have_terms: [] }, items);
  assert.deepEqual(jd.missing, ["J1", "J2"], "an entry naming an undefined R id is not accepted");
  assert.equal(jd.requirements[0].weight, 3, "weight is capped at 3");
  const clauses = validateClauseReader({ clause_map: [{ clause: "PM-GLBX-1#1", items: ["J9"] }] }, ["PM-GLBX-1#1"], items);
  assert.deepEqual(clauses.missing, ["PM-GLBX-1#1"], "a clause pointing at an unknown J item is re-asked");
  assert.deepEqual(catalogThirds(catalog).map(third => third.length), [1, 1, 1]);
});

// ---------- Stage 2 contract ----------

test("Stage 2 contract: every key decided, page == SHIP set, org placement, cap 4, title", () => {
  assert.deepEqual(validateCompose(composeAnswer, catalog, jdAnswer.requirements).errors, []);
  const broken = structuredClone(composeAnswer);
  broken.decisions = broken.decisions.slice(0, 2);
  broken.title = "CEO";
  broken.sections.experience[0].items.push({ id: "PM-ACME-1", latex: "Raised" });
  broken.sections.projects.push({ org: "GLBX", items: [] });
  const errors = validateCompose(broken, catalog, jdAnswer.requirements).errors.join(" | ");
  for (const expected of ["BA-CLUB-1: no SHIP/CUT decision", "title must be COO or CPO", "PM-ACME-1 placed under GLBX", "latex must start with \\item", "GLBX cannot appear under projects"]) {
    assert.ok(errors.includes(expected), `missing: ${expected}\n${errors}`);
  }
  const shipNotPlaced = structuredClone(composeAnswer);
  shipNotPlaced.sections.experience.pop();
  assert.ok(validateCompose(shipNotPlaced, catalog, []).errors.includes("PM-ACME-1 is SHIP but not on the page"));
});

test("a Stage 2 answer that breaks the contract is re-asked with its errors, then accepted", async t => {
  let composeCalls = 0;
  const model = baseModel(request => {
    if (request.task !== "resume_pipeline_compose") return null;
    composeCalls += 1;
    if (composeCalls === 1) return { ...composeAnswer, decisions: composeAnswer.decisions.slice(0, 2) };
    assert.ok(request.context.contract_errors.some(error => error.includes("BA-CLUB-1")));
    return composeAnswer;
  });
  const { result } = await runSynthetic(t, { model });
  assert.equal(composeCalls, 2);
  assert.deepEqual(result.tailoring.ship, ["PM-GLBX-1", "PM-ACME-1"]);
});

// ---------- Stage 3 fix loop ----------

const overTwoLines = { fill: { code: 1, stdout: "resume.pdf: 1 violation(s) of 2 bullets\n  OVER 2 LINES (40% filled, 3 lines): Closed a deal and built pipeline\n", stderr: "" }, select: pass.select };

test("a 3-line bullet goes back alone to the tailor and the shortened version passes", async t => {
  let fixRequest;
  const model = baseModel(request => {
    if (request.context.role !== "tailor (gate fix)") return null;
    fixRequest = request;
    return { sections_changed: [{ section: "experience", org: "GLBX", items: [{ id: "PM-GLBX-1", latex: "\\item Closed a deal" }] }], decision_changes: [], gaps_add: [], mirror_add: [], skills: "" };
  });
  const { result } = await runSynthetic(t, { model, gate: round => (round === 0 ? overTwoLines : pass) });
  assert.deepEqual(fixRequest.context.failing.map(failure => [failure.kind, failure.id]), [["three_line_bullet", "PM-GLBX-1"]]);
  assert.equal(result.tailoring.rounds, 1);
  assert.equal(result.tailoring.gates.check_fill, 0);
  assert.deepEqual(result.tailoring.fixLog, [{ round: 0, gates: { pages: 1, check_fill: 1, check_select: 0 }, failures: [{ kind: "three_line_bullet", id: "PM-GLBX-1" }] }]);
});

test("a missing must-have term is sent back and named as a gap", async t => {
  const missing = { fill: pass.fill, select: { code: 1, stdout: "FAIL — 1 problem(s):\n  - must-have term 'Tableau' is not on the page and not named under Gaps\n", stderr: "" } };
  let failing;
  const model = baseModel(request => {
    if (request.context.role !== "tailor (gate fix)") return null;
    failing = request.context.failing;
    return { sections_changed: [], decision_changes: [], gaps_add: [{ req: "R1", note: "Tableau: no Tableau work on the page" }], mirror_add: [], skills: "" };
  });
  const { result } = await runSynthetic(t, { model, gate: round => (round === 0 ? missing : pass) });
  assert.deepEqual(failing.map(failure => [failure.kind, failure.term]), [["missing_must_have_term", "Tableau"]]);
  assert.match(result.tailoring.gaps.R1, /Tableau/);
});

test("an under-filled page asks for the next-best CUT bullet and ships it", async t => {
  const underfilled = { fill: { code: 1, stdout: "resume.pdf: PAGE UNDERFILLED — 88% of baseline (content ends 665pt vs 756pt; 91pt unused, ~7.2 bullet lines). Backfill from bullets.md.\n", stderr: "" }, select: pass.select };
  let cutCandidates;
  const model = baseModel(request => {
    if (request.context.role !== "tailor (gate fix)") return null;
    cutCandidates = request.context.cut_candidates.map(entry => entry.key);
    return {
      sections_changed: [{ section: "projects", org: "CLUB", items: [{ id: "BA-CLUB-1", latex: "\\item Analyzed records" }] }],
      decision_changes: [{ key: "BA-CLUB-1", decision: "SHIP", reason: "backfill: next-best CUT" }], gaps_add: [],
      mirror_add: [{ jd_phrase: "analysis", bullet: "BA-CLUB-1", where: "Analyzed records" }], skills: ""
    };
  });
  const { result } = await runSynthetic(t, { model, gate: round => (round === 0 ? underfilled : pass) });
  assert.deepEqual(cutCandidates, ["BA-CLUB-1"]);
  assert.ok(result.tailoring.ship.includes("BA-CLUB-1"));
});

test("gates still failing after three fix rounds fail closed and return no PDF", async t => {
  const model = baseModel(request => (request.context.role === "tailor (gate fix)"
    ? { sections_changed: [], decision_changes: [], gaps_add: [], mirror_add: [], skills: "" } : null));
  await assert.rejects(runSynthetic(t, { model, gate: () => overTwoLines }), error => error.code === "RESUME_GATES_FAILED");
});

test("gate output maps to failing items by bullet id", () => {
  const compose = { sections: { experience: [{ org: "GLBX", items: [{ id: "PM-GLBX-1", latex: "\\item Closed a deal and built pipeline" }] }], projects: [] } };
  const failures = failingItems({ pages: 2, fill: overTwoLines.fill, select: { stdout: "  - R3 (Excel): no SHIP bullet answers it and it is not listed under Gaps\n" } }, compose);
  assert.deepEqual(failures.map(failure => failure.kind), ["page_overflow", "three_line_bullet", "uncovered_requirement"]);
  const merged = applyFix({ decisions: { "PM-GLBX-1": { decision: "SHIP", reason: "x" } }, sections: compose.sections, gaps: {}, skills: "a", mirror: [] },
    { sections_changed: [{ section: "experience", org: "ACME", items: [{ id: "PM-ACME-1", latex: "\\item y" }] }], decision_changes: [], gaps_add: [], mirror_add: [], skills: "" });
  assert.deepEqual(merged.sections.experience.map(block => block.org), ["ACME", "GLBX"], "blocks keep canonical page order (reverse chronological: Globex ended Oct 2026)");
});

test("an ATS host or tenant slug never becomes the company; a company's own careers domain does", () => {
  assert.equal(companyName({ url: "https://job-boards.greenhouse.io/rocketlab/jobs/1" }), null);
  assert.equal(companyName({ url: "https://adobe.wd5.myworkdayjobs.com/en-US/x", employer: "adobe.wd5.myworkdayjobs.com" }), null);
  assert.equal(companyName({ url: "https://rb.wd5.myworkdayjobs.com/en-US/FRS/job/x", employer: "rb" }), null);
  assert.equal(companyName({ url: "https://www.accenture.com/us-en/careers/jobdetails?id=R00354373_en", employer: "www.accenture.com" }), "Accenture");
  assert.equal(companyName({ company: "Salesforce", url: "https://salesforce.wd12.myworkdayjobs.com/x" }), "Salesforce");
});

test("the employer is resolved from the posting's own data, and an unresolvable one stops the run", async () => {
  const fed = { url: "https://rb.wd5.myworkdayjobs.com/en-US/FRS/job/X_R-1", employer: "rb.wd5.myworkdayjobs.com" };
  assert.equal(await resolveCompany(fed, async () => "12L Federal Reserve Bank of San Francisco"), "Federal Reserve Bank of San Francisco");
  const intel = { url: "https://intel.wd1.myworkdayjobs.com/en-US/External/job/X_JR1", employer: "intel.wd1.myworkdayjobs.com" };
  assert.equal(await resolveCompany(intel, async () => "100 Intel Corporation"), "Intel");
  for (const answer of ["", "rb.wd5.myworkdayjobs.com", "Workday", "greenhouse"]) {
    await assert.rejects(resolveCompany(fed, async () => answer), { code: "COMPANY_UNRESOLVED" });
  }
  await assert.rejects(resolveCompany(fed, async () => { throw new Error("offline"); }), { code: "COMPANY_UNRESOLVED" });
});

test("the resume file name strips req ids, cycle codes, locations, and unsafe characters", () => {
  assert.equal(resumeFileName("Accenture", "Entry Level Advisory Summer Analyst - Various Locations - NAELFY27"),
    "Alex_Applicant_Accenture_Advisory_Summer_Analyst_Resume.pdf");
  assert.equal(resumeFileName("Accenture", "Advisory Summer Analyst (R00354373)"), "Alex_Applicant_Accenture_Advisory_Summer_Analyst_Resume.pdf");
  assert.equal(roleTitle("Business Analyst Intern - Houston"), "Business Analyst Intern");
  assert.equal(roleTitle("Operations Intern - San Francisco, CA"), "Operations Intern");
  assert.equal(roleTitle("Summer 2027 Intern - Product GTM Strategy"), "Summer 2027 Intern Product GTM Strategy");
  assert.equal(roleTitle("Shield AI - Summer 2027 - Engineering Intern", "Shield AI"), "Summer 2027 Engineering Intern");
  assert.equal(resumeFileName("Intel", "Technical Sales - Intern, Bachelor\u2019s"), "Alex_Applicant_Intel_Technical_Sales_Intern_Bachelors_Resume.pdf");
  assert.equal(resumeFileName("AT&T", "R&D / Strategy (Remote)"), "Alex_Applicant_ATT_RD_Strategy_Resume.pdf");
  assert.match(resumeFileName("Federal Reserve Bank of San Francisco", "Analyst"), /^Alex_Applicant_Federal_Reserve_Bank_of_San_Francisco_Analyst_Resume\.pdf$/);
  const long = resumeFileName("Federal Reserve Bank of San Francisco", "2027 SF Fed Summer Internship - BUSINESS ANALYST Intern - Strategy, Operations and Regional Engagement Program");
  assert.ok(long.length <= 120, long);
  assert.match(long, /^Alex_Applicant_Federal_Reserve_Bank_of_San_Francisco_2027_SF_Fed_.*_Resume\.pdf$/);
  assert.throws(() => resumeFileName("", "Analyst"), { code: "RESUME_NAME_UNRESOLVED" });
  assert.throws(() => resumeFileName("Acme", "R00354373 - Various Locations"), { code: "RESUME_NAME_UNRESOLVED" });
});

// ---------- dry run through the real scripts, LaTeX and gates ----------

const RESUMES = join(homedir(), "Desktop", "Resumes");
// The reference run (read-only) was moved to _archive so its v1-v6 do not trip the freshness gate.
const REFERENCE = [join(RESUMES, "_archive", "2026-10-02-salesforce-product-gtm-strategy-intern"),
  join(RESUMES, "applications", "2026-10-02-salesforce-product-gtm-strategy-intern")].find(path => existsSync(path)) ?? "";
const realWorld = !APPLICANT_IS_EXAMPLE && existsSync(join(REFERENCE, "v6", "select_input.json")) && existsSync(join(RESUMES, "scripts", "check_select.py"));

test("dry pipeline run on the real scripts passes check_select, check_fill and the 1-page gate", { skip: !realWorld && "Resumes repo not present" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pipeline-real-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(join(RESUMES, "scripts"), join(root, "scripts"));
  await symlink(join(RESUMES, "variants"), join(root, "variants"));
  await mkdir(join(root, "applications"));
  await writeFile(join(root, "applications", "log.md"), "");
  const select = JSON.parse(await readFile(join(REFERENCE, "v6", "select_input.json"), "utf8"));
  const tailor = JSON.parse(await readFile(join(REFERENCE, "v6", "tailor.json"), "utf8"));
  const jdLines = (await readFile(join(REFERENCE, "job-description.md"), "utf8")).split("\n");
  const catalogKeys = JSON.parse(await readFile(join(RESUMES, "variants", "clause_catalog.json"), "utf8"));
  // Bullets retired from the catalog after this run was recorded are replayed as their successor
  // (the applicant 2026-10-27: MicroFactory PM-GLBX-4 -> PMC-GLBX-2, "LLM judge" BA-GLBX-3 -> PM-GLBX-2).
  const RETIRED = { "PM-GLBX-4": "PMC-GLBX-2", "BA-GLBX-3": "PM-GLBX-2" };
  const SUCCESSOR_LATEX = {
    "PMC-GLBX-2": String.raw`\item Matched a prospect's operational requirements to a newly launched third-party robotic system, secured exclusive access and negotiated procurement at 1/3 of list price within two days, then closed a \$500K pilot after integrating it into our demo`
  };
  for (const [gone, next] of Object.entries(RETIRED)) {
    if (!(gone in select.decisions) || gone in catalogKeys) continue;
    select.decisions[next] = select.decisions[gone];
    delete select.decisions[gone];
    select.mirror_map = select.mirror_map.map(([phrase, bullet, where]) => [phrase, bullet.replace(gone, next), where]);
    for (const section of Object.values(tailor.sections)) for (const entry of section) for (const item of entry.items) {
      if (item.id !== gone) continue;
      item.id = next;
      if (SUCCESSOR_LATEX[next]) item.latex = SUCCESSOR_LATEX[next];
    }
  }
  // Recorded answers from a manual run stand in for the model; everything else is real.
  const model = scriptedModel(request => {
    const role = request.context.role;
    if (role === "JD reader") {
      return {
        requirements: select.requirements,
        jd_map: Object.entries(select.jd_map).map(([j, rs]) => (Array.isArray(rs) ? { j, requirements: rs, skip: "" } : { j, requirements: [], skip: rs })),
        must_have_terms: select.must_have_terms
      };
    }
    if (role === "bullet reader") {
      const ids = request.context.bullets.flatMap(bullet => bullet.clauses.map(clause => clause.id));
      return { clause_map: ids.map(clause => ({ clause, items: select.clause_map[clause] ?? [] })) };
    }
    if (request.task === "resume_pipeline_compose") {
      return {
        // Bullets added to the catalog after this run was recorded are CUT, as an unselected bullet would be.
        decisions: [...Object.entries(select.decisions).map(([key, value]) => ({ key, ...value })),
          ...Object.keys(catalogKeys).filter(key => !(key in select.decisions)).map(key => ({ key, decision: "CUT", reason: "fixture: added after the recording" }))],
        title: tailor.title, sections: tailor.sections, skills: tailor.skills,
        gaps: Object.entries(select.gaps).map(([req, note]) => ({ req, note })),
        mirror_map: [
          ...select.mirror_map.map(([jd_phrase, bullet, where]) => ({ jd_phrase, bullet, where })),
          ...Object.entries(select.decisions).filter(([key, value]) => value.decision === "SHIP" && !key.startsWith("STAND-")
            && !select.mirror_map.some(row => row[1].includes(key))).map(([key]) => ({ jd_phrase: "fixture", bullet: key, where: "fixture row" }))
        ]
      };
    }
    throw new Error(`unexpected ${role}`);
  });
  const { inspectPdf } = await import("../../src/controller/files.js");
  const result = await runTailorPipeline({
    job: { title: "Summer 2027 Intern - Product GTM Strategy", company: "Salesforce", description: jdLines.slice(1).join("\n") },
    track: "edu", identity: { email: "alex@alt.university.edu" }, graduationYear: 2028
  }, { model, resumesRoot: root, inspectPdf, log: async () => {} });
  assert.deepEqual(result.tailoring.gates, { pages: 1, check_fill: 0, check_select: 0 });
  assert.equal(result.label, "Alex_Applicant_Salesforce_Summer_2027_Intern_Product_GTM_Strategy_Resume.pdf");
  assert.ok(result.path.endsWith("/Alex_Applicant_Salesforce_Summer_2027_Intern_Product_GTM_Strategy_Resume.pdf"));
  assert.ok(existsSync(join(result.tailoring.directory, "select.md")));
  assert.ok(existsSync(join(result.tailoring.directory, "compile.log")));
  assert.ok(Object.keys(result.tailoring.timings).includes("stage1"));
  assert.match(await readFile(join(root, "applications", "log.md"), "utf8"), /check_select 0/);
});

test("Stage 2 contract requires a mirror row for every SHIP bullet except the locked standalones", () => {
  const noRow = structuredClone(composeAnswer);
  noRow.mirror_map = noRow.mirror_map.slice(0, 1);
  assert.ok(validateCompose(noRow, catalog, jdAnswer.requirements).errors.includes("PM-ACME-1: SHIP but no mirror_map row"));
  const byAlias = structuredClone(noRow);
  byAlias.mirror_map.push({ jd_phrase: "fundraising", bullet: "GTM-ACME-3", where: "x" });
  assert.deepEqual(validateCompose(byAlias, catalog, jdAnswer.requirements).errors, [], "an alias row counts");
});

test("a bullet the freshness gate flags as copied goes back alone to be re-tailored", async t => {
  const copied = { fill: pass.fill, select: { code: 1, stdout: "FAIL — 1 problem(s):\n  - PM-ACME-1: tailored text copied from 2026-10-01-acme/resume.tex; re-tailor it for this JD\n", stderr: "" } };
  let failing;
  const model = baseModel(request => {
    if (request.context.role !== "tailor (gate fix)") return null;
    failing = request.context.failing;
    return { sections_changed: [{ section: "experience", org: "ACME", items: [{ id: "PM-ACME-1", latex: "\\item Raised funding for this JD" }] }],
      decision_changes: [], gaps_add: [], mirror_add: [{ jd_phrase: "funding", bullet: "PM-ACME-1", where: "Raised funding" }], skills: "" };
  });
  const { result } = await runSynthetic(t, { model, gate: round => (round === 0 ? copied : pass) });
  assert.deepEqual(failing.map(failure => [failure.kind, failure.id]), [["stale_copy", "PM-ACME-1"]]);
  assert.equal(failing[0].latex, "\\item Raised money");
  assert.equal(result.tailoring.rounds, 1);
});
