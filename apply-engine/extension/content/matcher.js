(function installMatcher(api) {
"use strict";
const { describeControl, normalizeQuestion, SEMANTIC_FIELDS } = api;
if (typeof describeControl !== "function" || typeof normalizeQuestion !== "function" || !Array.isArray(SEMANTIC_FIELDS)) throw new Error("CONTENT_DEPENDENCY_MISSING");

const MINIMUM_SCORE = 90;
const MINIMUM_MARGIN = 20;
const PRIMARY_SOURCES = Object.freeze(["label", "ariaLabel"]);
const ALL_SOURCES = Object.freeze([
  ["label", 45],
  ["ariaLabel", 42],
  ["placeholder", 24],
  ["name", 18],
  ["id", 15]
]);
const CHOICE_TYPES = new Set(["radio", "checkbox", "select-one", "select-multiple"]);
const CHOICE_ROLES = new Set(["combobox", "listbox", "radiogroup"]);
const OTHER_PERSON = /\b(?:emergency contact|references?|referrers?|recruiters?|(?:hiring )?managers?|supervisors?|dependents?|spouses?|partners?|parents?|guardians?|relatives?|family members?|contact persons?|coworkers?|colleagues?|person referring|employee referral)\b/;

function ownPath(object, path) {
  let value = object;
  for (const part of path) {
    if (value === null || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) {
      return undefined;
    }
    value = value[part];
  }
  return value;
}

function hasAnswer(answers, field) {
  const value = ownPath(answers, field.answerPath);
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "object") {
    if (Object.prototype.hasOwnProperty.call(value, "value")) return value.value !== undefined && value.value !== null && String(value.value).trim() !== "";
    if (Object.prototype.hasOwnProperty.call(value, "options")) return Array.isArray(value.options) && value.options.length > 0;
    return Object.keys(value).length > 0;
  }
  return true;
}

function languageFields(answers) {
  const fluency = ownPath(answers, ["languages", "fluency"]);
  if (!Array.isArray(fluency) || !fluency.length || fluency.length > 32) return [];
  const seen = new Set();
  const fields = [];
  for (let index = 0; index < fluency.length; index += 1) {
    const entry = fluency[index];
    const language = normalizeQuestion(entry?.language);
    if (!language || language.length > 120 || seen.has(language)
      || !Object.prototype.hasOwnProperty.call(entry ?? {}, "value")) return [];
    seen.add(language);
    fields.push(observedLanguageField(index, language));
  }
  return fields;
}

function observedLanguageField(index, language) {
  const exact = [
    `are you fluent in ${language}`,
    `${language} fluency`,
    `fluent in ${language}`
  ];
  const alternatives = exact.map(label => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const key = `languages.fluency.${index}`;
  return Object.freeze({
    key,
    answerPath: Object.freeze(key.split(".")),
    exact: Object.freeze(exact),
    patterns: Object.freeze([new RegExp(`^(?:${alternatives.join("|")})(?: yes| no)?$`)]),
    guards: Object.freeze([]),
    requires: Object.freeze([]),
    autocomplete: Object.freeze([]),
    strictPrimary: true,
    choiceOnly: true,
    entryOnly: false,
    fileOnly: false
  });
}

function isChoice(descriptor) {
  return CHOICE_TYPES.has(descriptor.type) || CHOICE_ROLES.has(descriptor.role);
}

function conflictsWithSelectedTrack(field, descriptor, answers) {
  if (field.key !== "identity.email") return false;
  const track = ownPath(answers, ["identity", "track"]);
  const question = [descriptor.question, descriptor.name, descriptor.id].filter(Boolean).join(" ");
  if (!new Set(["edu", "personal"]).has(track)) return true;
  const hasEmail = /\bemail\b/.test(question);
  const personal = hasEmail && /\b(?:personal|private|home)\b/.test(question);
  const education = hasEmail && /\b(?:school|university|college|academic|student|edu|education)\b/.test(question);
  return (personal && track !== "personal") || (education && track !== "edu") || (personal && education);
}

function scoreField(field, descriptor, answers) {
  if (field.fileOnly && descriptor.type !== "file") return null;
  if (!field.fileOnly && descriptor.type === "file") return null;
  if (field.choiceOnly && !isChoice(descriptor)) return null;
  if (field.entryOnly && isChoice(descriptor)) return null;

  const combined = [descriptor.question, descriptor.name, descriptor.id].filter(Boolean).join(" ");
  if (/^(?:identity|address|phone|profiles|education|disclosures|workEligibility|internshipAvailability|languages)\./.test(field.key)
    && OTHER_PERSON.test(combined)) return null;
  if (/^(?:address|phone|profiles)\./.test(field.key)
    && /\b(?:employer|company|office|workplace|institution|school|university)\b/.test(combined)) return null;
  if (field.guards.some(guard => guard.test(combined))) return null;
  if (field.requires.some(required => !required.test(combined))) return null;
  if (conflictsWithSelectedTrack(field, descriptor, answers)) return null;

  let score = 0;
  let primaryEvidence = false;
  for (const [name, bonus] of (field.strictPrimary ? ALL_SOURCES.filter(([source]) => PRIMARY_SOURCES.includes(source)) : ALL_SOURCES)) {
    const source = descriptor[name] ?? "";
    if (!source) continue;
    const exact = field.exact.includes(source);
    const patterned = field.patterns.some(pattern => pattern.test(source));
    if (exact) score = Math.max(score, 100 + bonus);
    if (patterned) score = Math.max(score, 75 + bonus);
    if ((exact || patterned) && PRIMARY_SOURCES.includes(name)) primaryEvidence = true;
  }
  if (!field.strictPrimary && field.autocomplete.includes(descriptor.autocomplete)) {
    score = Math.max(score, 140);
  }
  return score >= MINIMUM_SCORE ? { score, primaryEvidence } : null;
}

function matchSemanticField(descriptorLike, answers) {
  if (!answers || typeof answers !== "object") return null;
  const descriptor = descriptorLike?.question !== undefined && descriptorLike?.label !== undefined
    ? descriptorLike
    : describeControl(descriptorLike);

  // Scope guards from one primary label must not hide a contradictory meaning in
  // the other (for example a relatives question paired with applicant fluency).
  const fields = [...SEMANTIC_FIELDS, ...languageFields(answers)];
  const primaryKeys = new Set();
  for (const source of PRIMARY_SOURCES) {
    if (!descriptor[source]) continue;
    const isolated = { ...descriptor, question: descriptor[source], label: "", ariaLabel: "", placeholder: "", name: "", id: "", autocomplete: "", [source]: descriptor[source] };
    for (const field of fields) {
      if (scoreField(field, isolated, answers)?.primaryEvidence) primaryKeys.add(field.key);
    }
  }
  if (primaryKeys.size > 1) return null;

  const candidates = fields
    .map(field => ({ field, match: scoreField(field, descriptor, answers) }))
    .filter(candidate => candidate.match !== null)
    .map(({ field, match }) => ({ field, key: field.key, ...match }))
    .sort((left, right) => right.score - left.score || left.key.localeCompare(right.key));

  if (!candidates.length || candidates[0].score < MINIMUM_SCORE) return null;
  if (candidates.slice(1).some(candidate => candidates[0].primaryEvidence && candidate.primaryEvidence)) return null;
  if (candidates[1] && candidates[0].score - candidates[1].score < MINIMUM_MARGIN) return null;
  if (!hasAnswer(answers, candidates[0].field)) return null;
  return candidates[0].key;
}

const RECORDED_CHOICE_ROLES = new Set(["combobox", "listbox", "radiogroup", "spinbutton"]);

function recordedControlFits(entry, descriptor) {
  if (descriptor.type === "file") return false;
  const choice = CHOICE_TYPES.has(descriptor.type) || RECORDED_CHOICE_ROLES.has(descriptor.role);
  if (entry.kind === "check") return descriptor.type === "checkbox" || descriptor.role === "checkbox";
  if (entry.control === "choice") return choice || entry.kind === "options";
  if (entry.control === "entry") return !choice;
  return true;
}

function hostMatches(entry, host) {
  if (entry.scope !== "employer") return true;
  const employer = typeof entry.employer === "string" ? entry.employer.toLowerCase() : "";
  return Boolean(employer) && typeof host === "string" && host.toLowerCase().includes(employer);
}

function compiledPattern(source) {
  try { return new RegExp(source, "u"); } catch { return null; }
}

// Second tier: the applicant's recorded questions. Exact normalized text beats a pattern; an
// employer-scoped entry beats a global one for the same question; ties stay unresolved.
function matchRecordedAnswer(descriptorLike, answers, host = globalThis.location?.hostname) {
  const recorded = answers?.recorded;
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return null;
  const descriptor = descriptorLike?.question !== undefined && descriptorLike?.label !== undefined
    ? descriptorLike
    : describeControl(descriptorLike);
  const sources = [descriptor.label, descriptor.ariaLabel, descriptor.question].filter(Boolean);
  if (!sources.length) return null;
  const combined = sources.join(" ");
  const candidates = [];
  for (const [id, entry] of Object.entries(recorded)) {
    if (!entry || typeof entry !== "object" || !recordedControlFits(entry, descriptor) || !hostMatches(entry, host)) continue;
    const guards = (entry.guards ?? []).map(compiledPattern).filter(Boolean);
    if (guards.some(guard => guard.test(combined))) continue;
    let score = 0;
    if ((entry.exact ?? []).some(text => sources.includes(normalizeQuestion(text)))) score = 200;
    else {
      // Among pattern matches the more specific one wins: "anticipated master s degree graduation
      // date" over a bare "graduation date", "undergraduate gpa ... 4 0 scale" over "gpa". A tie
      // used to leave the question to the model, which wrote a master's date (Rocket Lab).
      let longest = 0;
      for (const pattern of (entry.patterns ?? []).map(compiledPattern).filter(Boolean)) {
        for (const source of sources) {
          const found = source.match(pattern);
          if (found) longest = Math.max(longest, found[0].length);
        }
      }
      if (longest) score = 150 + Math.min(longest, 49) / 50;
    }
    if (!score) continue;
    if (entry.scope === "employer") score += 25;
    candidates.push({ id, score });
  }
  candidates.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
  if (!candidates.length) return null;
  if (candidates.length > 1 && candidates[0].score === candidates[1].score) return null;
  return `recorded.${candidates[0].id}`;
}

function matchOption(options, preferred) {
  if (!Array.isArray(options) || !Array.isArray(preferred) || !options.length || !preferred.length) return null;
  if (options.some(option => typeof option !== "string" || !option.trim()) || preferred.some(option => typeof option !== "string" || !option.trim())) return null;

  const normalizedOptions = options.map(option => ({ option, normalized: normalizeQuestion(option) }));
  for (const wanted of preferred) {
    const exact = options.filter(option => option === wanted);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;

    const normalizedWanted = normalizeQuestion(wanted);
    if (!normalizedWanted) return null;
    const matches = normalizedOptions.filter(({ normalized }) => normalized === normalizedWanted);
    if (matches.length === 1) return matches[0].option;
    if (matches.length > 1) return null;
  }
  return null;
}

Object.assign(api, { matchOption, matchRecordedAnswer, matchSemanticField });
})(globalThis.InternshipApply ??= {});
