import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { APPLICANT } from "./applicant.js";

export const DEFAULT_EXPERIENCE_INVENTORY = join(homedir(), ".agents", "skills", "resume-system", "context", "master_experience.json");

const MAX_INVENTORY_BYTES = 256 * 1024;
const MAX_SOURCE_BYTES = 256 * 1024;
const EDITABLE_SECTIONS = new Set([
  "professional experience",
  "relevant experience",
  "work experience",
  "leadership",
  "leadership and extracurriculars",
  "leadership experience",
  "projects",
  "projects and leadership"
]);
// Resume org-line text -> inventory employer key, from config/applicant.json.
const ORGANIZATION_ALIASES = new Map(APPLICANT.organizationAliases);

function plain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function normalizeHeading(value) {
  return value.normalize("NFKC").replace(/\\&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
}

function canonicalOrganization(value) {
  const normalized = value.normalize("NFKC")
    .replace(/\\([&%_$#{}])/gu, "$1")
    // Resume org lines carry descriptors ("Globex (\$8M raised) -- YC startup"); the name is what matches the inventory.
    .split(/\s(?:--+|[–—])\s/u)[0]
    .replace(/\([^()]*\)/gu, " ")
    .replace(/--+|[‐‑‒–—―−]/gu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
  if (!normalized || normalized.length > 300) throw new TypeError("Invalid experience organization.");
  // "hooli robotics" and the inventory's "hooli" are the same employer: fall back to the first word
  // when it is itself a known organization, so descriptor edits on the resume never orphan evidence.
  return ORGANIZATION_ALIASES.get(normalized) ?? ORGANIZATION_ALIASES.get(normalized.split(" ")[0]) ?? normalized;
}

function firstLatexArgument(line, command) {
  const match = line.trim().match(new RegExp(`^\\\\${command}\\s*\\{`, "u"));
  if (!match) return null;
  const opening = match[0].lastIndexOf("{");
  let depth = 0;
  for (let position = opening; position < line.trim().length; position += 1) {
    const character = line.trim()[position];
    if (character === "\\") { position += 1; continue; }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return line.trim().slice(opening + 1, position);
      if (depth < 0) return null;
    }
  }
  return null;
}

function boundedText(value, label, maximum = 10000) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum || value.includes("\0")) {
    throw new TypeError(`Invalid ${label}.`);
  }
  return value.trim().replace(/\s+/g, " ");
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function parseInventory(raw) {
  if (!Buffer.isBuffer(raw)) raw = Buffer.from(raw);
  if (!raw.length || raw.length > MAX_INVENTORY_BYTES) throw new TypeError("Invalid experience inventory.");
  let parsed;
  try { parsed = JSON.parse(raw.toString("utf8")); }
  catch { throw new TypeError("Invalid experience inventory."); }
  if (!plain(parsed) || !Array.isArray(parsed.bullets) || parsed.bullets.length > 256
      || Object.keys(parsed).some(key => !["_comment", "bullets"].includes(key))) {
    throw new TypeError("Invalid experience inventory.");
  }
  const items = {};
  for (const bullet of parsed.bullets) {
    if (!plain(bullet) || Object.keys(bullet).some(key => !["org", "text", "state"].includes(key))) {
      throw new TypeError("Invalid experience inventory.");
    }
    const state = boundedText(bullet.state, "experience state", 32);
    const org = boundedText(bullet.org, "experience organization", 300);
    const statement = boundedText(bullet.text, "experience statement");
    if (!["complete", "incomplete", "scratchpad"].includes(state)) throw new TypeError("Invalid experience inventory.");
    if (state !== "complete") continue;
    const id = `experience.${sha256(`${org}\n${statement}`).slice(0, 24)}`;
    if (Object.hasOwn(items, id)) throw new TypeError("Duplicate experience evidence.");
    items[id] = Object.freeze({
      verified: true,
      statement,
      organization: canonicalOrganization(org)
    });
  }
  if (!Object.keys(items).length || Object.keys(items).length > 32) throw new TypeError("No verified experience evidence is available.");
  return Object.freeze(items);
}

export function editableExperienceSpans(sourceText) {
  if (typeof sourceText !== "string" || !sourceText || Buffer.byteLength(sourceText) > MAX_SOURCE_BYTES) {
    throw new TypeError("Invalid resume source text.");
  }
  const spans = [];
  let section = "";
  let organization = null;
  let offset = 0;
  for (const physicalLine of sourceText.split("\n")) {
    const line = physicalLine.endsWith("\r") ? physicalLine.slice(0, -1) : physicalLine;
    const sectionMatch = line.trim().match(/^\\section\s*\{([^{}]{1,120})\}\s*$/u);
    if (sectionMatch) {
      section = normalizeHeading(sectionMatch[1]);
      organization = null;
    }
    if (EDITABLE_SECTIONS.has(section)) {
      const rawOrganization = firstLatexArgument(line, "orgline");
      if (rawOrganization) organization = canonicalOrganization(rawOrganization);
      const item = line.match(/^\s*\\item\s+(.+?)\s*$/u);
      if (item && organization) {
        const expected = item[1];
        const start = offset + line.indexOf(expected);
        spans.push(Object.freeze({
          start,
          end: start + expected.length,
          expected,
          containerStart: offset,
          containerEnd: offset + line.length,
          containerExpected: line,
          parser: "latex_item",
          organization
        }));
      }
    }
    offset += physicalLine.length + 1;
  }
  if (!spans.length || spans.length > 24) throw new TypeError("No bounded editable resume claims are available.");
  return Object.freeze(spans);
}

export async function loadResumeEvidence(candidate, {
  inventoryPath = process.env.APPLICATION_EXPERIENCE_INVENTORY ?? DEFAULT_EXPERIENCE_INVENTORY,
  read = readFile
} = {}) {
  if (!plain(candidate) || typeof candidate.sourcePath !== "string" || !isAbsolute(candidate.sourcePath)
      || !/^[a-f\d]{64}$/.test(candidate.sourceSha256 ?? "") || typeof read !== "function"
      || typeof inventoryPath !== "string" || !isAbsolute(inventoryPath)) {
    throw new TypeError("Invalid resume evidence request.");
  }
  const [sourceRaw, inventoryRaw] = await Promise.all([read(candidate.sourcePath), read(inventoryPath)]);
  const sourceBytes = Buffer.isBuffer(sourceRaw) ? sourceRaw : Buffer.from(sourceRaw);
  if (!sourceBytes.length || sourceBytes.length > MAX_SOURCE_BYTES || sha256(sourceBytes) !== candidate.sourceSha256) {
    throw new TypeError("Resume source evidence changed.");
  }
  const sourceText = sourceBytes.toString("utf8");
  const items = parseInventory(inventoryRaw);
  const evidenceIds = Object.freeze(Object.keys(items).sort());
  return Object.freeze({
    evidenceIds,
    index: Object.freeze({
      sourceText,
      items,
      editableSpans: editableExperienceSpans(sourceText)
    })
  });
}
