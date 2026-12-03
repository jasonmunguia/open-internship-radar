import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile
} from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve
} from "node:path";
import { homedir } from "node:os";
import { inspectPdf as inspectPdfFile } from "./files.js";
import { freezeModelValue, isPlainModelObject } from "./model-client.js";
import { selectGraduationYear } from "./resumes.js";
import { buildStructuredResumeProfile, plainText } from "./resume-structured.js";

export const DEFAULT_RESUME_SOURCE_ROOT = join(homedir(), "Desktop", "Resumes", "variants", "src");
export const DEFAULT_RESUME_RENDERED_ROOT = join(homedir(), "Desktop", "Resumes", "variants", "rendered");
export const DEFAULT_APPLICATIONS_ROOT = join(homedir(), "Desktop", "Resumes", "applications");
export const DEFAULT_PDFLATEX_PATH = join(homedir(), "Library", "TinyTeX", "bin", "universal-darwin", "pdflatex");

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_PROCESS_OUTPUT_BYTES = 4 * 1024 * 1024;
// No limit: a loaded machine once failed a tailored build (2026-10-02); pdflatex runs nonstop.
const PROCESS_TIMEOUT_MS = Infinity;

const PROPOSAL_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: Object.freeze(["variant", "tailor", "evidenceIds", "replacements"]),
  properties: Object.freeze({
    variant: Object.freeze({ type: "string", minLength: 1, maxLength: 64 }),
    tailor: Object.freeze({ type: "boolean", const: true }),
    evidenceIds: Object.freeze({
      type: "array",
      minItems: 0,
      maxItems: 32,
      uniqueItems: true,
      items: Object.freeze({ type: "string", minLength: 1, maxLength: 128 })
    }),
    replacements: Object.freeze({
      type: "array",
      minItems: 1,
      maxItems: 24,
      items: Object.freeze({
        type: "object",
        additionalProperties: false,
        required: Object.freeze(["start", "end", "expected", "replacement", "evidenceIds"]),
        properties: Object.freeze({
          start: Object.freeze({ type: "integer", minimum: 0 }),
          end: Object.freeze({ type: "integer", minimum: 1 }),
          expected: Object.freeze({ type: "string", minLength: 1, maxLength: 10000 }),
          replacement: Object.freeze({ type: "string", minLength: 1, maxLength: 10000 }),
          evidenceIds: Object.freeze({
            type: "array",
            minItems: 0,
            maxItems: 1,
            uniqueItems: true,
            items: Object.freeze({ type: "string", minLength: 1, maxLength: 128 })
          })
        })
      })
    })
  })
});

function plain(value, message = "Invalid tailoring input.") {
  if (!isPlainModelObject(value)) throw new TypeError(message);
  return value;
}

function exactKeys(value, allowed, message = "Invalid tailoring proposal.") {
  plain(value, message);
  const keys = Object.keys(value);
  if (keys.length !== allowed.length || keys.some(key => !allowed.includes(key))) {
    throw new TypeError(message);
  }
}

function allowedKeys(value, required, allowed, message) {
  plain(value, message);
  const keys = Object.keys(value);
  if (required.some(key => !keys.includes(key)) || keys.some(key => !allowed.includes(key))) {
    throw new TypeError(message);
  }
}

function boundedText(value, name, maximum = 10000) {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || value.includes("\0")) {
    throw new TypeError(`Invalid ${name}.`);
  }
  return value;
}

function identifier(value, name = "evidence id", maximum = 128) {
  const result = boundedText(value, name, maximum);
  if (!/^[A-Za-z0-9_.:-]+$/.test(result)) throw new TypeError(`Invalid ${name}.`);
  return result;
}

function variantIdentifier(value) {
  const result = identifier(value, "variant", 64);
  if (!/^[A-Za-z0-9_.-]+$/.test(result)) throw new TypeError("Invalid variant.");
  return result;
}

function uniqueIdentifiers(value, name, maximum, allowEmpty = false) {
  if (!Array.isArray(value) || value.length > maximum || (!allowEmpty && value.length === 0)) {
    throw new TypeError(`Invalid ${name}.`);
  }
  const result = value.map(item => identifier(item));
  if (new Set(result).size !== result.length) throw new TypeError(`Invalid ${name}.`);
  return result;
}

function physicalLineContainer(sourceText, start, end) {
  if (start < 0 || end <= start || end > sourceText.length) return false;
  const beginsLine = start === 0 || sourceText[start - 1] === "\n";
  const endsLine = end === sourceText.length || sourceText[end] === "\n"
    || (sourceText[end] === "\r" && sourceText[end + 1] === "\n");
  return beginsLine && endsLine && !sourceText.slice(start, end).includes("\n");
}

function trimmedBounds(value, absoluteStart) {
  const leading = value.match(/^\s*/u)[0].length;
  const trailing = value.match(/\s*$/u)[0].length;
  return {
    start: absoluteStart + leading,
    end: absoluteStart + value.length - trailing,
    text: value.slice(leading, value.length - trailing)
  };
}

function sourceSectionAt(sourceText, position) {
  const lines = sourceText.slice(0, position).split(/\r?\n/u);
  let section = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const latex = trimmed.match(/^\\section\s*\{([^{}]{1,120})\}\s*$/u);
    const heading = (latex?.[1] ?? trimmed).normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
    if (/^(?:professional |relevant |work )?experience$/u.test(heading)) section = "experience";
    else if (/^(?:education|projects?|skills?|leadership(?: and extracurriculars)?|activities|awards|certifications|interests)$/u.test(heading)) {
      section = heading;
    }
  }
  return section;
}

function matchingBrace(value, opening) {
  let depth = 0;
  for (let position = opening; position < value.length; position += 1) {
    if (value[position] === "\\") {
      position += 1;
      continue;
    }
    if (value[position] === "{") depth += 1;
    if (value[position] === "}") {
      depth -= 1;
      if (depth === 0) return position;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function parserProvesClaim(span, sourceText) {
  if (!physicalLineContainer(sourceText, span.containerStart, span.containerEnd)) return false;
  const container = sourceText.slice(span.containerStart, span.containerEnd);
  if (container !== span.containerExpected) return false;
  const trimmed = trimmedBounds(container, span.containerStart);
  if (!trimmed.text) return false;

  if (span.parser === "plain_line") {
    return sourceSectionAt(sourceText, span.containerStart) === "experience"
      && span.start === trimmed.start && span.end === trimmed.end;
  }
  if (span.parser === "latex_item") {
    const match = trimmed.text.match(/^\\item\s+/u);
    if (!match) return false;
    return span.start === trimmed.start + match[0].length && span.end === trimmed.end;
  }
  if (span.parser === "latex_command_argument") {
    const match = trimmed.text.match(/^\\(?:resumeItem|resumeSubItem)\s*\{/u);
    if (!match) return false;
    const opening = match[0].lastIndexOf("{");
    const closing = matchingBrace(trimmed.text, opening);
    if (closing !== trimmed.text.length - 1) return false;
    return span.start === trimmed.start + opening + 1
      && span.end === trimmed.start + closing;
  }
  return false;
}

function normalizeEvidenceIndex(value) {
  allowedKeys(
    value,
    ["sourceText", "items"],
    ["sourceText", "items", "editableSpans"],
    "Invalid evidence index."
  );
  const sourceText = typeof value.sourceText === "string" ? value.sourceText : null;
  if (sourceText === null || Buffer.byteLength(sourceText) > MAX_SOURCE_BYTES) {
    throw new TypeError("Invalid evidence source text.");
  }
  plain(value.items, "Invalid evidence items.");
  const entries = Object.entries(value.items);
  if (entries.length > 256) throw new TypeError("Invalid evidence items.");
  const items = {};
  for (const [rawId, record] of entries) {
    const id = identifier(rawId);
    plain(record, "Invalid evidence record.");
    if (typeof record.verified !== "boolean") throw new TypeError("Invalid evidence record.");
    if (typeof record.statement !== "string" || record.statement.length > 10000) {
      throw new TypeError("Invalid evidence record.");
    }
    if (record.organization !== undefined
      && (typeof record.organization !== "string" || !record.organization.trim()
        || record.organization.length > 300 || record.organization.includes("\0"))) {
      throw new TypeError("Invalid evidence record.");
    }
    items[id] = freezeModelValue({ ...record });
  }
  const rawEditableSpans = value.editableSpans ?? [];
  if (!Array.isArray(rawEditableSpans) || rawEditableSpans.length > 24) {
    throw new TypeError("Invalid editable source spans.");
  }
  const editableSpans = rawEditableSpans.map(span => {
    exactKeys(span, [
      "start",
      "end",
      "expected",
      "containerStart",
      "containerEnd",
      "containerExpected",
      "parser",
      "organization"
    ], "Invalid editable source span.");
    if (!Number.isSafeInteger(span.start) || span.start < 0
      || !Number.isSafeInteger(span.end) || span.end <= span.start
      || span.end > sourceText.length
      || typeof span.expected !== "string" || !span.expected
      || sourceText.slice(span.start, span.end) !== span.expected
      || !Number.isSafeInteger(span.containerStart) || span.containerStart < 0
      || !Number.isSafeInteger(span.containerEnd) || span.containerEnd <= span.containerStart
      || span.containerStart > span.start || span.containerEnd < span.end
      || typeof span.containerExpected !== "string" || !span.containerExpected
      || typeof span.parser !== "string"
      || typeof span.organization !== "string" || !span.organization.trim()
      || span.organization.length > 300 || span.organization.includes("\0")
      || !parserProvesClaim(span, sourceText)) {
      throw new TypeError("Editable span is not in a parser-proven experience section or supported claim container.");
    }
    if (span.expected.length > 10000 || span.containerExpected.length > 20000) {
      throw new TypeError("Invalid editable source span.");
    }
    return {
      start: span.start,
      end: span.end,
      expected: span.expected,
      containerStart: span.containerStart,
      containerEnd: span.containerEnd,
      containerExpected: span.containerExpected,
      parser: span.parser,
      organization: span.organization
    };
  }).sort((left, right) => left.start - right.start);
  for (let position = 1; position < editableSpans.length; position += 1) {
    if (editableSpans[position].containerStart < editableSpans[position - 1].containerEnd) {
      throw new TypeError("Editable source spans overlap.");
    }
  }
  return freezeModelValue({ sourceText, items, editableSpans });
}

function requireEvidence(id, index) {
  const record = index.items[id];
  if (!record) throw new TypeError("Tailoring proposal references unknown evidence.");
  if (record.verified !== true) throw new TypeError("Tailoring proposal references unverified evidence.");
  return record;
}

// Tailoring contract: the model rewrites a bullet in plain text to lead with what the posting
// values, but it may not add facts. Numbers must already be in that bullet or in verified
// evidence for the same organization; names must already be on the resume; linked phrases
// stay verbatim so applyReplacements can re-attach the hyperlink; length stays near the original.
const LINK_MACRO = /\\underline\{\\href\{[^{}]*\}\{([^{}]*)\}\}|\\href\{[^{}]*\}\{([^{}]*)\}/gu;

function numericFacts(text) {
  return new Set((text.match(/\d[\d,.]*/gu) ?? []).map(token => token.replace(/,/gu, "").replace(/\.$/u, "")));
}

function linkedPhrases(expected) {
  return [...expected.matchAll(LINK_MACRO)].map(match => plainText(match[1] ?? match[2]).trim()).filter(Boolean);
}

function assertGroundedRewrite(replacement, editableSpan, index) {
  if (/[\\{}\u0000-\u001f\u007f]/u.test(replacement)) {
    throw new TypeError("Replacement must be plain text.");
  }
  const original = plainText(editableSpan.expected);
  // No upper length cap (rule deleted 2026-10-02): page layout is owned by the gates (1 page,
  // check_fill). Only a rewrite that drops most of the bullet is rejected.
  if (replacement.length < Math.floor(original.length * 0.5)) {
    throw new TypeError("Replacement length is out of bounds.");
  }
  if (/(?:^|[^\p{L}])(?:I|me|my|myself)(?![\p{L}'])/u.test(replacement)) {
    throw new TypeError("Replacement uses first person.");
  }
  for (const phrase of linkedPhrases(editableSpan.expected)) {
    if (!replacement.includes(phrase)) throw new TypeError("Replacement drops a linked phrase.");
  }
  const sameOrganization = Object.values(index.items)
    .filter(item => item.verified === true && item.profile === undefined && item.organization === editableSpan.organization)
    .map(item => item.statement);
  const allowedNumbers = numericFacts([original, ...sameOrganization].join(" "));
  for (const number of numericFacts(replacement)) {
    if (!allowedNumbers.has(number)) throw new TypeError("Replacement introduces facts outside the verified evidence.");
  }
  const vocabulary = plainText([index.sourceText, ...Object.values(index.items).map(item => item.statement)].join("\n")).toLowerCase();
  const names = replacement.match(/(?<!^)(?<=[\s(\u201c"'/-])\p{Lu}[\p{L}\p{N}'&.-]*/gu) ?? [];
  for (const name of names) {
    if (!vocabulary.includes(name.replace(/[.,;:]+$/u, "").toLowerCase())) {
      throw new TypeError("Replacement introduces facts outside the verified evidence.");
    }
  }
}

function normalizeReplacement(value, index) {
  exactKeys(value, ["start", "end", "expected", "replacement", "evidenceIds"]);
  if (!Number.isSafeInteger(value.start) || value.start < 0
    || !Number.isSafeInteger(value.end) || value.end <= value.start
    || value.end > index.sourceText.length) {
    throw new TypeError("Invalid exact replacement span.");
  }
  const expected = boundedText(value.expected, "expected source span");
  const replacement = boundedText(value.replacement, "replacement text");
  if (index.sourceText.slice(value.start, value.end) !== expected) {
    throw new TypeError("Invalid exact replacement span.");
  }
  const editableSpan = index.editableSpans.find(span => (
    span.start === value.start && span.end === value.end && span.expected === expected
  ));
  if (!editableSpan) {
    throw new TypeError("Replacement is outside the approved editable spans.");
  }
  const evidenceIds = uniqueIdentifiers(value.evidenceIds, "replacement evidence ids", 1, true);
  if (evidenceIds.length) {
    const evidence = requireEvidence(evidenceIds[0], index);
    if (evidence.profile !== undefined) throw new TypeError("Replacement must cite a verified claim.");
    if (typeof evidence.organization !== "string"
        || evidence.organization !== editableSpan.organization) {
      throw new TypeError("Replacement evidence belongs to a different organization.");
    }
  }
  assertGroundedRewrite(replacement, editableSpan, index);
  return {
    start: value.start,
    end: value.end,
    expected,
    replacement,
    evidenceIds
  };
}

export function validateTailoring(proposal, evidenceIndex, { allowedEvidenceIds } = {}) {
  exactKeys(proposal, ["variant", "tailor", "evidenceIds", "replacements"]);
  const index = normalizeEvidenceIndex(evidenceIndex);
  const variant = variantIdentifier(proposal.variant);
  if (typeof proposal.tailor !== "boolean") throw new TypeError("Invalid tailoring proposal.");
  const evidenceIds = uniqueIdentifiers(proposal.evidenceIds, "proposal evidence ids", 32, true);
  if (allowedEvidenceIds === undefined) {
    throw new TypeError("Selected candidate evidence is required.");
  }
  const selectedEvidence = new Set(uniqueIdentifiers(
    allowedEvidenceIds,
    "selected candidate evidence ids",
    32,
    true
  ));
  if (evidenceIds.some(id => !selectedEvidence.has(id))) {
    throw new TypeError("Tailoring proposal is outside selected candidate evidence.");
  }
  for (const id of evidenceIds) requireEvidence(id, index);
  if (!Array.isArray(proposal.replacements) || proposal.replacements.length > 24
    || (proposal.tailor && proposal.replacements.length === 0)
    || (!proposal.tailor && proposal.replacements.length !== 0)) {
    throw new TypeError("Invalid tailoring proposal.");
  }
  const replacements = proposal.replacements
    .map(item => normalizeReplacement(item, index))
    .sort((left, right) => left.start - right.start);
  const permitted = new Set(evidenceIds);
  const used = new Set();
  for (let position = 0; position < replacements.length; position += 1) {
    const replacement = replacements[position];
    if (position > 0 && replacement.start < replacements[position - 1].end) {
      throw new TypeError("Tailoring replacement spans overlap.");
    }
    for (const id of replacement.evidenceIds) {
      if (!permitted.has(id)) throw new TypeError("Replacement references undeclared evidence.");
      if (used.has(id)) throw new TypeError("Tailoring evidence may be used only once.");
      used.add(id);
    }
  }
  if (evidenceIds.some(id => !used.has(id))) {
    throw new TypeError("Tailoring proposal includes unused evidence.");
  }
  return freezeModelValue({ variant, tailor: proposal.tailor, evidenceIds, replacements });
}

function boundedJob(job) {
  plain(job, "Invalid tailoring job.");
  const output = {};
  for (const [key, limit] of [["company", 300], ["title", 500], ["description", 20000]]) {
    const value = job[key];
    // An empty description is no description: tailor from the title and company alone.
    if (value === undefined || (key === "description" && typeof value === "string" && !value.trim())) continue;
    output[key] = boundedText(value, `job ${key}`, limit);
  }
  if (!output.title) throw new TypeError("Invalid job title.");
  return output;
}

const TAILORING_RULES = Object.freeze([
  "Rewrite the 3 to 8 bullets most relevant to this posting so each leads with the skills and outcomes the posting asks for; mirror its vocabulary only where it is truthful. Leave the other bullets alone.",
  "Each replacement is plain prose in resume voice (no \"I\", \"me\", or \"my\"): no LaTeX, backslashes, or braces. Copy the bullet's `start`, `end`, and `expected` exactly as given.",
  "Every number, metric, date, company, product, tool, and person in a replacement must already appear in that bullet's `text` or in `evidence` for the same organization. Never add, round, or escalate a figure or an outcome; never promote the funnel stage (negotiated is not closed).",
  "Keep every phrase listed in a bullet's `links` verbatim; it carries a hyperlink.",
  "Cite an `evidence` id on a replacement only when you drew a fact from it; otherwise leave its `evidenceIds` empty."
]);

export async function proposeTailoring(job, evidence, { model, variant, allowedEvidenceIds, feedback } = {}) {
  if (!model || typeof model.completeJson !== "function") {
    throw new TypeError("A bounded model client is required for resume tailoring.");
  }
  if (allowedEvidenceIds === undefined) {
    throw new TypeError("Selected candidate evidence is required.");
  }
  const safeVariant = variantIdentifier(variant);
  const index = normalizeEvidenceIndex(evidence);
  const permitted = new Set(uniqueIdentifiers(allowedEvidenceIds, "selected candidate evidence ids", 32, true));
  const verifiedEvidence = Object.entries(index.items)
    .filter(([id, item]) => item.verified === true && item.profile === undefined
      && permitted.has(id))
    .map(([id, item]) => ({ id, statement: item.statement, organization: item.organization }));
  const response = await model.completeJson({
    task: "resume_tailoring",
    context: {
      job: boundedJob(job),
      variant: safeVariant,
      rules: typeof feedback === "string" && feedback.trim() ? [...TAILORING_RULES, feedback.trim().slice(0, 500)] : TAILORING_RULES,
      bullets: index.editableSpans.map(span => ({
        start: span.start,
        end: span.end,
        expected: span.expected,
        organization: span.organization,
        text: plainText(span.expected),
        links: linkedPhrases(span.expected)
      })),
      evidence: verifiedEvidence
    },
    responseSchema: PROPOSAL_SCHEMA
  });
  // One bad rewrite must not void the good ones: keep each replacement that passes the contract
  // on its own, then validate the kept set as a whole. Nothing kept is reported with the reasons
  // so the caller can ask again with feedback.
  const kept = [];
  const dropped = [];
  for (const item of Array.isArray(response?.replacements) ? response.replacements : []) {
    try {
      normalizeReplacement(item, index);
      kept.push(item);
    } catch (error) {
      dropped.push(error?.message ?? "invalid replacement");
    }
  }
  if (!kept.length) {
    throw Object.assign(new TypeError("No tailoring replacement passed validation."), {
      code: "TAILORING_EMPTY",
      reasons: [...new Set(dropped)].slice(0, 6)
    });
  }
  const used = new Set(kept.flatMap(item => Array.isArray(item.evidenceIds) ? item.evidenceIds : []));
  const validated = validateTailoring({
    variant: response?.variant,
    tailor: response?.tailor,
    evidenceIds: [...used],
    replacements: kept
  }, index, { allowedEvidenceIds });
  if (validated.variant !== safeVariant || validated.tailor !== true) {
    throw new TypeError("Invalid tailoring proposal.");
  }
  return Object.freeze({ ...validated, dropped: Object.freeze(dropped) });
}

export async function resolveTailoringDecision(selection, evidence, {
  model,
  sourceRoot = process.env.APPLICATION_RESUME_SOURCE_ROOT ?? DEFAULT_RESUME_SOURCE_ROOT,
  feedback
} = {}) {
  const binding = await validateSelectionBinding(selection, evidence, {
    sourceRoot,
    phase: "awaiting_tailoring"
  });
  const proposal = await proposeTailoring(binding.decision.job, binding.index, {
    model,
    variant: binding.decision.variant,
    allowedEvidenceIds: binding.allowedEvidenceIds,
    feedback
  });
  return freezeModelValue({
    ...binding.decision,
    evidenceIds: proposal.evidenceIds,
    replacements: proposal.replacements,
    evidenceIndex: binding.index,
    tailoringState: "resolved"
  });
}

function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function within(child, parent) {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && path !== ".." && !isAbsolute(path));
}

function slug(value) {
  const normalized = boundedText(value, "snapshot label", 500)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  if (!normalized) throw new TypeError("Invalid snapshot label.");
  return normalized;
}

function snapshotDate(value, clock) {
  if (value !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError("Invalid snapshot date.");
  }
  const date = value ?? clock().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new TypeError("Invalid snapshot date.");
  return date;
}

function normalizedDocumentText(value) {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

const EMAIL_ATOM = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~@-]/;
const ALPHANUMERIC = /[\p{L}\p{N}]/u;

function boundedTextOccurrences(value, expected, boundaryCharacter, { caseInsensitive = false } = {}) {
  if (typeof value !== "string" || typeof expected !== "string" || !expected) return [];
  const haystack = caseInsensitive ? value.toLowerCase() : value;
  const needle = caseInsensitive ? expected.toLowerCase() : expected;
  const positions = [];
  let position = haystack.indexOf(needle);
  while (position >= 0) {
    const before = position > 0 ? haystack[position - 1] : "";
    const afterPosition = position + needle.length;
    const after = afterPosition < haystack.length ? haystack[afterPosition] : "";
    if ((!before || !boundaryCharacter.test(before)) && (!after || !boundaryCharacter.test(after))) {
      positions.push(position);
    }
    position = haystack.indexOf(needle, position + 1);
  }
  return positions;
}

function containsBoundedText(value, expected, boundaryCharacter, options = {}) {
  return boundedTextOccurrences(value, expected, boundaryCharacter, options).length > 0;
}

function exactTextOccurrences(value, expected) {
  if (typeof value !== "string" || typeof expected !== "string" || !expected) return [];
  const positions = [];
  let position = value.indexOf(expected);
  while (position >= 0) {
    positions.push(position);
    position = value.indexOf(expected, position + 1);
  }
  return positions;
}

function resumeSemanticLine(value) {
  return value.normalize("NFKC")
    .replace(/\\section\s*\{([^{}]*)\}/gu, "$1")
    .replace(/\\(?:orgline|roleline)\s*/gu, " ")
    .replace(/\\&/gu, " and ")
    .replace(/\\[A-Za-z@]+/gu, " ")
    .replace(/[{}$]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function graduationEvidence(value) {
  const lines = value.split(/\r?\n/u).map(resumeSemanticLine).filter(Boolean);
  const evidence = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/\b(?:graduat(?:e|es|ed|ing|ion)(?: date)?|degree completion(?: date)?|class of)\b/iu.test(line)
      && /(?<![\p{L}\p{N}])20\d{2}(?![\p{L}\p{N}])/u.test(line)) {
      evidence.push(line);
    }
    if (/^education$/iu.test(line)) {
      const block = [];
      for (let next = index + 1; next < lines.length && next <= index + 20; next += 1) {
        if (/^(?:(?:professional|work|relevant) )?(?:experience|projects?|skills?|leadership|activities|awards|certifications|interests)$/iu.test(lines[next])) break;
        block.push(lines[next]);
      }
      const education = block.join(" ");
      if (/\b(?:bachelor|master|doctorate|B\.?A\.?|B\.?S\.?)\b/iu.test(education)
        && /(?<![\p{L}\p{N}])20\d{2}(?![\p{L}\p{N}])/u.test(education)) evidence.push(education);
    }
  }
  return evidence;
}

export function provesSelectedResumeText(value, email, year, graduationMarker = String(year)) {
  if (typeof value !== "string" || Buffer.byteLength(value) > 1024 * 1024
    || typeof email !== "string" || ![2027, 2028].includes(year)
    || typeof graduationMarker !== "string" || !graduationMarker.trim()) return false;
  const normalized = value.normalize("NFKC");
  // LaTeX sources wrap the address (\href{mailto:...}{\underline{...}}); braces and
  // backslashes are word characters to the address regex, so treat them as spaces first.
  const emails = [...normalized.replace(/[{}\\]/gu, " ").matchAll(/[\p{L}\p{N}.!#$%&'*+/=?^_`|~-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+/gu)]
    .map(match => match[0].toLowerCase());
  if (emails.length === 0 || emails.some(observed => observed !== email.normalize("NFKC").toLowerCase())) return false;
  if (!containsBoundedText(
    normalizedDocumentText(normalized),
    normalizedDocumentText(graduationMarker),
    ALPHANUMERIC
  )) return false;
  const evidence = graduationEvidence(normalized);
  if (evidence.length === 0 || evidence.some(line => /\b(?:not|either|or|before|after|between)\b/iu.test(line))) return false;
  const years = evidence.flatMap(line => (
    [...line.matchAll(/(?<![\p{L}\p{N}])20\d{2}(?![\p{L}\p{N}])/gu)].map(match => Number(match[0]))
  )).filter(observed => observed >= 2027);
  return years.length > 0 && years.every(observed => observed === year);
}

function alphanumericOnly(value) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

// PDF text extraction loses ligatures, hyphenation and dash/quote forms, so the tailored claim
// is matched on letters and digits only. Measured on 71 standing bullets: 71/71 match once.
function exactTailoredClaimOnce(value, statement) {
  const finalText = alphanumericOnly(value);
  const claim = alphanumericOnly(statement);
  return claim.length > 0 && finalText.split(claim).length === 2;
}

function exactProfileRow(record, finalText) {
  if (!isPlainModelObject(record.profile) || !["education", "experience"].includes(record.profile.section)) {
    return { reason: "structured_row_binding_invalid" };
  }
  if (typeof record.exactResumeText !== "string"
    || !record.exactResumeText.trim()) return { reason: "structured_row_not_found_in_final_resume" };
  const exactText = normalizedDocumentText(record.exactResumeText);
  const normalizedFinal = normalizedDocumentText(finalText);
  const positions = exactTextOccurrences(normalizedFinal, exactText);
  if (positions.length === 0) return { reason: "structured_row_not_found_in_final_resume" };
  if (positions.length !== 1) {
    return { reason: "structured_row_ambiguous_in_final_resume" };
  }
  const allowed = record.profile.section === "education"
    ? ["section", "institution", "degree", "major", "startDate", "endDate"]
    : ["section", "organization", "title", "startDate", "endDate"];
  if (Object.keys(record.profile).length !== allowed.length
    || Object.keys(record.profile).some(key => !allowed.includes(key))
    || !isPlainModelObject(record.profileBinding)
    || record.profileBinding.version !== "canonical_field_spans_v1"
    || record.profileBinding.rowSha256 !== sha256(exactText)
    || !isPlainModelObject(record.profileBinding.fields)
    || Object.keys(record.profileBinding).length !== 3
    || Object.keys(record.profileBinding.fields).length !== allowed.length - 1
    || Object.keys(record.profileBinding.fields).some(key => !allowed.slice(1).includes(key))) {
    return { reason: "structured_row_binding_invalid" };
  }
  const row = {};
  const spans = [];
  for (const key of allowed.slice(1)) {
    const value = record.profile[key];
    const span = record.profileBinding.fields[key];
    const expected = typeof value === "string" ? normalizedDocumentText(value) : "";
    if (!expected || value.length > 300 || !isPlainModelObject(span)
      || Object.keys(span).length !== 3
      || !["start", "end", "expected"].every(field => Object.hasOwn(span, field))
      || !Number.isSafeInteger(span.start) || span.start < 0
      || !Number.isSafeInteger(span.end) || span.end <= span.start || span.end > exactText.length
      || span.expected !== expected || exactText.slice(span.start, span.end) !== expected) {
      return { reason: "structured_row_binding_invalid" };
    }
    spans.push({ start: span.start, end: span.end });
    row[key] = value;
  }
  spans.sort((left, right) => left.start - right.start);
  if (spans.some((span, index) => index > 0 && span.start < spans[index - 1].end)) {
    return { reason: "structured_row_binding_invalid" };
  }
  return { position: positions[0], end: positions[0] + exactText.length, row };
}

function latexArguments(line, command, expectedCount = 2) {
  const match = line.match(new RegExp(`^\\\\${command}\\s*`, "u"));
  if (!match) return null;
  const argumentsFound = [];
  let position = match[0].length;
  while (position < line.length) {
    while (/\s/u.test(line[position] ?? "")) position += 1;
    if (line[position] !== "{") break;
    const start = position + 1;
    let depth = 1;
    position += 1;
    while (position < line.length && depth > 0) {
      if (line[position] === "\\" && position + 1 < line.length) {
        position += 2;
        continue;
      }
      if (line[position] === "{") depth += 1;
      else if (line[position] === "}") depth -= 1;
      position += 1;
    }
    if (depth !== 0) return null;
    argumentsFound.push(line.slice(start, position - 1));
  }
  if (line.slice(position).trim() || argumentsFound.length !== expectedCount) return null;
  return argumentsFound;
}

function plainLatexField(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 500) return null;
  const plainText = value.normalize("NFKC")
    .replace(/\\([&%_$#{}])/gu, "$1")
    .replace(/\\to\b/gu, " to ")
    .replace(/\$/gu, "")
    .replace(/~/gu, " ")
    .replace(/--+|[‐‑‒–—―−]/gu, " - ")
    .replace(/\s+/gu, " ")
    .trim();
  return !plainText || /[\\{}]/u.test(plainText) ? null : plainText;
}

function proofText(value) {
  return value.normalize("NFKC")
    .replace(/\\([&%_$#{}])/gu, "$1")
    .replace(/\\to\b|→/gu, " to ")
    .replace(/\$/gu, "")
    .replace(/--+|[‐‑‒–—―−]/gu, " ")
    .replace(/[^\p{L}\p{N}@.+#%&]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function dateRange(value) {
  const parts = value.split(/\s*(?:--+|[‐‑‒–—―−])\s*/u).map(plainLatexField);
  if (parts.length !== 2 || parts.some(part => !part || part.length > 80)) return null;
  return { startDate: parts[0], endDate: parts[1] };
}

function degreeAndMajor(value) {
  const plainText = plainLatexField(value);
  if (!plainText) return null;
  const match = plainText.match(/^((?:Bachelor|Master|Doctor)(?:'s)?(?: of [\p{L}. ]+)?|B\.?[AS]\.?|M\.?[AS]\.?|Ph\.?D\.?)\s+in\s+(.+)$/iu);
  if (!match?.[1]?.trim() || !match?.[2]?.trim()) return null;
  return { degree: match[1].trim(), major: match[2].trim() };
}

function sourceProfileSection(line) {
  const argumentsFound = latexArguments(line.trim(), "section", 1);
  if (!argumentsFound) return null;
  const heading = plainLatexField(argumentsFound[0])?.toLowerCase();
  if (heading === "education") return "education";
  if (/^(?:professional |relevant |work )?experience$/u.test(heading ?? "")) return "experience";
  return "other";
}

function profileResidual(evidenceId, section, reason) {
  return { evidenceId, section, reason };
}

export function buildVerifiedResumeProfile(sourceText, finalText) {
  if (typeof sourceText !== "string" || Buffer.byteLength(sourceText) > MAX_SOURCE_BYTES
    || typeof finalText !== "string" || Buffer.byteLength(finalText) > 1024 * 1024) {
    throw new TypeError("Invalid resume profile source.");
  }
  const education = [];
  const experience = [];
  const residuals = [];
  const counters = { education: 0, experience: 0 };
  const rendered = proofText(finalText);
  let section = null;
  let pending = null;

  function nextId(targetSection) {
    counters[targetSection] += 1;
    return `source.${targetSection}.${counters[targetSection]}`;
  }
  function rejectPending(reason) {
    if (!pending) return;
    residuals.push(profileResidual(pending.evidenceId, pending.section, reason));
    pending = null;
  }

  for (const rawLine of sourceText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const nextSection = sourceProfileSection(line);
    if (nextSection !== null) {
      rejectPending("structured_row_binding_invalid");
      section = nextSection === "other" ? null : nextSection;
      continue;
    }
    if (!section) continue;
    if (/^\\orgline\b/u.test(line)) {
      rejectPending("structured_row_binding_invalid");
      const organization = latexArguments(line, "orgline");
      const evidenceId = nextId(section);
      if (!organization) {
        residuals.push(profileResidual(evidenceId, section, "structured_row_binding_invalid"));
        continue;
      }
      pending = { section, evidenceId, organization };
      continue;
    }
    if (!/^\\roleline\b/u.test(line)) continue;
    const role = latexArguments(line, "roleline");
    if (!pending || !role) {
      if (pending) rejectPending("structured_row_binding_invalid");
      else residuals.push(profileResidual(nextId(section), section, "structured_row_binding_invalid"));
      continue;
    }
    const current = pending;
    pending = null;
    const institutionOrOrganization = plainLatexField(current.organization[0]);
    const location = plainLatexField(current.organization[1]);
    const roleOrDegree = plainLatexField(role[0]);
    const dates = dateRange(role[1]);
    const exactRow = [
      institutionOrOrganization,
      location,
      roleOrDegree,
      dates?.startDate,
      dates?.endDate
    ].filter(Boolean).join(" ");
    if (!institutionOrOrganization || !location || !roleOrDegree || !dates
      || boundedTextOccurrences(rendered, proofText(exactRow), ALPHANUMERIC).length !== 1) {
      residuals.push(profileResidual(current.evidenceId, section, "structured_row_not_found_in_final_resume"));
      continue;
    }
    if (section === "education") {
      const educationFields = degreeAndMajor(role[0]);
      if (!educationFields) {
        residuals.push(profileResidual(current.evidenceId, section, "structured_row_binding_invalid"));
        continue;
      }
      education.push({
        institution: institutionOrOrganization,
        ...educationFields,
        ...dates
      });
    } else {
      experience.push({
        organization: institutionOrOrganization,
        title: roleOrDegree,
        ...dates
      });
    }
  }
  rejectPending("structured_row_binding_invalid");
  if (education.length === 0 && experience.length === 0 && residuals.length === 0) {
    residuals.push(profileResidual("source.profile", "unknown", "structured_source_profile_unavailable"));
  }
  return freezeModelValue({ education, experience, residuals });
}

function buildResumeProfile(index, finalText) {
  const education = [];
  const experience = [];
  const residuals = [];
  const parsedRows = [];
  const hasProfileEvidence = Object.values(index.items).some(record => (
    Object.hasOwn(record, "profile")
    || Object.hasOwn(record, "profileBinding")
    || Object.hasOwn(record, "exactResumeText")
  ));
  if (!hasProfileEvidence) return buildVerifiedResumeProfile(index.sourceText, finalText);
  for (const [evidenceId, record] of Object.entries(index.items).sort(([left], [right]) => left.localeCompare(right))) {
    const profileBearing = Object.hasOwn(record, "profile")
      || Object.hasOwn(record, "profileBinding")
      || Object.hasOwn(record, "exactResumeText");
    if (!profileBearing) continue;
    const section = isPlainModelObject(record.profile) && ["education", "experience"].includes(record.profile.section)
      ? record.profile.section
      : "unknown";
    if (record.verified !== true) {
      residuals.push({ evidenceId, section, reason: "profile_evidence_not_verified" });
      continue;
    }
    const parsed = exactProfileRow(record, finalText);
    if (!parsed.row) {
      residuals.push({ evidenceId, section, reason: parsed.reason });
      continue;
    }
    parsedRows.push({ evidenceId, section, position: parsed.position, end: parsed.end, row: parsed.row });
  }
  const duplicateEvidence = new Set();
  for (let left = 0; left < parsedRows.length; left += 1) {
    for (let right = left + 1; right < parsedRows.length; right += 1) {
      if (parsedRows[left].position < parsedRows[right].end && parsedRows[right].position < parsedRows[left].end) {
        duplicateEvidence.add(parsedRows[left].evidenceId);
        duplicateEvidence.add(parsedRows[right].evidenceId);
      }
    }
  }
  for (const parsed of parsedRows) {
    if (duplicateEvidence.has(parsed.evidenceId)) {
      residuals.push({
        evidenceId: parsed.evidenceId,
        section: parsed.section,
        reason: "structured_row_duplicate_evidence"
      });
      continue;
    }
    const target = parsed.section === "education" ? education : experience;
    target.push({ position: parsed.position, row: { evidenceId: parsed.evidenceId, ...parsed.row } });
  }
  const rows = entries => entries.sort((left, right) => left.position - right.position).map(entry => entry.row);
  return freezeModelValue({ education: rows(education), experience: rows(experience), residuals });
}

function applyReplacements(sourceText, replacements) {
  const latexEscapes = {
    "\\": "\\textbackslash{}",
    "{": "\\{",
    "}": "\\}",
    "%": "\\%",
    "$": "\\$",
    "&": "\\&",
    "#": "\\#",
    "_": "\\_",
    "~": "\\textasciitilde{}",
    "^": "\\textasciicircum{}"
  };
  let tailored = sourceText;
  for (const replacement of [...replacements].sort((left, right) => right.start - left.start)) {
    let safeReplacement = replacement.replacement.replace(/[\\{}%$&#_~^]/g, character => latexEscapes[character]);
    for (const match of replacement.expected.matchAll(LINK_MACRO)) {
      const anchor = plainText(match[1] ?? match[2]).trim().replace(/[\\{}%$&#_~^]/g, character => latexEscapes[character]);
      if (anchor && safeReplacement.includes(anchor)) safeReplacement = safeReplacement.replace(anchor, match[0]);
    }
    tailored = `${tailored.slice(0, replacement.start)}${safeReplacement}${tailored.slice(replacement.end)}`;
  }
  return tailored;
}

function terminateProcessTree(child) {
  if (process.platform !== "win32" && Number.isSafeInteger(child?.pid) && child.pid > 0) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* Process may already have exited. */ }
  }
  try { child?.kill("SIGKILL"); } catch { /* Process may already have exited. */ }
}

function closeProcessPipes(child) {
  for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
    try { stream?.destroy(); } catch { /* Redacted cleanup is best effort. */ }
  }
}

export async function runPdfLatexProcess({
  executable,
  arguments: args,
  cwd,
  shell = false,
  environment,
  timeoutMs,
  maxOutputBytes
}) {
  if (shell !== false) return { code: null, timedOut: false, overflow: false };
  return new Promise(resolveProcess => {
    let outputBytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    let child;
    let timer;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveProcess({ code, timedOut, overflow });
    };
    const abort = reason => {
      if (settled) return;
      timedOut = reason === "timeout";
      overflow = reason === "overflow";
      settled = true;
      clearTimeout(timer);
      closeProcessPipes(child);
      terminateProcessTree(child);
      resolveProcess({ code: null, timedOut, overflow });
    };
    try {
      child = spawn(executable, args, {
        cwd,
        detached: process.platform !== "win32",
        env: environment,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch {
      resolveProcess({ code: null, timedOut: false, overflow: false });
      return;
    }
    if (Number.isFinite(timeoutMs)) timer = setTimeout(() => abort("timeout"), timeoutMs);
    const consume = chunk => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes && !overflow) {
        abort("overflow");
      }
    };
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    child.once("error", () => {
      closeProcessPipes(child);
      terminateProcessTree(child);
      finish(null);
    });
    child.once("close", code => finish(code));
  });
}

export function createPdfLatexCompiler({
  executable = process.env.APPLICATION_PDFLATEX_PATH ?? DEFAULT_PDFLATEX_PATH,
  runProcess = runPdfLatexProcess
} = {}) {
  if (typeof executable !== "string" || !isAbsolute(executable) || executable.length > 4096
    || /[\u0000-\u001f\u007f]/.test(executable)) {
    throw new TypeError("Invalid pdfLaTeX executable.");
  }
  if (typeof runProcess !== "function") throw new TypeError("Invalid pdfLaTeX process runner.");
  return async function compilePdf({ sourcePath, outputPath } = {}) {
    if (typeof sourcePath !== "string" || typeof outputPath !== "string"
      || !isAbsolute(sourcePath) || !isAbsolute(outputPath)
      || extname(sourcePath).toLowerCase() !== ".tex"
      || extname(outputPath).toLowerCase() !== ".pdf"
      || dirname(sourcePath) !== dirname(outputPath)
      || basename(sourcePath, ".tex") !== basename(outputPath, ".pdf")) {
      throw new TypeError("Invalid pdfLaTeX compile paths.");
    }
    const outputDirectory = dirname(outputPath);
    const result = await runProcess({
      executable,
      arguments: [
        "-interaction=nonstopmode",
        "-halt-on-error",
        "-file-line-error",
        "-no-shell-escape",
        `-output-directory=${outputDirectory}`,
        basename(sourcePath)
      ],
      cwd: outputDirectory,
      environment: {
        HOME: process.env.HOME ?? "/",
        LANG: process.env.LANG ?? "C.UTF-8",
        PATH: `${dirname(executable)}:/usr/bin:/bin`,
        openin_any: "p",
        openout_any: "p"
      },
      shell: false,
      timeoutMs: PROCESS_TIMEOUT_MS,
      maxOutputBytes: MAX_PROCESS_OUTPUT_BYTES
    });
    if (!isPlainModelObject(result) || result.code !== 0 || result.timedOut === true || result.overflow === true) {
      throw new Error("pdfLaTeX compilation failed.");
    }
    try {
      await access(outputPath);
    } catch {
      throw new Error("pdfLaTeX output is unavailable.");
    }
  };
}

async function canonicalFileInRoot(path, root) {
  if (typeof root !== "string" || !isAbsolute(root)
    || typeof path !== "string" || !isAbsolute(path) || extname(path).toLowerCase() !== ".tex") {
    throw new TypeError("Resume source must be an absolute TeX file under the source root.");
  }
  let canonicalRoot;
  let canonicalPath;
  try {
    [canonicalRoot, canonicalPath] = await Promise.all([realpath(root), realpath(path)]);
  } catch {
    throw new TypeError("Resume source must be an absolute TeX file under the source root.");
  }
  if (!within(canonicalPath, canonicalRoot) || canonicalPath === canonicalRoot) {
    throw new TypeError("Resume source must remain under the source root.");
  }
  const metadata = await lstat(canonicalPath).catch(() => null);
  if (!metadata?.isFile()) throw new TypeError("Resume source must be a file under the source root.");
  return { canonicalRoot, canonicalPath };
}

async function createSnapshotDirectory(applicationsRoot, sourceRoot, renderedRoot, decision, clock) {
  if (typeof applicationsRoot !== "string" || !isAbsolute(applicationsRoot)) {
    throw new TypeError("Applications root must be absolute.");
  }
  if (typeof renderedRoot !== "string" || !isAbsolute(renderedRoot)) {
    throw new TypeError("Rendered resume root must be absolute.");
  }
  const lexicalApplications = resolve(applicationsRoot);
  const canonicalRendered = await realpath(renderedRoot).catch(() => resolve(renderedRoot));
  if (within(lexicalApplications, sourceRoot) || within(sourceRoot, lexicalApplications)
    || within(lexicalApplications, canonicalRendered) || within(canonicalRendered, lexicalApplications)) {
    throw new TypeError("Applications root must be separate from standing resume roots.");
  }
  let canonicalApplications;
  try {
    canonicalApplications = await realpath(applicationsRoot);
    const metadata = await lstat(canonicalApplications);
    if (!metadata.isDirectory()) throw new TypeError("Applications root must be a directory.");
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Configured applications root is unavailable.");
  }
  if (within(canonicalApplications, sourceRoot) || within(sourceRoot, canonicalApplications)
    || within(canonicalApplications, canonicalRendered) || within(canonicalRendered, canonicalApplications)) {
    throw new TypeError("Applications root must be separate from standing resume roots.");
  }
  const roleDirectory = join(
    canonicalApplications,
    `${snapshotDate(decision.job.snapshotDate, clock)}-${slug(decision.job.company)}-${slug(decision.job.title)}`
  );
  try {
    await mkdir(roleDirectory, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw new Error("Application snapshot directory could not be created.");
    const metadata = await lstat(roleDirectory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || await realpath(roleDirectory) !== roleDirectory) {
      throw new Error("Application snapshot directory is unsafe.");
    }
  }
  // Snapshots are immutable, but a run can be retried the same day (a page failure after the
  // resume was built, or a second attempt at the posting): later attempts get -2, -3, ... suffixes.
  const base = `${decision.candidate.track}-${slug(decision.variant)}-${decision.candidate.year}`;
  for (let attempt = 1; attempt <= 99; attempt += 1) {
    const snapshotDirectory = join(roleDirectory, attempt === 1 ? base : `${base}-${attempt}`);
    try {
      await mkdir(snapshotDirectory, { mode: 0o700 });
      return snapshotDirectory;
    } catch (error) {
      if (error?.code !== "EEXIST") throw new Error("Application snapshot directory could not be created.");
    }
  }
  throw new Error("Immutable application snapshot already exists.");
}

function normalizedDecision(value) {
  plain(value, "Resume selection binding failed.");
  plain(value.candidate, "Resume selection binding failed.");
  plain(value.job, "Resume selection binding failed.");
  const variant = variantIdentifier(value.variant);
  if (value.candidate.variant !== variant
    || !["edu", "personal"].includes(value.candidate.track)
    || ![2027, 2028].includes(value.candidate.year)
    || Object.hasOwn(value, "year")) {
    throw new TypeError("Resume selection binding failed.");
  }
  const validJobText = (text, maximum, allowEmpty = false) => typeof text === "string"
    && text.length <= maximum && !text.includes("\0") && (allowEmpty || text.trim().length > 0);
  if (!validJobText(value.job.company, 300)
    || !validJobText(value.job.title, 500)
    || !validJobText(value.job.description, 20000, true)
    || value.job.track !== value.candidate.track
    || (value.job.snapshotDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(value.job.snapshotDate))
    || (value.job.framing !== undefined && value.job.framing !== null
      && !validJobText(value.job.framing, 32))
    || Object.hasOwn(value.job, "year") || Object.hasOwn(value.job, "graduationYear")) {
    throw new TypeError("Resume selection binding failed.");
  }
  let email;
  let graduationMarker;
  try {
    email = boundedText(value.candidate.email, "selected resume email", 320);
    graduationMarker = boundedText(value.candidate.graduationMarker, "graduation marker", 200);
  } catch {
    throw new TypeError("Resume selection binding failed.");
  }
  if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z]{2,63}$/i.test(email)
    || email.startsWith(".") || email.includes("..") || email.slice(0, email.indexOf("@")).endsWith(".")) {
    throw new TypeError("Resume selection binding failed.");
  }
  if (!containsBoundedText(graduationMarker, String(value.candidate.year), ALPHANUMERIC)) {
    throw new TypeError("Resume selection binding failed.");
  }
  return { ...value, variant, candidate: { ...value.candidate, email, graduationMarker } };
}

async function validateSelectionBinding(rawDecision, rawEvidence, { sourceRoot, phase }) {
  const decision = normalizedDecision(rawDecision);
  const awaitingTailoring = phase === "awaiting_tailoring";
  const buildingSnapshot = phase === "build_snapshot";
  if (!awaitingTailoring && !buildingSnapshot) {
    throw new TypeError("Resume selection binding failed.");
  }
  const arraysAreEmpty = Array.isArray(decision.evidenceIds) && decision.evidenceIds.length === 0
    && Array.isArray(decision.replacements) && decision.replacements.length === 0;
  if (awaitingTailoring && (!["standing", "model"].includes(decision.route) || decision.tailor !== true
    || decision.tailoringState !== "required" || !arraysAreEmpty)) {
    throw new TypeError("Resume selection binding failed.");
  }
  if (buildingSnapshot) {
    const tailored = decision.tailor === true;
    const untailored = decision.tailor === false;
    if ((!tailored && !untailored)
      || (tailored && (!["standing", "model"].includes(decision.route) || decision.tailoringState !== "resolved"))
      || (untailored && (decision.tailoringState !== "not_required" || !arraysAreEmpty
        || !["standing", "model"].includes(decision.route)))) {
      throw new TypeError("Resume selection binding failed.");
    }
  }
  if (decision.job.track !== decision.candidate.track
    || selectGraduationYear(decision.job) !== decision.candidate.year
    || typeof decision.candidate.sourceSha256 !== "string"
    || !/^[a-f\d]{64}$/.test(decision.candidate.sourceSha256)) {
    throw new TypeError("Resume selection binding failed.");
  }
  // Evidence is optional under the grounded-rewrite contract; a bullet can be rewritten from its own facts.
  const allowedEvidenceIds = uniqueIdentifiers(decision.candidate.evidenceIds, "selected candidate evidence ids", 32, true);
  const { canonicalRoot, canonicalPath } = await canonicalFileInRoot(
    decision.candidate.sourcePath,
    sourceRoot
  );
  if (decision.candidate.sourcePath !== canonicalPath
    || basename(canonicalPath) !== `${decision.variant}.tex`) {
    throw new TypeError("Resume selection binding failed.");
  }
  const sourceBytes = await readFile(canonicalPath).catch(() => null);
  if (!Buffer.isBuffer(sourceBytes) || sourceBytes.length > MAX_SOURCE_BYTES
    || sha256(sourceBytes) !== decision.candidate.sourceSha256) {
    throw new TypeError("Resume selection binding failed.");
  }
  const sourceText = sourceBytes.toString("utf8");
  if (!provesSelectedResumeText(
    sourceText,
    decision.candidate.email,
    decision.candidate.year,
    decision.candidate.graduationMarker
  )) {
    throw new TypeError("Resume selection binding failed.");
  }
  const index = normalizeEvidenceIndex(rawEvidence ?? {
    sourceText,
    items: {},
    editableSpans: []
  });
  if (index.sourceText !== sourceText) throw new TypeError("Resume selection binding failed.");
  return {
    decision,
    index,
    allowedEvidenceIds,
    canonicalRoot,
    canonicalPath,
    sourceBytes,
    sourceText,
    sourceSha256: decision.candidate.sourceSha256
  };
}

async function removeCompilerArtifacts(sourcePath) {
  const base = join(dirname(sourcePath), basename(sourcePath, ".tex"));
  await Promise.all([".aux", ".log", ".out"].map(extension => rm(`${base}${extension}`, { force: true })));
}

export async function buildTailoredSnapshot(rawDecision, {
  sourceRoot = process.env.APPLICATION_RESUME_SOURCE_ROOT ?? DEFAULT_RESUME_SOURCE_ROOT,
  renderedRoot = process.env.APPLICATION_RESUME_RENDERED_ROOT ?? DEFAULT_RESUME_RENDERED_ROOT,
  applicationsRoot = process.env.APPLICATION_RESUME_APPLICATIONS_ROOT ?? DEFAULT_APPLICATIONS_ROOT,
  compiler = createPdfLatexCompiler(),
  inspectPdf = inspectPdfFile,
  clock = () => new Date()
} = {}) {
  if (typeof compiler !== "function" || typeof inspectPdf !== "function" || typeof clock !== "function") {
    throw new TypeError("Invalid snapshot dependencies.");
  }
  const binding = await validateSelectionBinding(rawDecision, rawDecision?.evidenceIndex, {
    sourceRoot,
    phase: "build_snapshot"
  });
  const {
    decision,
    index,
    allowedEvidenceIds,
    canonicalRoot,
    canonicalPath,
    sourceBytes,
    sourceText,
    sourceSha256: originalSourceHash
  } = binding;
  const validated = validateTailoring({
    variant: decision.variant,
    tailor: decision.tailor,
    evidenceIds: decision.evidenceIds,
    replacements: decision.replacements
  }, index, { allowedEvidenceIds });
  const tailoredSource = applyReplacements(sourceText, validated.replacements);
  const tailoredSourceBytes = Buffer.from(tailoredSource, "utf8");
  const tailoredSourceHash = sha256(tailoredSourceBytes);
  const snapshotDirectory = await createSnapshotDirectory(
    applicationsRoot,
    canonicalRoot,
    renderedRoot,
    decision,
    clock
  );
  const sourceName = `${decision.variant}.tex`;
  const snapshotSourcePath = join(snapshotDirectory, sourceName);
  const outputPath = join(snapshotDirectory, `${decision.variant}.pdf`);

  try {
    await writeFile(snapshotSourcePath, tailoredSourceBytes, { flag: "wx", mode: 0o400 });
    try {
      await compiler({ sourcePath: snapshotSourcePath, outputPath });
    } catch {
      throw new Error("Resume snapshot compilation failed.");
    }
    const snapshotSourceAfterCompile = await readFile(snapshotSourcePath).catch(() => null);
    if (!Buffer.isBuffer(snapshotSourceAfterCompile)
      || sha256(snapshotSourceAfterCompile) !== tailoredSourceHash
      || !snapshotSourceAfterCompile.equals(tailoredSourceBytes)) {
      throw new Error("Immutable snapshot source changed during compilation.");
    }
    await removeCompilerArtifacts(snapshotSourcePath);
    const [outputMetadata, snapshotSourceMetadata] = await Promise.all([
      lstat(outputPath),
      lstat(snapshotSourcePath)
    ]);
    if (!outputMetadata.isFile() || outputMetadata.isSymbolicLink()
      || !snapshotSourceMetadata.isFile() || snapshotSourceMetadata.isSymbolicLink()
      || (snapshotSourceMetadata.mode & 0o222) !== 0) {
      throw new Error("Compiled resume snapshot contains an unsafe file.");
    }
    const [inspected, outputBytes, sourceAfter] = await Promise.all([
      inspectPdf(outputPath),
      readFile(outputPath),
      readFile(canonicalPath)
    ]);
    const actualHash = sha256(outputBytes);
    if (outputBytes.length === 0) throw new Error("Compiled resume output size is invalid.");
    if (!isPlainModelObject(inspected) || resolve(inspected.path) !== outputPath
      || inspected.sha256 !== actualHash || !/^[a-f\d]{64}$/.test(actualHash)) {
      throw new Error("Compiled resume hash verification failed.");
    }
    if (inspected.pageCount !== 1) {
      throw Object.assign(new Error("Compiled resume must be exactly one page."), { code: "RESUME_PAGE_OVERFLOW" });
    }
    if (!provesSelectedResumeText(
      inspected.text,
      decision.candidate.email,
      decision.candidate.year,
      decision.candidate.graduationMarker
    )) {
      throw new Error("Compiled resume identity verification failed.");
    }
    if (validated.replacements.some(replacement => (
      !exactTailoredClaimOnce(inspected.text, replacement.replacement)
    ))) {
      throw new Error("Compiled resume tailored claim verification failed.");
    }
    if (sha256(sourceAfter) !== originalSourceHash || !sourceAfter.equals(sourceBytes)) {
      throw new Error("Standing resume source changed during snapshot creation.");
    }
    const resumeProfile = buildResumeProfile(index, inspected.text);
    await Promise.all([chmod(snapshotSourcePath, 0o400), chmod(outputPath, 0o400)]);
    return freezeModelValue({
      path: outputPath,
      label: basename(outputPath),
      sha256: actualHash,
      sizeBytes: outputBytes.length,
      pageCount: 1,
      graduationYear: decision.candidate.year,
      identity: {
        track: decision.candidate.track,
        emailSha256: sha256(decision.candidate.email)
      },
      source: {
        variant: decision.variant,
        path: canonicalPath,
        sha256: originalSourceHash
      },
      snapshot: {
        directory: snapshotDirectory,
        sourcePath: snapshotSourcePath,
        sourceSha256: tailoredSourceHash
      },
      tailoring: {
        applied: validated.tailor,
        evidenceIds: validated.evidenceIds
      },
      resumeProfile,
      // Typed values for form fields, read from the same tailored source as the PDF.
      structured: buildStructuredResumeProfile(tailoredSource)
    });
  } catch (error) {
    await rm(snapshotDirectory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export const tailoringProposalSchema = PROPOSAL_SCHEMA;
