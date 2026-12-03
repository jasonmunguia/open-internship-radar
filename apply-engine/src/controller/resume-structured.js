// Structured view of a resume .tex: the typed values an application form asks for,
// taken from the same source that produces the PDF so the two can never disagree.

const MAX_SOURCE_BYTES = 512 * 1024;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const SECTIONS = [
  [/^education$/u, "education"],
  [/^(?:professional |relevant |work )?experience$/u, "experience"],
  [/^leadership(?: (?:&|and) extracurriculars?)?$|^(?:activities|extracurriculars?|projects?)$/u, "leadership"],
  [/^skills(?: (?:&|and) interests)?$|^technical skills$/u, "skills"]
];

export function monthNumber(value) {
  const key = String(value ?? "").trim().slice(0, 3).toLowerCase();
  const index = MONTHS.indexOf(key);
  return index < 0 ? null : index + 1;
}

export function formatBullets(bullets) {
  return bullets.map(bullet => `• ${bullet}`).join("\n");
}

function latexArguments(line, command, expectedCount) {
  const match = line.match(new RegExp(`^\\\\${command}\\s*`, "u"));
  if (!match) return null;
  const found = [];
  let position = match[0].length;
  while (position < line.length) {
    while (/\s/u.test(line[position] ?? "")) position += 1;
    if (line[position] !== "{") break;
    const start = position + 1;
    let depth = 1;
    position += 1;
    while (position < line.length && depth > 0) {
      if (line[position] === "\\" && position + 1 < line.length) { position += 2; continue; }
      if (line[position] === "{") depth += 1;
      else if (line[position] === "}") depth -= 1;
      position += 1;
    }
    if (depth !== 0) return null;
    found.push(line.slice(start, position - 1));
  }
  return found.length === expectedCount && !line.slice(position).trim() ? found : null;
}

// Renders LaTeX markup to the plain text a reader sees on the PDF.
export function plainText(value) {
  // LaTeX comments never reach a form: the tailoring pipeline tags every \item with
  // "% ID: <bullet id>" (an unescaped %; "\%" is a literal percent sign and stays).
  let text = String(value ?? "").normalize("NFKC").replace(/(^|[^\\])%.*$/gmu, "$1");
  for (let pass = 0; pass < 6; pass += 1) {
    const before = text;
    text = text
      .replace(/\\href\{[^{}]*\}\{((?:[^{}]|\{[^{}]*\})*)\}/gu, "$1")
      .replace(/\\(?:underline|textbf|textit|emph|small|texttt)\{((?:[^{}]|\{[^{}]*\})*)\}/gu, "$1");
    if (text === before) break;
  }
  return text
    .replace(/\\textrightarrow\{\}|\\textrightarrow\b|\\to\b/gu, "→")
    .replace(/\\textasciitilde\{\}|\\textasciitilde\b|\\~\{\}/gu, "\u0002")
    .replace(/``/gu, "\u201c").replace(/''/gu, "\u201d").replace(/`/gu, "\u2018")
    .replace(/\\textbar\{\}|\\textbar\b/gu, "|")
    .replace(/\\textbackslash\{\}/gu, "\\")
    .replace(/\\'e/gu, "é").replace(/\\'a/gu, "á").replace(/\\'i/gu, "í").replace(/\\'o/gu, "ó").replace(/\\'u/gu, "ú")
    .replace(/\\\$/gu, "\u0001")
    .replace(/\\([&%_#])/gu, "$1")
    .replace(/\\(?:,|;|!| )/gu, " ")
    .replace(/\\[A-Za-z]+\{\}/gu, "")
    .replace(/[{}]/gu, "")
    .replace(/\$/gu, "")
    .replace(/\u0001/gu, "$")
    .replace(/~/gu, " ")
    .replace(/\u0002/gu, "~")
    .replace(/---?/gu, " - ")
    .replace(/\s+/gu, " ")
    .trim();
}

function sectionFor(line) {
  const found = latexArguments(line, "section", 1);
  if (!found) return null;
  const heading = plainText(found[0]).toLowerCase().replace(/\s+/g, " ");
  for (const [pattern, name] of SECTIONS) if (pattern.test(heading)) return name;
  return "other";
}

function dateRange(value) {
  const parts = plainText(value).split(/\s+-\s+/u).map(part => part.trim());
  if (parts.length !== 2) return null;
  const parse = part => {
    if (/^present$|^current$|^now$/iu.test(part)) return "present";
    const match = part.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/u);
    const month = match ? monthNumber(match[1]) : null;
    return match && month ? { month, year: Number(match[2]) } : null;
  };
  const start = parse(parts[0]);
  const end = parse(parts[1]);
  if (!start || start === "present" || !end) return null;
  // An end date still ahead of today (an expected graduation) counts as current.
  const now = new Date();
  const ahead = end !== "present" && (end.year > now.getUTCFullYear()
    || (end.year === now.getUTCFullYear() && end.month > now.getUTCMonth() + 1));
  return { start, end: end === "present" ? null : end, current: end === "present" || ahead };
}

function organizationName(value) {
  // "Globex ($8M raised) - Y Combinator Physical AI Startup" -> "Globex"
  return plainText(value).split(/\s+-\s+/u)[0].replace(/\s*\((?:[^()]*\braised|acquired)\)\s*$/iu, "").trim();
}

function degreeAndMajor(value) {
  const match = plainText(value).match(/^((?:Bachelor|Master|Doctor)(?:'s)?(?: of [\p{L}. ]+?)?|B\.?[AS]\.?|M\.?[AS]\.?|Ph\.?D\.?)\s+in\s+(.+)$/iu);
  return match ? { degree: match[1].trim(), major: match[2].trim() } : { degree: plainText(value), major: "" };
}

function gpaFrom(bullets) {
  for (const bullet of bullets) {
    const match = bullet.match(/\bGPA:?\s*(\d\.\d{1,2})/iu);
    if (match) return match[1];
  }
  return "";
}

// "Excel (VLOOKUP, pivot tables, VBA), SQL" -> ["Excel (VLOOKUP, pivot tables, VBA)", "SQL"]:
// commas inside parentheses belong to the item.
function splitSkills(line) {
  const items = [];
  let depth = 0, current = "";
  for (const character of line) {
    if (character === "(") depth += 1;
    if (character === ")") depth = Math.max(0, depth - 1);
    if (character === "," && depth === 0) { items.push(current); current = ""; continue; }
    current += character;
  }
  items.push(current);
  return items.map(item => item.trim()).filter(Boolean);
}

function links(source) {
  const urls = [...source.matchAll(/\\href\{(https?:\/\/[^}]+)\}/gu)].map(match => match[1]);
  const pick = pattern => urls.find(url => pattern.test(url)) ?? "";
  return {
    linkedin: pick(/linkedin\.com\/in\//u),
    github: pick(/^https?:\/\/(?:www\.)?github\.com\/[^/]+\/?$/u),
    portfolio: pick(/github\.io|\.(?:com|so|dev|me)\/?$/u) === pick(/linkedin|github\.com/u) ? "" : urls.find(url => !/linkedin\.com|github\.com\/|mailto:/u.test(url)) ?? ""
  };
}

export function buildStructuredResumeProfile(source) {
  if (typeof source !== "string" || Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    throw new TypeError("Invalid resume source.");
  }
  const education = [];
  const experience = [];
  const skills = [];
  let section = null;
  let pendingOrganization = null;
  let row = null;
  let inBullets = false;
  let bulletBuffer = "";

  const flushBullet = () => {
    const text = plainText(bulletBuffer);
    if (text && row) row.bullets.push(text);
    bulletBuffer = "";
  };
  const finishRow = () => {
    if (row && row.kind === "education") row.gpa = gpaFrom(row.bullets);
    row = null;
  };

  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const next = sectionFor(line);
    if (next !== null) { flushBullet(); finishRow(); section = next; pendingOrganization = null; continue; }
    if (!section || section === "other") continue;
    if (/^\\begin\{bullets\}/u.test(line)) { inBullets = true; bulletBuffer = ""; continue; }
    if (/^\\end\{bullets\}/u.test(line)) { flushBullet(); inBullets = false; continue; }
    if (inBullets) {
      if (/^\\item\b/u.test(line)) { flushBullet(); bulletBuffer = line.replace(/^\\item\s*/u, ""); }
      else if (line) bulletBuffer += ` ${line}`;
      if (section === "skills" && !row) {
        const text = plainText(bulletBuffer);
        const match = text.match(/^Skills:\s*(.+)$/iu);
        if (match) { skills.splice(0, skills.length, ...splitSkills(match[1])); }
      }
      continue;
    }
    const organization = latexArguments(line, "orgline", 2);
    if (organization) { finishRow(); pendingOrganization = organization; continue; }
    const role = latexArguments(line, "roleline", 2);
    if (!role || !pendingOrganization) continue;
    const dates = dateRange(role[1]);
    if (!dates) { pendingOrganization = null; continue; }
    const base = {
      location: plainText(pendingOrganization[1]),
      start: dates.start,
      end: dates.end,
      current: dates.current,
      bullets: []
    };
    if (section === "education") {
      row = { kind: "education", institution: plainText(pendingOrganization[0]), ...degreeAndMajor(role[0]), gpa: "", ...base };
      education.push(row);
    } else {
      row = {
        kind: "experience",
        section,
        organization: organizationName(pendingOrganization[0]),
        organizationLine: plainText(pendingOrganization[0]),
        title: plainText(role[0]),
        ...base
      };
      experience.push(row);
    }
    pendingOrganization = null;
  }
  flushBullet();
  finishRow();
  const strip = ({ kind, ...rest }) => rest;
  return Object.freeze({
    education: Object.freeze(education.map(strip)),
    experience: Object.freeze(experience.map(strip)),
    skills: Object.freeze(skills),
    links: Object.freeze(links(source))
  });
}
