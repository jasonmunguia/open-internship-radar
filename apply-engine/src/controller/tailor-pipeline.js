// The shared JD-tailoring pipeline (resume-delivery SKILL.md rule 7), run by the engine.
//
// Stage 0 (code): save the posting as job-description.md, split it into verbatim items J1..Jn.
// Stage 1 (4 parallel model calls, medium effort): one JD reader + three bullet readers, each
//   returning ids that code checks for completeness; only missing ids are re-asked.
// Stage 2 (1 model call, high effort): SHIP/CUT for every catalog bullet, tailored LaTeX, gaps,
//   mirror map, with a built-in hiring-manager critic in the same call.
// Stage 3 (code): compose_select.py -> assemble.py -> pdfLaTeX -> 1 page -> check_fill.py ->
//   check_select.py. Only failing items go back to the Stage 2 model, at most 3 rounds, then
//   the run fails closed. An ungated PDF is never returned.
//
// Selection and tailoring are model judgment; this file only splits, joins, assembles and gates.
// The Python scripts are the single implementation shared with manual runs: never re-implement.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { APPLICANT } from "./applicant.js";
import { buildStructuredResumeProfile } from "./resume-structured.js";
import { fetchPostingEmployer } from "./posting.js";

export const RESUMES_ROOT = join(homedir(), "Desktop", "Resumes");
export const SKILL_PATH = join(homedir(), ".claude", "skills", "resume-delivery", "SKILL.md");
export const DEFAULT_PYTHON = process.env.APPLICATION_PYTHON_PATH ?? "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3";
export const DEFAULT_PDFLATEX = process.env.APPLICATION_PDFLATEX_PATH ?? join(homedir(), "Library", "TinyTeX", "bin", "universal-darwin", "pdflatex");
export const HOST_LOG = join(homedir(), "Library", "Application Support", "InternshipApply", "host.log");
// A tailored resume is stored and uploaded as <fileNamePrefix>_<Company>_<Role>_Resume.pdf
// (resume-delivery rule 7, "Name the stored copy"); see resumeFileName below.

const READ_TASK = "resume_pipeline_read";
const COMPOSE_TASK = "resume_pipeline_compose";
const MAX_REASKS = 2;
const MAX_FIX_ROUNDS = 3;
const MAX_CONTRACT_RETRIES = 2;
const PER_ORG_CAP = 4;
// Org codes in page order, from config/applicant.json (reverse chronological: ongoing roles
// first, then by end date).
const EXPERIENCE_ORGS = APPLICANT.resumeOrgs.experience;
const PROJECT_ORGS = APPLICANT.resumeOrgs.projects;
// Standalone project keys (STAND-*) carry applicant-locked wording: never tailored, never mirrored.
const LOCKED_STANDALONES = PROJECT_ORGS.filter(key => key.startsWith("STAND-"));
// Resume header email per track, and every spelling of the run's own email that counts as
// that track (form/sign-in email may differ from the header, e.g. two spellings of one inbox).
const EMAILS = Object.fromEntries(Object.entries(APPLICANT.tracks).map(([track, row]) => [track, row.resumeEmail]));
const IDENTITY_EMAILS = Object.fromEntries(Object.entries(APPLICANT.tracks).map(([track, row]) => [track, row.identityEmails]));

function localDate(date) {
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export class PipelineError extends Error {
  constructor(code, message, detail = []) {
    super(message);
    this.name = "PipelineError";
    this.code = code;
    this.detail = detail;
  }
}

// ---------- processes ----------

export function runProcess(executable, args, { cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    const out = [];
    const err = [];
    child.stdout.on("data", chunk => out.push(chunk));
    child.stderr.on("data", chunk => err.push(chunk));
    child.once("error", reject);
    child.once("close", code => resolve({
      code,
      stdout: Buffer.concat(out).toString("utf8"),
      stderr: Buffer.concat(err).toString("utf8")
    }));
    child.stdin.once("error", () => {});
    child.stdin.end(input ?? "");
  });
}

// ---------- pure helpers (exported for tests) ----------

const BULLET_ID = /^\*\*([A-Z]{2,5}-[A-Z]{3,5}(?:-\d+[A-Z]?)?)\*\*/gm;

// {id: notes text} for every **ID** section in bullets.md (text up to the next **ID** line).
export function bulletSections(bulletsText) {
  const marks = [...bulletsText.matchAll(BULLET_ID)].map(match => ({ id: match[1], at: match.index }));
  const out = {};
  marks.forEach((mark, index) => {
    const end = index + 1 < marks.length ? marks[index + 1].at : bulletsText.length;
    out[mark.id] = bulletsText.slice(mark.at, end).trim();
  });
  return out;
}

// The three bullet readers get the catalog in thirds (top / middle / bottom), in catalog order.
export function catalogThirds(catalog) {
  const keys = Object.keys(catalog);
  const size = Math.ceil(keys.length / 3);
  return [keys.slice(0, size), keys.slice(size, 2 * size), keys.slice(2 * size)];
}

export function orgOf(key) {
  return key.startsWith("STAND-") ? key : key.split("-")[1];
}

export function slug(value, limit = 60) {
  return String(value ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, limit).replace(/-+$/g, "") || "unknown";
}

// ---- Naming: <fileNamePrefix>_<Company>_<Role>_Resume.pdf --------------------------------
// The company is the employer's plain name, never an ATS host or tenant slug ("rb", "wd5").

const ATS_NAME = /(?:myworkdayjobs|workday|greenhouse|lever\.co|^lever$|ashby|smartrecruiters|icims|taleo|jobvite|successfactors|^wd\d+$)/i;
const ATS_HOST = /(?:myworkdayjobs\.com|greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|icims\.com|taleo\.net|jobvite\.com|successfactors\.com|gem\.com)$/i;

// "12L Federal Reserve Bank of San Francisco" (Workday org code) -> "Federal Reserve Bank of
// San Francisco"; "Intel Corporation" -> "Intel".
export function cleanEmployer(name) {
  return String(name ?? "").normalize("NFKC").replace(/\s+/g, " ").trim()
    .replace(/^\d+[A-Za-z]{0,3}\s+(?=\S)/, "")
    .replace(/,?\s+(?:Corporation|Corp\.?|Incorporated|Inc\.?|LLC|L\.L\.C\.|Ltd\.?|Limited|PLC|L\.?P\.?|Co\.)$/i, "")
    .trim();
}

function workdayTenant(url) {
  try { return new URL(String(url ?? "")).hostname.toLowerCase().match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/)?.[1] ?? null; } catch { return null; }
}

// A real employer name: not empty, not a host, not an ATS word, not the posting's tenant slug
// (unless the ATS itself named the employer: Intel's tenant "intel" is also its name).
export function isPlainEmployer(name, url, { fromPosting = false } = {}) {
  const value = cleanEmployer(name);
  if (value.length < 2 || value.length > 80 || /\.[a-z]{2,}$/i.test(value) || /\//.test(value) || ATS_NAME.test(value)) return false;
  const tenant = fromPosting ? null : workdayTenant(url);
  return !(tenant && value.toLowerCase() === tenant);
}

// Synchronous best guess: the job's own company/employer field, else a company's own careers
// domain (accenture.com -> Accenture). ATS hosts never yield a name: returns null.
export function companyName(job) {
  if (typeof job?.company === "string" && isPlainEmployer(job.company, job?.url, { fromPosting: true })) return cleanEmployer(job.company);
  if (typeof job?.employer === "string" && isPlainEmployer(job.employer, job?.url)) return cleanEmployer(job.employer);
  let host;
  try { host = new URL(String(job?.url ?? "")).hostname.toLowerCase(); } catch { return null; }
  if (ATS_HOST.test(host)) return null;
  const label = host.replace(/^(?:www|careers|jobs|apply)\./, "").split(".")[0];
  if (!label || ATS_NAME.test(label)) return null;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

// The employer for a run: the sync guess, else the posting's own data. Unresolved -> the run
// stops (exception queue) instead of shipping a junk file name.
export async function resolveCompany(job, fetchEmployer = fetchPostingEmployer) {
  const known = companyName(job);
  if (known) return known;
  let fetched = "";
  try { fetched = await fetchEmployer(String(job?.url ?? "")); } catch { fetched = ""; }
  if (isPlainEmployer(fetched, job?.url, { fromPosting: true })) return cleanEmployer(fetched);
  throw new PipelineError("COMPANY_UNRESOLVED", "No employer name for this posting (only an ATS host); not naming the resume after it.");
}

const LOCATION_SEGMENT = /^(?:(?:various|multiple|several|all|other)\s+(?:us\s+)?locations?|(?:fully\s+)?remote(?:\s+\w+)?|hybrid|on-?site|in-?office|us|usa|united states(?: of america)?|nationwide)$/i;
const CITY_STATE = /^[A-Z][A-Za-z.' ]+,\s*(?:[A-Z]{2}|[A-Z][a-z]+(?: [A-Z][a-z]+)?)$/;
const CITIES = new Set(["new york", "new york city", "nyc", "los angeles", "chicago", "houston", "phoenix", "philadelphia", "san antonio",
  "san diego", "dallas", "austin", "san jose", "san francisco", "seattle", "denver", "boston", "atlanta", "miami", "washington",
  "washington dc", "washington, dc", "nashville", "detroit", "portland", "las vegas", "minneapolis", "charlotte", "raleigh",
  "pittsburgh", "st. louis", "st louis", "salt lake city", "sacramento", "orlando", "tampa", "baltimore", "columbus", "indianapolis",
  "cleveland", "cincinnati", "kansas city", "milwaukee", "san carlos", "santa clara", "palo alto", "mountain view", "sunnyvale",
  "menlo park", "redmond", "irvine", "arlington", "mclean", "reston", "plano", "fort worth", "hillsboro", "bay area", "silicon valley",
  "toronto", "london", "remote us"]);
const isCode = token => /\d/.test(token) && /^[A-Z0-9][A-Z0-9_-]{4,}$/.test(token) && !/^(?:19|20)\d{2}$/.test(token);

// "Entry Level Advisory Summer Analyst - Various Locations - NAELFY27" -> "Advisory Summer Analyst"
export function roleTitle(title, company = "") {
  const employer = cleanEmployer(company).toLowerCase();
  let text = String(title ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  // Parenthesized req ids / locations: "(R00354373)", "(Remote)", "(Accenture, R00354373)".
  text = text.replace(/\(([^()]*)\)/g, (all, inner) => inner.split(/[,;]\s*/).some(part => isCode(part.trim()) || LOCATION_SEGMENT.test(part.trim())) ? " " : all);
  const segments = text.split(/\s+[-–—|]\s+|\s*\|\s*/)
    .map(segment => segment.split(" ").filter(token => !isCode(token.replace(/[,;:]$/, ""))).join(" ").trim().replace(/^[,;:]\s*|[,;:]$/g, ""))
    .filter(segment => segment && !LOCATION_SEGMENT.test(segment) && !CITIES.has(segment.toLowerCase()) && !CITY_STATE.test(segment)
      && !(employer && cleanEmployer(segment).toLowerCase() === employer));
  return segments.join(" ").replace(/^entry[- ]level\s+/i, "").trim();
}

const fileToken = value => String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[\s/\\]+/g, "_").replace(/[&,()'\u2018\u2019"]/g, "").replace(/[^A-Za-z0-9._-]/g, "")
  .replace(/_+/g, "_").replace(/^[_.-]+|[_.-]+$/g, "");

export function resumeFileName(company, title) {
  const who = fileToken(company), role = fileToken(roleTitle(title, company));
  if (!who || !role) throw new PipelineError("RESUME_NAME_UNRESOLVED", "The company or role is empty after cleaning; not shipping a junk file name.");
  // The extension keeps file names up to 128 characters in run status; stay under 120 by
  // dropping whole words from the end of the role.
  const words = role.split("_");
  let name = `${APPLICANT.fileNamePrefix}_${who}_${role}_Resume.pdf`.replace(/_+/g, "_");
  while (name.length > 120 && words.length > 1) {
    words.pop();
    name = `${APPLICANT.fileNamePrefix}_${who}_${words.join("_")}_Resume.pdf`.replace(/_+/g, "_");
  }
  if (name.length > 120) throw new PipelineError("RESUME_NAME_UNRESOLVED", "The company name alone is too long for a file name.");
  return name;
}

// --- Stage 1 validators: every id given must come back; anything else is re-asked. ---

export function validateJdReader(output, items) {
  const known = new Set(items.map(item => item.id));
  const requirements = [];
  for (const raw of Array.isArray(output?.requirements) ? output.requirements : []) {
    if (!/^R\d+$/.test(String(raw?.id)) || typeof raw?.text !== "string" || !raw.text.trim()) continue;
    if (requirements.some(existing => existing.id === raw.id)) continue;
    const weight = Math.max(1, Math.min(3, Math.round(Number(raw.weight) || 1)));
    requirements.push({ id: raw.id, text: raw.text.trim().replace(/\|/g, "/"), weight });
  }
  const reqIds = new Set(requirements.map(requirement => requirement.id));
  const jdMap = {};
  for (const entry of Array.isArray(output?.jd_map) ? output.jd_map : []) {
    applyJdEntry(jdMap, entry, known, reqIds);
  }
  const mustHave = [...new Set((Array.isArray(output?.must_have_terms) ? output.must_have_terms : [])
    .filter(term => typeof term === "string" && term.trim()).map(term => term.trim().replace(/\|/g, "/")))];
  return { requirements, jdMap, mustHave, missing: [...known].filter(id => !(id in jdMap)) };
}

function applyJdEntry(jdMap, entry, known, reqIds) {
  const j = String(entry?.j ?? "");
  if (!known.has(j)) return;
  const skip = typeof entry?.skip === "string" ? entry.skip.trim() : "";
  const rs = Array.isArray(entry?.requirements) ? entry.requirements.map(String) : [];
  if (rs.length && rs.every(r => reqIds.has(r))) jdMap[j] = [...new Set(rs)];
  else if (!rs.length && skip) jdMap[j] = `skip: ${skip.replace(/^skip:\s*/i, "").replace(/\|/g, "/")}`;
}

export function mergeJdReask(state, output, items) {
  const known = new Set(items.map(item => item.id));
  const reqIds = new Set(state.requirements.map(requirement => requirement.id));
  for (const entry of Array.isArray(output?.jd_map) ? output.jd_map : []) applyJdEntry(state.jdMap, entry, known, reqIds);
  return { ...state, missing: [...known].filter(id => !(id in state.jdMap)) };
}

// Requirements no JD item points at would fail check_select ("invented requirement"): drop them.
export function dropUntracedRequirements(state) {
  const traced = new Set(Object.values(state.jdMap).filter(Array.isArray).flat());
  return { ...state, requirements: state.requirements.filter(requirement => traced.has(requirement.id)) };
}

export function validateClauseReader(output, clauseIds, items) {
  const knownJ = new Set(items.map(item => item.id));
  const wanted = new Set(clauseIds);
  const clauseMap = {};
  for (const entry of Array.isArray(output?.clause_map) ? output.clause_map : []) {
    const id = String(entry?.clause ?? "");
    if (!wanted.has(id) || !Array.isArray(entry?.items)) continue;
    const js = entry.items.map(String);
    if (js.every(j => knownJ.has(j))) clauseMap[id] = [...new Set(js)];
  }
  return { clauseMap, missing: clauseIds.filter(id => !(id in clauseMap)) };
}

// --- Stage 2 contract ---

export function validateCompose(output, catalog, requirements) {
  const errors = [];
  const keys = Object.keys(catalog);
  const decisions = {};
  for (const entry of Array.isArray(output?.decisions) ? output.decisions : []) {
    const key = String(entry?.key ?? "");
    if (!catalog[key]) { errors.push(`decision for unknown key ${key}`); continue; }
    if (decisions[key]) { errors.push(`${key} decided twice`); continue; }
    const decision = String(entry?.decision ?? "").toUpperCase();
    if (!["SHIP", "CUT"].includes(decision)) errors.push(`${key}: decision must be SHIP or CUT`);
    if (typeof entry?.reason !== "string" || !entry.reason.trim()) errors.push(`${key}: no reason`);
    decisions[key] = { decision, reason: String(entry?.reason ?? "").trim().replace(/\|/g, "/") };
  }
  for (const key of keys) if (!decisions[key]) errors.push(`${key}: no SHIP/CUT decision`);
  if (!["COO", "CPO"].includes(output?.title)) errors.push("title must be COO or CPO");
  if (typeof output?.skills !== "string" || !output.skills.trim()) errors.push("skills line is empty");
  const placed = new Set();
  const sections = { experience: [], projects: [] };
  for (const [name, allowed] of [["experience", EXPERIENCE_ORGS], ["projects", PROJECT_ORGS]]) {
    for (const block of Array.isArray(output?.sections?.[name]) ? output.sections[name] : []) {
      const org = String(block?.org ?? "");
      if (!allowed.includes(org)) { errors.push(`${org} cannot appear under ${name}`); continue; }
      const items = [];
      for (const item of Array.isArray(block?.items) ? block.items : []) {
        const id = String(item?.id ?? "");
        const latex = String(item?.latex ?? "").trim();
        if (!catalog[id]) { errors.push(`item ${id} is not a catalog key (use the catalog key, not an alias)`); continue; }
        if (orgOf(id) !== org) errors.push(`${id} placed under ${org}`);
        if (!latex.startsWith("\\item")) errors.push(`${id}: latex must start with \\item`);
        if (decisions[id]?.decision !== "SHIP") errors.push(`${id} is on the page but not SHIP`);
        placed.add(id);
        items.push({ id, latex });
      }
      const distinct = new Set(items.map(item => item.id));
      if (distinct.size > PER_ORG_CAP) errors.push(`${org} ships ${distinct.size} bullets (cap ${PER_ORG_CAP})`);
      if (items.length) sections[name].push({ org, items });
    }
  }
  for (const key of keys) if (decisions[key]?.decision === "SHIP" && !placed.has(key)) errors.push(`${key} is SHIP but not on the page`);
  const reqIds = new Set(requirements.map(requirement => requirement.id));
  const gaps = {};
  for (const gap of Array.isArray(output?.gaps) ? output.gaps : []) {
    const req = String(gap?.req ?? "");
    if (!reqIds.has(req) && !String(gap?.note ?? "").trim()) continue;
    gaps[req] = String(gap?.note ?? "").trim().replace(/\|/g, "/");
  }
  const mirror = (Array.isArray(output?.mirror_map) ? output.mirror_map : [])
    .filter(row => row && row.jd_phrase && row.bullet)
    .map(row => [String(row.jd_phrase), String(row.bullet), String(row.where ?? "")].map(cell => cell.replace(/\|/g, "/")));
  // Proof of tailoring (check_select gate 10): every SHIP bullet but the applicant-locked
  // standalones needs a mirror-map row naming the JD phrase it now mirrors.
  const mirrored = new Set(mirror.flatMap(row => row[1].match(/[A-Z]{2,5}-[A-Z]{3,5}(?:-\d+[A-Z]?)?/g) ?? []));
  for (const key of keys) {
    if (decisions[key]?.decision !== "SHIP" || key.startsWith("STAND-")) continue;
    if (![key, ...(catalog[key].aliases ?? [])].some(id => mirrored.has(id))) errors.push(`${key}: SHIP but no mirror_map row`);
  }
  return { errors, decisions, sections, gaps, mirror, title: output?.title, skills: String(output?.skills ?? "").trim() };
}

// Canonical page order within each section.
function orderBlocks(blocks, order) {
  return [...blocks].sort((a, b) => order.indexOf(a.org) - order.indexOf(b.org));
}

// Apply a fix-round answer: changed org blocks replace their old item lists; decision changes
// and added gaps merge. The result is re-validated by the caller.
export function applyFix(compose, fix) {
  const next = structuredClone(compose);
  for (const change of Array.isArray(fix?.decision_changes) ? fix.decision_changes : []) {
    const key = String(change?.key ?? "");
    if (!next.decisions[key]) continue;
    next.decisions[key] = { decision: String(change.decision ?? "").toUpperCase(), reason: String(change.reason ?? "").trim().replace(/\|/g, "/") };
  }
  for (const block of Array.isArray(fix?.sections_changed) ? fix.sections_changed : []) {
    const name = block?.section === "projects" ? "projects" : "experience";
    const items = (Array.isArray(block?.items) ? block.items : []).map(item => ({ id: String(item.id), latex: String(item.latex ?? "").trim() }));
    const list = next.sections[name].filter(existing => existing.org !== block.org);
    if (items.length) list.push({ org: String(block.org), items });
    next.sections[name] = orderBlocks(list, name === "projects" ? PROJECT_ORGS : EXPERIENCE_ORGS);
  }
  for (const gap of Array.isArray(fix?.gaps_add) ? fix.gaps_add : []) {
    if (gap?.req) next.gaps[String(gap.req)] = String(gap.note ?? "").trim().replace(/\|/g, "/");
  }
  for (const row of Array.isArray(fix?.mirror_add) ? fix.mirror_add : []) {
    if (row?.jd_phrase && row?.bullet) next.mirror.push([String(row.jd_phrase), String(row.bullet), String(row.where ?? "")].map(cell => cell.replace(/\|/g, "/")));
  }
  if (typeof fix?.skills === "string" && fix.skills.trim()) next.skills = fix.skills.trim();
  return next;
}

// Re-run the Stage 2 contract on a composed state (after a fix merges into it).
export function recheckCompose(compose, catalog, requirements) {
  const asOutput = {
    decisions: Object.entries(compose.decisions).map(([key, value]) => ({ key, ...value })),
    title: compose.title,
    skills: compose.skills,
    sections: compose.sections,
    gaps: Object.entries(compose.gaps).map(([req, note]) => ({ req, note })),
    mirror_map: compose.mirror.map(([jd_phrase, bullet, where]) => ({ jd_phrase, bullet, where }))
  };
  return validateCompose(asOutput, catalog, requirements);
}

const norm = text => String(text ?? "").toLowerCase().replace(/\\[a-z]+/g, " ").replace(/[^a-z0-9]+/g, " ").trim();

// Turn gate output into the failing items the Stage 2 model sees (only those).
export function failingItems({ pages, fill, select }, compose) {
  const failures = [];
  const items = [...compose.sections.experience, ...compose.sections.projects].flatMap(block => block.items);
  const byText = text => {
    const head = norm(text).slice(0, 40);
    return items.find(item => norm(item.latex.replace(/\\href\{[^}]*\}/g, " ")).includes(head));
  };
  if (pages !== 1) failures.push({ kind: "page_overflow", detail: `the PDF is ${pages} pages; it must be exactly 1` });
  for (const line of String(fill?.stdout ?? "").split("\n")) {
    const over = line.match(/^\s+OVER \d+ LINES \([^)]*\): (.+)$/);
    const short = line.match(/^\s+SHORT \(([^)]*)\): (.+)$/);
    if (over) { const item = byText(over[1]); failures.push({ kind: "three_line_bullet", id: item?.id ?? null, latex: item?.latex ?? over[1], detail: "renders on 3+ lines; the cap is 2" }); }
    if (short) { const item = byText(short[2]); failures.push({ kind: "short_one_liner", id: item?.id ?? null, latex: item?.latex ?? short[2], detail: `1-line bullet fills ${short[1]}; it must reach 95%` }); }
    if (/PAGE UNDERFILLED/.test(line)) failures.push({ kind: "page_underfilled", detail: line.trim() });
  }
  if (fill && fill.code !== 0 && !failures.some(failure => failure.kind !== "page_overflow")) {
    failures.push({ kind: "fill_gate", detail: String(fill.stdout || fill.stderr).trim().slice(0, 600) });
  }
  for (const line of String(select?.stdout ?? "").split("\n")) {
    const text = line.replace(/^\s+-\s+/, "").trim();
    if (!/^\s+-\s+/.test(line)) continue;
    const term = text.match(/^must-have term '(.+)' is not on the page/);
    const req = text.match(/^(R\d+) \((.*)\): no SHIP bullet answers it/);
    const unmirrored = text.match(/^([A-Z]{2,5}-[A-Z]{3,5}(?:-\d+[A-Z]?)?): SHIP but no Mirror map row/);
    const copied = text.match(/^([A-Z]{2,5}-[A-Z]{3,5}(?:-\d+[A-Z]?)?): tailored text copied from (\S+)/);
    const itemFor = id => items.find(item => item.id === id);
    if (unmirrored) failures.push({ kind: "missing_mirror_row", id: unmirrored[1], latex: itemFor(unmirrored[1])?.latex ?? null, detail: text });
    else if (copied) failures.push({ kind: "stale_copy", id: copied[1], latex: itemFor(copied[1])?.latex ?? null, detail: text });
    else if (term) failures.push({ kind: "missing_must_have_term", term: term[1], detail: text });
    else if (req) failures.push({ kind: "uncovered_requirement", req: req[1], detail: text });
    else failures.push({ kind: "select_gate", detail: text });
  }
  return failures;
}

// ---------- the pipeline ----------

export async function runTailorPipeline({ job, track, identity, graduationYear }, deps = {}) {
  const model = deps.model;
  if (!model || typeof model.completeJson !== "function") throw new PipelineError("MODEL_REQUIRED", "Resume tailoring needs a model.");
  const resumesRoot = deps.resumesRoot ?? RESUMES_ROOT;
  const scripts = join(resumesRoot, "scripts");
  const python = deps.python ?? DEFAULT_PYTHON;
  const pdflatex = deps.pdflatex ?? DEFAULT_PDFLATEX;
  const run = deps.runProcess ?? runProcess;
  const inspectPdf = deps.inspectPdf;
  const clock = deps.clock ?? (() => new Date());
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (line => appendFile(HOST_LOG, `${new Date().toISOString()} ${line}\n`).catch(() => {}));
  const email = EMAILS[track];
  if (!email || !IDENTITY_EMAILS[track].includes(identity?.email?.toLowerCase())) {
    throw new PipelineError("IDENTITY_UNSUPPORTED", "The run's email is not one the resume skeleton carries.");
  }
  if (![2027, 2028].includes(graduationYear)) throw new PipelineError("GRADUATION_YEAR", "Graduation year must be 2027 or 2028.");
  const description = String(job?.description ?? "").trim();
  if (!description) throw new PipelineError("JD_MISSING", "The posting text is empty; nothing to tailor to.");

  const timings = {};
  const timed = async (name, work) => {
    const start = now();
    try { return await work(); } finally { timings[name] = Math.round((now() - start) / 100) / 10; }
  };
  const py = async (script, args) => run(python, [join(scripts, script), ...args], { cwd: scripts });

  // ----- Stage 0 -----
  const company = await resolveCompany(job, deps.fetchEmployer);
  const uploadName = resumeFileName(company, job?.title);
  const { directory, items, catalog, bulletsText, rules } = await timed("stage0", async () => {
    const date = localDate(clock());
    const base = join(resumesRoot, "applications", deps.folder ? slug(deps.folder, 120) : `${date}-${slug(company, 40)}-${slug(job?.title, 60)}`);
    let dir = base;
    for (let n = 2; ; n += 1) {
      try { await mkdir(dir, { recursive: false }); break; } catch (error) {
        if (error?.code !== "EEXIST" || n > 99) throw error;
        dir = `${base}-${n}`;
      }
    }
    const jdPath = join(dir, "job-description.md");
    await writeFile(jdPath, `# ${job?.title ?? "Job"} — ${company}\n\n${description}\n`);
    const split = await py("split_jd.py", [jdPath]);
    if (split.code !== 0) throw new PipelineError("SPLIT_FAILED", "split_jd.py failed.", [split.stderr.slice(0, 400)]);
    const parsedItems = JSON.parse(split.stdout);
    if (!Array.isArray(parsedItems) || !parsedItems.length) throw new PipelineError("JD_EMPTY", "The posting has no content lines.");
    await writeFile(join(dir, "jd_items.json"), JSON.stringify(parsedItems, null, 1));
    const [catalogText, bullets, skill] = await Promise.all([
      readFile(join(resumesRoot, "variants", "clause_catalog.json"), "utf8"),
      readFile(join(resumesRoot, "variants", "bullets.md"), "utf8"),
      readFile(deps.skillPath ?? SKILL_PATH, "utf8")
    ]);
    const start = skill.indexOf("7. **JD tailoring");
    const end = skill.indexOf("\n8. ", start);
    if (start < 0) throw new PipelineError("RULES_MISSING", "resume-delivery SKILL.md rule 7 not found.");
    return { directory: dir, items: parsedItems, catalog: JSON.parse(catalogText), bulletsText: bullets, rules: skill.slice(start, end < 0 ? undefined : end) };
  });
  const sections = bulletSections(bulletsText);
  const notesFor = key => [key, ...(catalog[key].aliases ?? [])].map(id => sections[id]).filter(Boolean).join("\n\n");
  const record = (name, value) => writeFile(join(directory, name), typeof value === "string" ? value : JSON.stringify(value, null, 1));

  // ----- Stage 1: four readers at once -----
  const jdSchema = {
    type: "object", additionalProperties: false, required: ["requirements", "jd_map", "must_have_terms"],
    properties: {
      requirements: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "text", "weight"],
        properties: { id: { type: "string" }, text: { type: "string" }, weight: { type: "integer" } } } },
      jd_map: { type: "array", items: { type: "object", additionalProperties: false, required: ["j", "requirements", "skip"],
        properties: { j: { type: "string" }, requirements: { type: "array", items: { type: "string" } }, skip: { type: "string" } } } },
      must_have_terms: { type: "array", items: { type: "string" } }
    }
  };
  const jdMapOnly = { type: "object", additionalProperties: false, required: ["jd_map"], properties: { jd_map: jdSchema.properties.jd_map } };
  const clauseSchema = {
    type: "object", additionalProperties: false, required: ["clause_map"],
    properties: { clause_map: { type: "array", items: { type: "object", additionalProperties: false, required: ["clause", "items"],
      properties: { clause: { type: "string" }, items: { type: "array", items: { type: "string" } } } } } }
  };
  const readerRules = [
    "Read every item in full; answer for every id you are given, none skipped.",
    "Point at J ids (the JD's numbered verbatim items), never at requirement ids."
  ];

  const jdReader = async () => {
    const context = {
      role: "JD reader",
      rules: [...readerRules,
        "Return requirements [{id R<n>, text in the JD's own words, weight}]: required 2, preferred 1, responsibility or role-description only 1, +1 for each extra mention, cap 3. Include fine print (e.g. 'we screen resumes with AI').",
        "Return jd_map with one entry for EVERY J id: requirements = the R ids it states, or requirements = [] and skip = why it states none (boilerplate, benefits, EEO...).",
        "Return must_have_terms: every hard skill, tool or platform the JD names (e.g. SQL, Tableau, Salesforce.com), in the JD's spelling."],
      job: { title: job?.title ?? "", company },
      jd_items: items
    };
    let state = validateJdReader(await model.completeJson({ task: READ_TASK, context, responseSchema: jdSchema }), items);
    for (let round = 0; state.missing.length && round < MAX_REASKS; round += 1) {
      const reask = await model.completeJson({ task: READ_TASK, responseSchema: jdMapOnly, context: {
        role: "JD reader (completion)",
        rules: ["Map ONLY these J items, each to existing R ids or skip with a reason. Do not invent new R ids."],
        requirements: state.requirements, jd_items: items.filter(item => state.missing.includes(item.id))
      } });
      state = mergeJdReask(state, reask, items);
    }
    if (state.missing.length) throw new PipelineError("JD_READ_INCOMPLETE", "The JD reader left items unmapped.", state.missing);
    return dropUntracedRequirements(state);
  };

  const bulletReader = async keys => {
    const clauses = keys.flatMap(key => catalog[key].clauses);
    const clauseIds = clauses.map(clause => clause.id);
    const context = {
      role: "bullet reader",
      rules: [...readerRules,
        "For EVERY clause id below, return the J ids its own words materially prove, or [] if none.",
        "Count only what will be on the page: a note-backed fact counts only if tailoring writes it in.",
        "AI requirements count only where the clause's words say AI or LLM.",
        "Defensibility, Trap and Note lines in the notes bind."],
      jd_items: items,
      bullets: keys.map(key => ({ key, aliases: catalog[key].aliases, clauses: catalog[key].clauses, notes: notesFor(key) }))
    };
    let state = validateClauseReader(await model.completeJson({ task: READ_TASK, context, responseSchema: clauseSchema }), clauseIds, items);
    for (let round = 0; state.missing.length && round < MAX_REASKS; round += 1) {
      const reask = await model.completeJson({ task: READ_TASK, responseSchema: clauseSchema, context: {
        ...context, role: "bullet reader (completion)",
        rules: [...context.rules, "Answer ONLY for the clause ids listed in missing_clause_ids."],
        missing_clause_ids: state.missing
      } });
      const more = validateClauseReader(reask, state.missing, items);
      state = { clauseMap: { ...state.clauseMap, ...more.clauseMap }, missing: more.missing };
    }
    if (state.missing.length) throw new PipelineError("BULLET_READ_INCOMPLETE", "A bullet reader left clauses unread.", state.missing);
    return state.clauseMap;
  };

  const [jd, ...clauseMaps] = await timed("stage1", () => Promise.all([jdReader(), ...catalogThirds(catalog).map(bulletReader)]));
  const clauseMap = Object.assign({}, ...clauseMaps);
  await record("stage1.json", { requirements: jd.requirements, jd_map: jd.jdMap, must_have_terms: jd.mustHave, clause_map: clauseMap });

  // ----- Stage 2: one strong call with everything, built-in critic -----
  const jToR = jIds => [...new Set(jIds.flatMap(j => (Array.isArray(jd.jdMap[j]) ? jd.jdMap[j] : [])))];
  const weight = Object.fromEntries(jd.requirements.map(requirement => [requirement.id, requirement.weight]));
  const evidence = Object.entries(catalog).map(([key, entry]) => {
    const clauses = entry.clauses.map(clause => ({ id: clause.id, text: clause.text, j: clauseMap[clause.id], r: jToR(clauseMap[clause.id]) }));
    const answers = [...new Set(clauses.flatMap(clause => clause.r))];
    return { key, aliases: entry.aliases, org: orgOf(key), lines: entry.lines, answers, score: answers.reduce((sum, r) => sum + (weight[r] ?? 0), 0), clauses };
  });
  const itemSchema = { type: "object", additionalProperties: false, required: ["id", "latex"], properties: { id: { type: "string" }, latex: { type: "string" } } };
  const blockSchema = { type: "object", additionalProperties: false, required: ["org", "items"], properties: { org: { type: "string" }, items: { type: "array", items: itemSchema } } };
  const composeSchema = {
    type: "object", additionalProperties: false,
    required: ["decisions", "title", "sections", "skills", "gaps", "mirror_map"],
    properties: {
      decisions: { type: "array", items: { type: "object", additionalProperties: false, required: ["key", "decision", "reason"],
        properties: { key: { type: "string" }, decision: { type: "string", enum: ["SHIP", "CUT"] }, reason: { type: "string" } } } },
      title: { type: "string", enum: ["COO", "CPO"] },
      sections: { type: "object", additionalProperties: false, required: ["experience", "projects"],
        properties: { experience: { type: "array", items: blockSchema }, projects: { type: "array", items: blockSchema } } },
      skills: { type: "string" },
      gaps: { type: "array", items: { type: "object", additionalProperties: false, required: ["req", "note"], properties: { req: { type: "string" }, note: { type: "string" } } } },
      mirror_map: { type: "array", items: { type: "object", additionalProperties: false, required: ["jd_phrase", "bullet", "where"],
        properties: { jd_phrase: { type: "string" }, bullet: { type: "string" }, where: { type: "string" } } } }
    }
  };
  const composeRules = [
    "Follow pipeline_rules (resume-delivery rule 7, including every Step 5 tailor rule) exactly; bullets_md notes bind.",
    "decisions: SHIP or CUT plus a one-clause reason for EVERY catalog key in evidence (Burger vs. Hot Dog: does it materially raise confidence I can do THIS job?). Prefer new requirement coverage over repeat coverage; per-org cap 4; never the same project twice; page budget about 38 content lines (org header 2 lines, standalone header 1, bullet = its catalog lines). Before finalizing, compare the lowest SHIP against the highest CUT of equal line cost.",
    "title: CPO for product JDs, COO for ops/strategy/GTM/analyst JDs.",
    `sections: experience blocks use org codes ${EXPERIENCE_ORGS.join(", ")}; projects blocks use ${PROJECT_ORGS.join(", ")}. Blocks in page order; items in list order. Each item = {id: catalog key, latex: one full \\item line}. STAND-RADAR ships as its two \\item lines, both with id STAND-RADAR; standalone wordings (${LOCKED_STANDALONES.join(", ")}) are applicant-locked (copy verbatim).`,
    "skills: the text after 'Skills:' — JD-named tools first, in the JD's order; only tools already in a resume skills line or proven in a repo.",
    "gaps: every requirement no SHIP bullet answers, and every must-have term not on the page, named with a short note.",
    `mirror_map: one row for EVERY SHIP bullet except ${LOCKED_STANDALONES.join(" and ")} (applicant-locked): JD phrase -> bullet key -> where it now appears. A SHIP bullet with no row has no evidence it was tailored to this JD.`,
    "No shortcuts: tailor every SHIP bullet fresh from bullets.md for THIS JD; never reuse wording from a previous application's resume, even for the same posting.",
    "Built-in critic: draft, then review the draft as this JD's hiring manager — every must-have term on the page or a named gap; each bullet passes the Stranger test; no verb escalated (contacted -> engaged -> negotiated -> closed -> deployed -> renewed); list order follows the rule; each bullet mirrors the JD's action vocabulary on a true fact; a company's bullets trace the JD's workflow — fix, and return only the final.",
    "Hard limits: no new numbers, names or artifact types; ATS-safe characters only (\\textbar{}, \\textasciitilde{}, \\textrightarrow{}); a bullet renders on at most 2 lines and a 1-line bullet fills at least 95% of the line; impact metrics and user claims are always correct."
  ];
  const composeContext = {
    role: "tailor", rules: composeRules, pipeline_rules: rules,
    job: { title: job?.title ?? "", company },
    run: { email: track, grad: String(graduationYear) },
    jd_items: items, requirements: jd.requirements, jd_map: jd.jdMap, must_have_terms: jd.mustHave,
    evidence, bullets_md: bulletsText
  };
  let compose = await timed("stage2", async () => {
    let output = await model.completeJson({ task: COMPOSE_TASK, context: composeContext, responseSchema: composeSchema });
    let checked = validateCompose(output, catalog, jd.requirements);
    for (let round = 0; checked.errors.length && round < MAX_CONTRACT_RETRIES; round += 1) {
      output = await model.completeJson({ task: COMPOSE_TASK, responseSchema: composeSchema, context: {
        ...composeContext, previous_answer: output, contract_errors: checked.errors,
        rules: [...composeRules, "Your previous answer broke the output contract (contract_errors). Return the full corrected answer."]
      } });
      checked = validateCompose(output, catalog, jd.requirements);
    }
    if (checked.errors.length) throw new PipelineError("COMPOSE_CONTRACT", "The tailor's answer broke the output contract.", checked.errors);
    return checked;
  });

  // ----- Stage 3: assemble and gate, with a bounded fix loop -----
  const fixSchema = {
    type: "object", additionalProperties: false, required: ["sections_changed", "decision_changes", "gaps_add", "mirror_add", "skills"],
    properties: {
      sections_changed: { type: "array", items: { type: "object", additionalProperties: false, required: ["section", "org", "items"],
        properties: { section: { type: "string", enum: ["experience", "projects"] }, org: { type: "string" }, items: { type: "array", items: itemSchema } } } },
      decision_changes: composeSchema.properties.decisions,
      gaps_add: composeSchema.properties.gaps,
      mirror_add: composeSchema.properties.mirror_map,
      skills: { type: "string" }
    }
  };
  const gates = {};
  let rounds = 0;
  let inspected;
  let finished = false;
  const fixLog = [];
  try {
  for (;;) {
    const result = await timed(`stage3_round${rounds}`, async () => {
      const selectInput = {
        requirements: jd.requirements, jd_map: jd.jdMap, clause_map: clauseMap,
        decisions: compose.decisions, gaps: compose.gaps, mirror_map: compose.mirror, must_have_terms: jd.mustHave
      };
      await record("select_input.json", selectInput);
      const composed = await py("compose_select.py", [join(directory, "select_input.json"), join(directory, "job-description.md")]);
      if (composed.code !== 0) throw new PipelineError("COMPOSE_SELECT_FAILED", "compose_select.py rejected the inputs.", [composed.stderr.slice(0, 1200)]);
      await record("select.md", composed.stdout);
      const tailor = { email: track, grad: String(graduationYear), title: compose.title, sections: compose.sections, skills: compose.skills };
      await record("tailor.json", tailor);
      const assembled = await py("assemble.py", [join(directory, "tailor.json")]);
      if (assembled.code !== 0) throw new PipelineError("ASSEMBLE_FAILED", "assemble.py failed.", [assembled.stderr.slice(0, 1200)]);
      await record("resume.tex", assembled.stdout);
      const latex = await run(pdflatex, ["-interaction=nonstopmode", "-halt-on-error", "-file-line-error", "-no-shell-escape", "resume.tex"], { cwd: directory });
      await record("compile.log", latex.stdout + latex.stderr);
      if (latex.code !== 0) throw new PipelineError("COMPILE_FAILED", "pdfLaTeX could not build resume.tex.", [latex.stdout.split("\n").filter(line => line.startsWith("!") || /:\d+:/.test(line)).slice(0, 6).join(" | ")]);
      const pdf = await inspectPdf(join(directory, "resume.pdf"));
      const fill = await py("check_fill.py", [join(directory, "resume.pdf")]);
      const report = await py("check_fill.py", ["--report", join(directory, "resume.pdf")]);
      const select = await py("check_select.py", [join(directory, "select.md"), join(directory, "resume.tex"), "--jd", join(directory, "job-description.md")]);
      await record("gates.txt", `pages=${pdf?.pageCount}\n\n# check_fill (exit ${fill.code})\n${fill.stdout}\n# check_fill --report\n${report.stdout}\n# check_select (exit ${select.code})\n${select.stdout}`);
      return { pdf, fill, select, texSource: assembled.stdout };
    });
    gates.pages = result.pdf?.pageCount;
    gates.check_fill = result.fill.code;
    gates.check_select = result.select.code;
    if (gates.pages === 1 && gates.check_fill === 0 && gates.check_select === 0) {
      inspected = result;
      break;
    }
    const failures = failingItems({ pages: gates.pages, fill: result.fill, select: result.select }, compose);
    fixLog.push({ round: rounds, gates: { ...gates }, failures: failures.map(failure => ({ kind: failure.kind, id: failure.id ?? failure.term ?? failure.req ?? null })) });
    if (rounds >= MAX_FIX_ROUNDS) {
      await finish("FAILED");
      throw new PipelineError("RESUME_GATES_FAILED", "The tailored resume did not pass its gates after 3 fix rounds.", failures.map(failure => failure.detail ?? failure.kind));
    }
    rounds += 1;
    const cut = evidence.filter(entry => compose.decisions[entry.key]?.decision === "CUT");
    const fix = await timed(`fix_round${rounds}`, () => model.completeJson({ task: COMPOSE_TASK, responseSchema: fixSchema, context: {
      role: "tailor (gate fix)",
      rules: [...composeRules,
        "Fix ONLY the failing items below; leave everything else as it is.",
        "three_line_bullet: return that bullet's org block with the bullet shortened to 2 lines (keep its facts, mirror vocabulary, and list order).",
        "short_one_liner: lengthen it to fill the line or merge a true clause from its notes; never invent.",
        "missing_must_have_term: place the term on the page where a true fact supports it (skills line or a bullet), else add it to gaps_add with req = the matching requirement id and a note naming the term.",
        "uncovered_requirement: ship a CUT bullet that answers it if one fits the page, else add it to gaps_add.",
        "page_underfilled: SHIP the next-best CUT bullet (decision_changes) and return its org block with the new tailored item in place.",
        "page_overflow: shorten or CUT the lowest-value SHIP bullet.",
        "missing_mirror_row: add a mirror_add row for that bullet (the JD phrase it mirrors, the bullet key, where it appears); if it mirrors nothing, re-tailor it so it does and return its org block.",
        "stale_copy: the bullet's wording copies a previous application's resume. Re-tailor it fresh for THIS JD from bullets.md (same true facts, new wording that mirrors this JD) and return its org block plus its mirror_add row.",
        "sections_changed blocks replace that org's whole item list; return skills = '' unless the skills line changes."],
      failing: failures,
      current: { title: compose.title, sections: compose.sections, skills: compose.skills, decisions: compose.decisions, gaps: compose.gaps },
      cut_candidates: cut, requirements: jd.requirements, must_have_terms: jd.mustHave, bullets_md: bulletsText, pipeline_rules: rules
    } }));
    const merged = applyFix(compose, fix);
    const checked = recheckCompose(merged, catalog, jd.requirements);
    if (checked.errors.length) {
      await finish("FAILED");
      throw new PipelineError("COMPOSE_CONTRACT", "A gate fix broke the output contract.", checked.errors);
    }
    compose = checked;
  }
  } catch (error) {
    await finish("FAILED");
    throw error;
  }

  // Gated PDF only: identity is re-proven on the compiled text before anything is uploaded.
  const text = String(inspected.pdf?.text ?? "");
  if (!text.toLowerCase().includes(email) || !new RegExp(`\\b${graduationYear}\\b`).test(text)) {
    await finish("FAILED");
    throw new PipelineError("RESUME_IDENTITY", "The compiled resume does not show the run's email and graduation year.");
  }
  const uploadPath = join(directory, uploadName);
  await copyFile(join(directory, "resume.pdf"), uploadPath);
  await chmod(uploadPath, 0o400);
  const bytes = await readFile(uploadPath);
  const ship = Object.keys(catalog).filter(key => compose.decisions[key]?.decision === "SHIP");
  const summary = { ship, gaps: compose.gaps, gates: { ...gates }, rounds, fixLog, timings: { ...timings }, directory };
  await finish("OK");
  return Object.freeze({
    path: uploadPath,
    label: uploadName,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
    pageCount: 1,
    graduationYear,
    identity: { track, emailSha256: createHash("sha256").update(identity.email).digest("hex") },
    tailoring: { applied: true, pipeline: "resume-delivery-rule-7", ...summary },
    structured: buildStructuredResumeProfile(inspected.texSource)
  });

  async function finish(status) {
    if (finished) return;
    finished = true;
    const total = Object.values(timings).reduce((sum, value) => sum + value, 0);
    await record("pipeline.json", { status, gates, rounds, fix_log: fixLog, timings, total_seconds: Math.round(total * 10) / 10,
      ship: Object.keys(catalog).filter(key => compose?.decisions?.[key]?.decision === "SHIP"), gaps: compose?.gaps ?? {} }).catch(() => {});
    await log(`PIPELINE ${status} ${directory} ${Object.entries(timings).map(([name, s]) => `${name}=${s}s`).join(" ")} rounds=${rounds} pages=${gates.pages} check_fill=${gates.check_fill} check_select=${gates.check_select}`);
    if (status !== "OK") return;
    const row = `| ${localDate(clock())} | ${company} | ${String(job?.title ?? "").replace(/\|/g, "/")} | engine pipeline (rule 7): SHIP ${ship.join(", ")}; gaps ${Object.keys(compose.gaps).join(", ") || "none"} | ${track === "edu" ? "university.edu" : "gmail"} | ${directory.split("/applications/")[1]}/ | ${deps.logStatus ?? "uploaded by the apply engine to the review step (not submitted)"}; pages 1, check_fill 0, check_select 0 |\n`;
    await appendFile(join(resumesRoot, "applications", "log.md"), row).catch(() => {});
  }
}
