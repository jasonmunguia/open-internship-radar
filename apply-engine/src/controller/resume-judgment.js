import { classifyRole, selectGraduationYear } from "./resumes.js";
import { freezeModelValue, isPlainModelObject } from "./model-client.js";

const DECISION_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: Object.freeze(["variant", "tailor", "evidenceIds", "replacements"]),
  properties: Object.freeze({
    variant: Object.freeze({ type: "string", minLength: 1, maxLength: 64 }),
    tailor: Object.freeze({ type: "boolean" }),
    evidenceIds: Object.freeze({
      type: "array",
      maxItems: 0,
      uniqueItems: true,
      items: Object.freeze({ type: "string", minLength: 1, maxLength: 128 })
    }),
    replacements: Object.freeze({
      type: "array",
      maxItems: 0,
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
            minItems: 1,
            maxItems: 8,
            uniqueItems: true,
            items: Object.freeze({ type: "string", minLength: 1, maxLength: 128 })
          })
        })
      })
    })
  })
});

function failure() {
  throw new TypeError("Invalid model resume decision.");
}

function exactKeys(value, allowed) {
  if (!isPlainModelObject(value)) failure();
  const keys = Object.keys(value);
  if (keys.length !== allowed.length || keys.some(key => !allowed.includes(key))) failure();
}

function identifier(value, maximum = 128) {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || !/^[A-Za-z0-9_.:-]+$/.test(value)) {
    failure();
  }
  return value;
}

function variantIdentifier(value) {
  const result = identifier(value, 64);
  if (!/^[A-Za-z0-9_.-]+$/.test(result)) failure();
  return result;
}

function identifierList(value, maximum = 32, allowEmpty = true) {
  if (!Array.isArray(value) || value.length > maximum || (!allowEmpty && value.length === 0)) failure();
  const result = value.map(item => identifier(item));
  if (new Set(result).size !== result.length) failure();
  return result;
}

function boundedString(value, maximum = 10000) {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || value.includes("\0")) failure();
  return value;
}

function normalizeReplacement(value) {
  exactKeys(value, ["start", "end", "expected", "replacement", "evidenceIds"]);
  if (!Number.isSafeInteger(value.start) || value.start < 0
    || !Number.isSafeInteger(value.end) || value.end <= value.start) failure();
  return {
    start: value.start,
    end: value.end,
    expected: boundedString(value.expected),
    replacement: boundedString(value.replacement),
    evidenceIds: identifierList(value.evidenceIds, 8, false)
  };
}

function validateModelDecision(value, candidates) {
  exactKeys(value, ["variant", "tailor", "evidenceIds", "replacements"]);
  const variant = variantIdentifier(value.variant);
  if (typeof value.tailor !== "boolean") failure();
  const evidenceIds = identifierList(value.evidenceIds);
  if (!Array.isArray(value.replacements) || value.replacements.length > 24) failure();
  const replacements = value.replacements.map(normalizeReplacement);
  const candidate = candidates.find(item => item.variant === variant);
  if (!candidate) failure();
  // Selection sees metadata only. Exact claims and source spans are resolved in
  // the separate tailoring call after one variant has been selected.
  if (evidenceIds.length > 0 || replacements.length > 0) failure();
  return { variant, tailor: value.tailor, evidenceIds, replacements, candidate };
}

function text(value, maximum, fallback = "") {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || value.length > maximum || value.includes("\0")) {
    throw new TypeError("Invalid resume judgment input.");
  }
  return value;
}

function normalizeCandidate(value) {
  if (!isPlainModelObject(value)) throw new TypeError("Invalid resume candidate.");
  const variant = text(value.variant, 64);
  if (!variant || !/^[A-Za-z0-9_.-]+$/.test(variant)) throw new TypeError("Invalid resume candidate.");
  const role = text(value.role, 32);
  const track = text(value.track, 16);
  const framing = text(value.framing, 32, "corporate") || "corporate";
  if (!role || !["edu", "personal"].includes(track)
    || !Number.isSafeInteger(value.year) || value.year < 2000 || value.year > 2100) {
    throw new TypeError("Invalid resume candidate.");
  }
  const evidenceIds = value.evidenceIds === undefined
    ? []
    : identifierList(value.evidenceIds);
  const candidate = {
    ...value,
    variant,
    role,
    track,
    year: value.year,
    framing,
    summary: text(value.summary, 1000),
    evidenceIds
  };
  return freezeModelValue(candidate);
}

function normalizeJob(job) {
  if (!isPlainModelObject(job)) throw new TypeError("Invalid resume job.");
  const track = text(job.track, 16);
  if (!["edu", "personal"].includes(track)) throw new TypeError("Invalid resume job track.");
  const company = text(job.company, 300);
  const title = text(job.title, 500);
  if (!company.trim() || !title.trim()) throw new TypeError("Invalid resume job.");
  const normalized = {
    company,
    title,
    description: text(job.description, 20000),
    track,
    framing: job.framing === undefined ? null : text(job.framing, 32)
  };
  if (normalized.framing === "") throw new TypeError("Invalid resume job framing.");
  if (job.snapshotDate !== undefined) normalized.snapshotDate = text(job.snapshotDate, 10);
  return freezeModelValue({
    ...normalized
  });
}

function modelContext(job, candidates, classification, year) {
  return {
    job: {
      company: job.company,
      title: job.title,
      description: job.description,
      track: job.track,
      framing: job.framing,
      graduationYear: year,
      roleCandidates: classification.candidates
    },
    candidates: candidates.map(candidate => ({
      variant: candidate.variant,
      role: candidate.role,
      track: candidate.track,
      year: candidate.year,
      framing: candidate.framing,
      summary: candidate.summary,
      evidenceIds: candidate.evidenceIds
    }))
  };
}

export async function decideResume(job, candidates, { model } = {}) {
  const normalizedJob = normalizeJob(job);
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 64) {
    throw new TypeError("Invalid resume candidates.");
  }
  const normalizedCandidates = candidates.map(normalizeCandidate);
  if (new Set(normalizedCandidates.map(candidate => candidate.variant)).size !== normalizedCandidates.length) {
    throw new TypeError("Resume candidate variants must be unique.");
  }

  const classification = classifyRole(normalizedJob);
  const year = selectGraduationYear(normalizedJob);
  const routeCandidates = normalizedCandidates.filter(candidate => (
    candidate.track === normalizedJob.track
    && candidate.year === year
    && (normalizedJob.framing === null || candidate.framing === normalizedJob.framing)
  ));
  const decisive = classification.status === "selected"
    ? routeCandidates.filter(candidate => candidate.role === classification.role)
    : [];

  if (decisive.length === 1) {
    return freezeModelValue({
      variant: decisive[0].variant,
      tailor: false,
      evidenceIds: [],
      replacements: [],
      route: "standing",
      tailoringState: "not_required",
      candidate: decisive[0],
      job: normalizedJob
    });
  }

  if (!model || typeof model.completeJson !== "function") {
    throw new TypeError("A bounded model client is required for ambiguous resume judgment.");
  }
  const classifiedRoles = new Set(classification.candidates);
  const eligible = classification.status === "selected" && decisive.length > 0
    ? decisive
    : classifiedRoles.size > 0
      ? routeCandidates.filter(candidate => classifiedRoles.has(candidate.role))
      : routeCandidates;
  if (eligible.length === 0) {
    throw new TypeError("No resume candidate matches the selected identity and graduation year.");
  }
  // The variant must be one of the eligible candidates: say so in the schema.
  const schema = {
    ...DECISION_SCHEMA,
    properties: { ...DECISION_SCHEMA.properties, variant: { type: "string", enum: eligible.map(candidate => candidate.variant) } }
  };
  const response = await model.completeJson({
    task: "resume_selection",
    context: modelContext(normalizedJob, eligible, classification, year),
    responseSchema: schema
  });
  let selected;
  try {
    selected = validateModelDecision(response, eligible);
  } catch (error) {
    // A role outside every track (e.g. manufacturing engineering) can make the model answer
    // with no listed variant. Apply with the most general resume rather than not at all:
    // PM when eligible, else the first eligible candidate; tailoring still runs afterwards.
    const fallback = eligible.find(candidate => candidate.role === "pm") ?? eligible[0];
    if (!fallback || !response || typeof response !== "object" || eligible.some(candidate => candidate.variant === response.variant)) throw error;
    selected = { variant: fallback.variant, tailor: true, evidenceIds: [], replacements: [], candidate: fallback };
  }
  return freezeModelValue({
    variant: selected.variant,
    tailor: selected.tailor,
    evidenceIds: selected.evidenceIds,
    replacements: selected.replacements,
    route: "model",
    tailoringState: selected.tailor ? "required" : "not_required",
    candidate: selected.candidate,
    job: normalizedJob
  });
}

export const resumeDecisionSchema = DECISION_SCHEMA;
