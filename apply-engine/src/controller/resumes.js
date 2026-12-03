import { homedir } from "node:os";
import { join } from "node:path";

const RENDERED_RESUME_ROOT = join(homedir(), "Desktop", "Resumes", "variants", "rendered");

const ROLE_PATTERNS = Object.freeze({
  ba: Object.freeze([
    /\bbusiness analyst\b/i,
    /\bbusiness analytics\b/i,
    /\bbusiness analysis\b/i
  ]),
  gtm: Object.freeze([
    /\bgo[\s-]+to[\s-]+market\b/i,
    /\bgtm\b/i,
    /\bbusiness development\b/i,
    /\bgrowth marketing\b/i,
    /\bproduct marketing\b/i
  ]),
  pm: Object.freeze([
    /\bproduct managers?\b/i,
    /\bproduct management\b/i,
    /\bproduct operations\b/i,
    /\bproduct strategy\b/i
  ])
});

const RESUME_FILENAMES = Object.freeze({
  "ba:corporate:edu:2028": "BA.pdf",
  "ba:corporate:edu:2027": "BA_27.pdf",
  "ba:corporate:personal:2028": "BA_p.pdf",
  "ba:corporate:personal:2027": "BA_p27.pdf",
  "gtm:corporate:edu:2028": "GTM.pdf",
  "gtm:corporate:edu:2027": "GTM_27.pdf",
  "gtm:corporate:personal:2028": "GTM_p.pdf",
  "gtm:corporate:personal:2027": "GTM_p27.pdf",
  "pm:corporate:edu:2028": "PM.pdf",
  "pm:corporate:edu:2027": "PM_27.pdf",
  "pm:corporate:personal:2028": "PM_p.pdf",
  "pm:corporate:personal:2027": "PM_p27.pdf",
  "pm:startup:edu:2028": "PM_s.pdf",
  "pm:startup:edu:2027": "PM_s27.pdf",
  "pm:startup:personal:2028": "PM_ps.pdf",
  "pm:startup:personal:2027": "PM_ps27.pdf"
});

function jobText(job) {
  if (job === null || typeof job !== "object" || Array.isArray(job)) return "";
  return [job.title, job.description]
    .filter(value => typeof value === "string")
    .join("\n");
}

function matchingReasons(text, patterns) {
  const reasons = [];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && !reasons.includes(match[0].toLowerCase())) {
      reasons.push(match[0].toLowerCase());
    }
  }
  return reasons;
}

export function classifyRole(job) {
  const title = typeof job?.title === "string" ? job.title : "";
  const description = typeof job?.description === "string" ? job.description : "";
  const evidence = {};

  for (const [role, patterns] of Object.entries(ROLE_PATTERNS)) {
    const titleReasons = matchingReasons(title, patterns);
    const descriptionReasons = matchingReasons(description, patterns);
    if (titleReasons.length > 0 || descriptionReasons.length > 0) {
      evidence[role] = {
        title: titleReasons,
        description: descriptionReasons
      };
    }
  }

  const titleCandidates = Object.keys(evidence)
    .filter(role => evidence[role].title.length > 0)
    .sort();
  const descriptionCandidates = Object.keys(evidence)
    .filter(role => evidence[role].description.length > 0)
    .sort();
  const candidates = titleCandidates.length > 0 ? titleCandidates : descriptionCandidates;
  const reasons = candidates.flatMap(role => [
    ...evidence[role].title.map(match => `${role}: title contains "${match}"`),
    ...(titleCandidates.length === 0
      ? evidence[role].description.map(match => `${role}: description contains "${match}"`)
      : [])
  ]);

  if (titleCandidates.length !== 1) {
    return Object.freeze({
      status: "tailoring_required",
      role: null,
      confidence: titleCandidates.length > 1
        ? "ambiguous"
        : candidates.length > 0 ? "insufficient" : "none",
      candidates: Object.freeze(candidates),
      reasons: Object.freeze(reasons.length > 0 ? reasons : ["No decisive standing-role phrase found."])
    });
  }

  const role = candidates[0];
  return Object.freeze({
    status: "selected",
    role,
    confidence: evidence[role].title.length > 0 ? "high" : "medium",
    candidates: Object.freeze(candidates),
    reasons: Object.freeze(reasons)
  });
}

export function selectGraduationYear(job) {
  const text = jobText(job);
  if (/\ball\s+(?:current\s+)?undergraduates?(?:\s+students?)?\s+(?:are\s+)?eligible\b/i.test(text)) {
    return 2028;
  }

  const graduationClauses = text
    .split(/[\n.!?;]+/)
    .filter(segment => /\b(?:graduat(?:e|es|ed|ing|ion)|class\s+of|degree\s+completion)\b/i.test(segment));

  let has2027UpperBound = false;
  for (const segment of graduationClauses) {
    // Remove only negated class constraints, preserving other requirements in the clause.
    const clause = segment.replace(
      /\bclass\s+of\s+2027\s+(?:(?:is|are)\s+)?not\s+(?:required|necessary|mandatory)\b|\b(?:must|shall)\s+not\s+(?:be\s+)?(?:in\s+)?(?:the\s+)?class\s+of\s+2027\b/gi,
      ""
    );
    if (/\bgraduat\w*\b.{0,30}\b(?:not\s+required|not\s+necessary)\b|\b(?:not\s+required|not\s+necessary|do\s+not|does\s+not|don't|doesn't)\b.{0,30}\bgraduat\w*\b|\bno\s+graduation\s+requirement\b/i.test(clause)) {
      continue;
    }
    const excludedYears = new Set([...clause.matchAll(
      /(?:\b(20\d{2})\b.{0,40}\b(?:ineligible|excluded|not\s+eligible)\b|\b(?:ineligible|exclude(?:s|d)?|not\s+eligible)\b.{0,40}\b(20\d{2})\b)/gi
    )].map(match => Number(match[1] ?? match[2])));
    const years = [...clause.matchAll(/\b20\d{2}\b/g)]
      .map(match => Number(match[0]))
      .filter(year => !excludedYears.has(year));

    if (/\bpreferred\b/i.test(clause)) continue;

    const range = clause.match(/\b(?:between|from)\b.{0,50}\b(20\d{2})\b\s*(?:and|to|through|-)\s*.{0,30}\b(20\d{2})\b/i);
    if (range) {
      if (Number(range[2]) >= 2028) return 2028;
      if (Number(range[2]) <= 2027) has2027UpperBound = true;
      continue;
    }

    const upperBound = clause.match(/\b(?:by|before|no\s+later\s+than)\b.{0,30}\b(20\d{2})\b/i);
    if (upperBound) {
      if (Number(upperBound[1]) >= 2028) return 2028;
      if (Number(upperBound[1]) <= 2027) has2027UpperBound = true;
      continue;
    }

    if (/\b(?:or\s+later|or\s+after|after|no\s+earlier\s+than|at\s+(?:the\s+)?earliest|at\s+least)\b/i.test(clause)) {
      return 2028;
    }
    if (years.some(year => year >= 2028)) {
      return 2028;
    }

    const exactRequirement = /\b(?:must|required\s+to|need(?:s)?\s+to|shall)\s+graduat(?:e|ing)\b.{0,30}\b2027\b/i.test(clause)
      || /\b(?:applicants?|candidates?|students?)\b.{0,30}\bgraduating\b.{0,20}\b2027\b/i.test(clause)
      || /\b(?:need|needs|require|requires|required|must\s+have)\b.{0,25}\bgraduation\s+date\b.{0,25}\b2027\b/i.test(clause)
      || /\bgraduation\s+date\s+(?:is|of)\b.{0,20}\b2027\b/i.test(clause)
      || /\bmust\b.{0,25}\bclass\s+of\s+2027\b|\bclass\s+of\s+2027\b.{0,20}\b(?:only|required|mandatory)\b/i.test(clause)
      || /\bgraduation(?:\s+date)?\s+(?:in\s+)?(?:[A-Za-z]+\s+)?2027\b.{0,20}\b(?:required|mandatory)\b/i.test(clause)
      || /\b(?:required|mandatory)\b.{0,20}\bgraduation(?:\s+date)?\b.{0,20}\b(?:[A-Za-z]+\s+)?2027\b/i.test(clause)
      || /\b2027\s+graduation\b.{0,20}\b(?:required|mandatory)\b/i.test(clause);
    if (exactRequirement) {
      has2027UpperBound = true;
    }
  }
  return has2027UpperBound ? 2027 : 2028;
}

export function selectStandingResume({ role, track, year, framing = "corporate" } = {}) {
  const key = `${role}:${framing}:${track}:${year}`;
  const filename = RESUME_FILENAMES[key];
  if (!filename) {
    throw new TypeError(`No standing resume exists for ${key}.`);
  }
  return join(RENDERED_RESUME_ROOT, filename);
}
