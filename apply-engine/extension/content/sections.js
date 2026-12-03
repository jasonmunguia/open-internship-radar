(function installSections(api) {
"use strict";
// Repeating sections (work experience, education) are filled from the structured resume
// profile, entry by entry, instead of trusting the ATS resume parser. Each round fills what
// exists; when the page has fewer entries than the resume it adds one, when it has more it
// removes the extra, and the orchestrator rescans after the DOM changes.
const { contentFailure, controlKind, fillControl, fillWidget, isVisibleControl, normalizeQuestion, widgetKind } = api;
if ([contentFailure, controlKind, fillControl, fillWidget, isVisibleControl, normalizeQuestion, widgetKind].some(value => typeof value !== "function")) {
  throw new Error("CONTENT_DEPENDENCY_MISSING");
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DEGREE_OPTIONS = ["Bachelor's Degree", "Bachelor of Arts", "Bachelors", "Bachelor's", "Bachelor's degree (4-year)", "Bachelor", "BA", "Bachelor of Arts (BA)"];
const SCHOOL_OPTIONS = [];
const MAX_ENTRIES = 12;

function compact(value, limit = 400) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function text(node) {
  return compact(node?.innerText ?? node?.textContent);
}

function formatBullets(bullets) {
  return (Array.isArray(bullets) ? bullets : []).map(bullet => `• ${bullet}`).join("\n");
}

function visibleControls(root) {
  let nodes;
  try {
    nodes = [...root.querySelectorAll("input, textarea, select, button[aria-haspopup='listbox'], [role='combobox'], [role='spinbutton'], [role='checkbox']")];
  } catch { throw contentFailure("DOM_SCAN_FAILED"); }
  return nodes.filter(node => isVisibleControl(node, root));
}

function identity(control) {
  return `${compact(control?.name)} ${compact(control?.id)}`.toLowerCase();
}

// ---- Workday ---------------------------------------------------------------------

function workdaySections(root) {
  let groups;
  try { groups = [...root.querySelectorAll("[role='group'][aria-labelledby$='-section']")]; } catch { return []; }
  return groups.map(section => {
    const name = compact(section.getAttribute("aria-labelledby"));
    const kind = /^Work-Experience/i.test(name) ? "experience" : /^Education/i.test(name) ? "education"
      : /^Websites?/i.test(name) ? "websites" : /^Skills/i.test(name) ? "skills" : null;
    if (!kind) return null;
    if (kind === "skills") {
      const input = section.querySelector("[data-automation-id='formField-skills'] input");
      return input && isVisibleControl(input, root) ? { kind, flavor: "workday", node: section, entries: [], input } : null;
    }
    const entries = [...section.querySelectorAll("[role='group'][aria-labelledby$='-panel']")]
      .map(panel => ({ node: panel, controls: visibleControls(panel) }));
    return { kind, flavor: "workday", node: section, entries, addButton: section.querySelector("[data-automation-id='add-button']") };
  }).filter(Boolean);
}

function workdayField(entry, suffix) {
  const pattern = new RegExp(`--${suffix}(?:-dateSection(Month|Year|Day)-input)?$`, "i");
  return entry.controls.filter(control => pattern.test(compact(control.id)) || new RegExp(`^${suffix}$`, "i").test(compact(control.name)));
}

function workdayDate(entry, suffix, part) {
  return entry.controls.find(control => new RegExp(`--${suffix}-dateSection${part}-input$`, "i").test(compact(control.id))) ?? null;
}

function workdayEntryFields(entry, kind) {
  const one = suffix => workdayField(entry, suffix).find(control => !/dateSection/i.test(compact(control.id))) ?? null;
  if (kind === "websites") return { url: one("url") };
  if (kind === "experience") {
    return {
      title: one("jobTitle"),
      company: one("companyName"),
      location: one("location"),
      current: one("currentlyWorkHere"),
      startMonth: workdayDate(entry, "startDate", "Month"),
      startYear: workdayDate(entry, "startDate", "Year"),
      endMonth: workdayDate(entry, "endDate", "Month"),
      endYear: workdayDate(entry, "endDate", "Year"),
      description: one("roleDescription")
    };
  }
  return {
    school: one("schoolName") ?? one("school"),
    degree: one("degree"),
    major: one("fieldOfStudy"),
    gpa: one("gradeAverage"),
    startYear: workdayDate(entry, "firstYearAttended", "Year") ?? one("firstYearAttended"),
    endYear: workdayDate(entry, "lastYearAttended", "Year") ?? one("lastYearAttended")
  };
}

function workdayDeleteButton(entry) {
  return [...entry.node.querySelectorAll("button")].find(button => normalizeQuestion(text(button)) === "delete") ?? null;
}

// ---- Greenhouse ------------------------------------------------------------------

const GREENHOUSE_EXPERIENCE = /^(company-name|title|start-date-month|start-date-year|end-date-month|end-date-year|current-role)-(\d+)(?:_1)?$/;
const GREENHOUSE_EDUCATION = /^(school|degree|discipline|start-month|start-year|end-month|end-year)--(\d+)$/;

function greenhouseSections(root) {
  const controls = visibleControls(root);
  const byKind = { experience: new Map(), education: new Map() };
  for (const control of controls) {
    const id = compact(control.id);
    let match = id.match(GREENHOUSE_EXPERIENCE);
    if (match) {
      const entry = byKind.experience.get(match[2]) ?? { index: Number(match[2]), fields: {}, controls: [] };
      entry.fields[match[1]] = control;
      entry.controls.push(control);
      byKind.experience.set(match[2], entry);
      continue;
    }
    match = id.match(GREENHOUSE_EDUCATION);
    if (match) {
      const entry = byKind.education.get(match[2]) ?? { index: Number(match[2]), fields: {}, controls: [] };
      entry.fields[match[1]] = control;
      entry.controls.push(control);
      byKind.education.set(match[2], entry);
    }
  }
  const sections = [];
  for (const kind of ["experience", "education"]) {
    if (!byKind[kind].size) continue;
    const entries = [...byKind[kind].values()].sort((left, right) => left.index - right.index)
      .map(entry => ({ ...entry, node: entry.controls[0]?.closest?.("fieldset, div") ?? null }));
    const last = entries.at(-1).controls.at(-1);
    let addButton = null;
    try {
      const buttons = [...root.querySelectorAll("button")].filter(button => normalizeQuestion(text(button)) === "add another" && isVisibleControl(button, root));
      addButton = buttons.find(button => last && (last.compareDocumentPosition(button) & 4)) ?? null;
    } catch { addButton = null; }
    sections.push({ kind, flavor: "greenhouse", entries, addButton });
  }
  return sections;
}

function greenhouseEntryFields(entry, kind) {
  const f = entry.fields;
  if (kind === "experience") {
    return {
      title: f.title ?? null, company: f["company-name"] ?? null, location: null, current: f["current-role"] ?? null,
      startMonth: f["start-date-month"] ?? null, startYear: f["start-date-year"] ?? null,
      endMonth: f["end-date-month"] ?? null, endYear: f["end-date-year"] ?? null, description: null
    };
  }
  return {
    school: f.school ?? null, degree: f.degree ?? null, major: f.discipline ?? null, gpa: null,
    startMonth: f["start-month"] ?? null, startYear: f["start-year"] ?? null, endMonth: f["end-month"] ?? null, endYear: f["end-year"] ?? null
  };
}

function greenhouseDeleteButton(entry, kind) {
  const label = kind === "experience" ? "remove employment" : "remove education";
  const scope = entry.controls[0]?.ownerDocument;
  if (!scope) return null;
  const buttons = [...scope.querySelectorAll("button[aria-label]")].filter(button => normalizeQuestion(button.getAttribute("aria-label")) === label);
  // The remove button for an entry follows its last control in document order.
  const last = entry.controls.at(-1);
  return buttons.find(button => last && (last.compareDocumentPosition(button) & 4)) ?? null;
}

// ---- value planning ---------------------------------------------------------------

function monthValue(control, month) {
  if (!month) return null;
  if (widgetKind(control) === "spinbutton" || controlKind(control) === "number") return String(month);
  if (controlKind(control) === "select-one" || widgetKind(control)) return [MONTHS[month - 1], String(month), String(month).padStart(2, "0")];
  return MONTHS[month - 1];
}

function plannedValues(fields, row, kind, answers) {
  const values = [];
  const push = (control, value, name) => { if (control && value !== null && value !== undefined && value !== "") values.push({ control, value, name }); };
  if (kind === "websites") {
    push(fields.url, row.url, "url");
    return values;
  }
  if (kind === "experience") {
    push(fields.title, row.title, "title");
    push(fields.company, row.organization, "company");
    push(fields.location, row.location, "location");
    push(fields.current, Boolean(row.current), "current");
    push(fields.startMonth, monthValue(fields.startMonth, row.start?.month), "startMonth");
    push(fields.startYear, row.start?.year ? String(row.start.year) : null, "startYear");
    if (!row.current && row.end) {
      push(fields.endMonth, monthValue(fields.endMonth, row.end.month), "endMonth");
      push(fields.endYear, String(row.end.year), "endYear");
    }
    push(fields.description, row.bullets?.length ? formatBullets(row.bullets) : null, "description");
    return values;
  }
  // Spellings of the applicant's school a dropdown may use: the policy's own list when it has one,
  // else the built-in list (empty in the public copy).
  const schoolAliases = Array.isArray(answers?.education?.schoolOptions) ? answers.education.schoolOptions : SCHOOL_OPTIONS;
  const schoolOptions = [...new Set([row.institution, ...schoolAliases].filter(Boolean))];
  const major = answers?.major?.options ?? [row.major, "Economics"].filter(Boolean);
  if (fields.school) push(fields.school, widgetKind(fields.school) || controlKind(fields.school) === "select-one" ? schoolOptions : row.institution, "school");
  if (fields.degree) push(fields.degree, widgetKind(fields.degree) || controlKind(fields.degree) === "select-one" ? DEGREE_OPTIONS : (row.degree || DEGREE_OPTIONS[0]), "degree");
  if (fields.major) push(fields.major, widgetKind(fields.major) || controlKind(fields.major) === "select-one" ? major : major[0], "major");
  push(fields.gpa, row.gpa || answers?.education?.gpa || null, "gpa");
  push(fields.startMonth, monthValue(fields.startMonth, row.start?.month), "startMonth");
  push(fields.startYear, row.start?.year ? String(row.start.year) : null, "startYear");
  push(fields.endMonth, monthValue(fields.endMonth, row.end?.month), "endMonth");
  push(fields.endYear, row.end?.year ? String(row.end.year) : null, "endYear");
  return values;
}

async function writeValue(control, value, assertActive, root) {
  const kind = controlKind(control);
  if (widgetKind(control)) return fillWidget(control, value, { root, assertActive });
  if (kind === "checkbox") return fillControl(control, value, { assertActive, directCheck: true });
  if (Array.isArray(value) && kind !== "select-one") value = value[0];
  // exact: a pre-filled value that differs only in punctuation, bullets, or line breaks
  // (Workday's resume parser) is rewritten, not accepted.
  return fillControl(control, value, { assertActive, exact: true });
}

function entryIsEmpty(fields) {
  return Object.values(fields).filter(Boolean).every(control => {
    const kind = controlKind(control);
    if (kind === "checkbox") return true;
    if (widgetKind(control)) return !api.widgetValue(control);
    return !compact(control.value);
  });
}

// Workday's Skills box takes one chip per skill from its own catalog. Every skill on the
// tailored resume is searched: "Excel (VLOOKUP, pivot tables, VBA)" tries "Excel", then
// VLOOKUP, pivot tables, VBA as skills of their own. A skill with no catalog match is skipped;
// the field is optional, so it never stops the run.
const MAX_SKILL_SEARCHES = 20;
function skillTerms(skills) {
  const terms = [];
  for (const item of Array.isArray(skills) ? skills : []) {
    const match = String(item).match(/^([^()]+?)\s*\(([^)]*)\)\s*$/);
    if (match) terms.push(match[1].trim(), ...match[2].split(/,\s*/).map(term => term.trim()));
    else terms.push(String(item).trim());
  }
  return [...new Set(terms.filter(term => term && term.length <= 60))].slice(0, MAX_SKILL_SEARCHES);
}

async function fillSkills(input, skills, summary, root, assertActive) {
  summary.handled.add(input);
  for (const [index, term] of skillTerms(skills).entries()) {
    assertActive();
    summary.scanned += 1;
    summary.mappings.push(Object.freeze({ label: `skills ${index + 1}`, kind: "workday-multiselect", semanticKey: `resume.skills.${index}` }));
    const result = await fillWidget(input, [term], { root, assertActive });
    if (result?.written) summary.filled += 1;
    if (result?.verified) { summary.verified += 1; summary.verifiedKeys.push(`resume.skills.${index}`); }
  }
}

// Profile URLs on file (answer bank first, then the resume's own links), LinkedIn first.
function websiteRows(plan, structured) {
  const pick = key => {
    const value = plan?.answers?.profiles?.[key];
    const url = typeof value === "string" ? value : typeof value?.value === "string" ? value.value : structured?.links?.[key];
    return typeof url === "string" && /^https:\/\//.test(url.trim()) ? url.trim() : "";
  };
  return [...new Set(["linkedin", "portfolio", "github"].map(pick).filter(Boolean))].map(url => ({ url }));
}

// Per-document memory across fill passes (the content script lives as long as the page).
const redrawnToggles = new WeakSet();
const writeRetries = new Map();

// ---- entry point -----------------------------------------------------------------

async function fillSections(plan, root = globalThis.document, { assertActive = () => {} } = {}) {
  const handled = new WeakSet();
  const summary = { handled, filled: 0, verified: 0, scanned: 0, residual: [], mappings: [], verifiedKeys: [], changed: false };
  const structured = plan?.resume?.structured;
  if (!structured || typeof structured !== "object") return summary;
  const sections = [...workdaySections(root), ...greenhouseSections(root)];
  for (const section of sections) {
    if (section.kind === "skills") { await fillSkills(section.input, structured.skills, summary, root, assertActive); continue; }
    const rows = section.kind === "websites" ? websiteRows(plan, structured)
      : section.kind === "experience" ? structured.experience : structured.education;
    // Websites entries come from Workday's resume parser; an empty one beyond the profile
    // URLs on file is deleted rather than filled with a guess.
    if (!Array.isArray(rows) || (!rows.length && section.kind !== "websites")) continue;
    const entries = section.entries.slice(0, MAX_ENTRIES);
    for (const [index, entry] of entries.entries()) {
      const fields = section.flavor === "workday" ? workdayEntryFields(entry, section.kind) : greenhouseEntryFields(entry, section.kind);
      for (const control of Object.values(fields)) if (control) handled.add(control);
      const row = rows[index];
      if (!row) continue;
      for (const { control, value, name } of plannedValues(fields, row, section.kind, plan.answers)) {
        assertActive();
        summary.scanned += 1;
        const label = `${section.kind} ${index + 1} ${name}`;
        summary.mappings.push(Object.freeze({ label, kind: controlKind(control), semanticKey: `resume.${section.kind}.${index}.${name}` }));
        const result = await writeValue(control, value, assertActive, root);
        if (result?.written) summary.filled += 1;
        if (result?.verified) { summary.verified += 1; summary.verifiedKeys.push(`resume.${section.kind}.${index}.${name}`); }
        else summary.residual.push(Object.freeze({ label, kind: controlKind(control), reason: result?.reason ?? "readback-failed" }));
        // Workday redraws an entry when "I currently work here" flips (the To date appears or
        // goes) and its old inputs stop accepting writes (Intel 2026-10-04: location and current
        // write-failed on entries 2-4). Stop here and let the page be scanned again: the next
        // pass skips what already holds its value and writes the rest into the fresh inputs.
        // Bounded so a page that never settles still finishes: one stop per toggled checkbox,
        // two retries per failed field label, then the residual is reported as before.
        const toggled = name === "current" && result?.written && !redrawnToggles.has(control);
        const retry = result?.reason === "write-failed" && (writeRetries.get(label) ?? 0) < 2;
        if (toggled || retry) {
          if (toggled) redrawnToggles.add(control);
          if (retry) writeRetries.set(label, (writeRetries.get(label) ?? 0) + 1);
          summary.changed = true;
          return summary;
        }
      }
    }
    if (section.kind !== "websites" && entries.length < rows.length && section.addButton && isVisibleControl(section.addButton, root)
        && !entries.some(entry => entryIsEmpty(section.flavor === "workday" ? workdayEntryFields(entry, section.kind) : greenhouseEntryFields(entry, section.kind)))) {
      assertActive();
      section.addButton.click?.();
      summary.changed = true;
      break;
    }
    if (entries.length > rows.length) {
      const extra = entries.at(-1);
      const remove = section.flavor === "workday" ? workdayDeleteButton(extra) : greenhouseDeleteButton(extra, section.kind);
      if (remove) {
        assertActive();
        remove.click?.();
        summary.changed = true;
        break;
      }
    }
  }
  return summary;
}

Object.assign(api, { fillSections, greenhouseSections, workdaySections });
})(globalThis.InternshipApply ??= {});
