import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { RUN_STATES } from "../shared/constants.js";
import { assertEmailTrack } from "../shared/protocol.js";

const STATE_VALUES = new Set(Object.values(RUN_STATES));
const SUBMITTED_STATES = new Set([
  RUN_STATES.SUBMITTED,
  RUN_STATES.RECEIPT_CONFIRMED
]);
const EXCEPTION_CAUSES = new Set([
  "captcha_required",
  "sms_or_authenticator_required",
  "unknown_required_question",
  "credential_rule_conflict",
  "account_or_identity_mismatch",
  "resume_build_failed",
  "resume_upload_mismatch",
  "field_readback_failed",
  "novel_attestation",
  "job_closed_or_changed",
  "duplicate_application_detected",
  "submission_outcome_uncertain",
  "unsupported_ats_or_frame"
]);
const ADAPTERS = new Set([
  "workday",
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "generic"
]);
const APPLICATION_ADAPTERS = new Set([
  "workday",
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters"
]);
const EVIDENCE_STATUSES = new Set([
  ...STATE_VALUES,
  "attached",
  "confirmed",
  "open",
  "passed",
  "pending",
  "selected"
]);
const SUBMISSION_OUTCOMES = new Set(["confirmed", "pending", "submitted", "unknown"]);
const TRANSITIONS = new Map([
  [RUN_STATES.QUEUED, new Set([RUN_STATES.PREFLIGHTED, RUN_STATES.EXCEPTION])],
  [RUN_STATES.PREFLIGHTED, new Set([RUN_STATES.ACCOUNT_READY, RUN_STATES.EXCEPTION])],
  [RUN_STATES.ACCOUNT_READY, new Set([RUN_STATES.RESUME_READY, RUN_STATES.EXCEPTION])],
  [RUN_STATES.RESUME_READY, new Set([RUN_STATES.FILLING, RUN_STATES.EXCEPTION])],
  [RUN_STATES.FILLING, new Set([RUN_STATES.VERIFYING, RUN_STATES.EXCEPTION])],
  [RUN_STATES.VERIFYING, new Set([
    RUN_STATES.READY_FOR_USER_SUBMIT,
    RUN_STATES.EXCEPTION
  ])],
  [RUN_STATES.READY_FOR_USER_SUBMIT, new Set([
    RUN_STATES.USER_SUBMITTING,
    RUN_STATES.EXCEPTION
  ])],
  [RUN_STATES.USER_SUBMITTING, new Set([
    RUN_STATES.SUBMITTED,
    RUN_STATES.RECONCILIATION_REQUIRED
  ])],
  [RUN_STATES.SUBMITTED, new Set([RUN_STATES.RECEIPT_CONFIRMED])]
]);

const SENSITIVE_KEY = /password|secret|token|(^|_)answers?($|_)|fullanswers|mailboxbody|messagebody|emailbody|(^|_)body($|_)|(^|_)content($|_)|(^|_)raw($|_)|(^|_)value($|_)/i;
const KNOWN_SENSITIVE_KEYS = new Set([
  "applicationAnswers",
  "fullAnswers",
  "mailboxBody",
  "password"
]);
const CONTROLLED_KEYS = new Set([
  "adapter",
  "cause",
  "code",
  "confirmationNumber",
  "confirmationUrl",
  "emailReceiptIdentifier",
  "emailTrack",
  "fingerprint",
  "hash",
  "kind",
  "outcome",
  "resolution",
  "safeResumePoint",
  "screenshots",
  "semanticKey",
  "sha256",
  "stage",
  "state",
  "status",
  "url"
]);
const SLUG_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const HASH_PATTERN = /^(?:sha256:)?[a-f\d]{64}$/i;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function assertObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object.`);
  }
}

function requiredText(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function canonicalKey(value, name) {
  return requiredText(value, name).toLocaleLowerCase("en-US");
}

function sanitizeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "[REDACTED]";
    }
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "[REDACTED]";
  }
}

function hashText(value) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function sanitizeHash(value) {
  if (typeof value !== "string") return "[REDACTED]";
  return HASH_PATTERN.test(value) ? value.toLowerCase() : hashText(value);
}

function sanitizeSlug(value) {
  if (typeof value !== "string") return "[REDACTED]";
  return value.length <= 80 && SLUG_PATTERN.test(value) ? value : hashText(value);
}

function sanitizeIdentifier(value) {
  if (typeof value !== "string") return "[REDACTED]";
  return IDENTIFIER_PATTERN.test(value) ? value : hashText(value);
}

function sanitizeScreenshotPath(value) {
  const path = requiredText(value, "Screenshot path");
  if (path.includes("\0")) throw new TypeError("Screenshot path cannot contain NUL bytes.");
  if (!isAbsolute(path)) throw new TypeError("Screenshot path must be absolute.");
  return normalize(path);
}

function sanitizeScreenshots(value) {
  if (!Array.isArray(value)) throw new TypeError("Screenshots must be an array.");
  return value.map((reference) => {
    if (typeof reference === "string") return sanitizeScreenshotPath(reference);
    assertObject(reference, "Screenshot reference");
    const path = sanitizeScreenshotPath(reference.path);
    if (reference.sha256 == null) return { path };
    const sha256 = requiredText(reference.sha256, "Screenshot SHA-256");
    if (!/^[a-f\d]{64}$/i.test(sha256)) {
      throw new TypeError("Screenshot SHA-256 must contain 64 hexadecimal characters.");
    }
    return { path, sha256: sha256.toLowerCase() };
  });
}

function sanitizeControlledValue(value, key) {
  switch (key) {
    case "adapter":
      return typeof value === "string" && ADAPTERS.has(value) ? value : hashText(String(value));
    case "cause":
      return typeof value === "string" && EXCEPTION_CAUSES.has(value)
        ? value
        : hashText(String(value));
    case "confirmationNumber":
    case "emailReceiptIdentifier":
      return sanitizeIdentifier(value);
    case "confirmationUrl":
    case "url":
      return typeof value === "string" ? sanitizeUrl(value) : "[REDACTED]";
    case "emailTrack":
      return value === "edu" || value === "personal" ? value : hashText(String(value));
    case "fingerprint":
    case "hash":
    case "sha256":
      return sanitizeHash(value);
    case "outcome":
      return typeof value === "string" && SUBMISSION_OUTCOMES.has(value)
        ? value
        : hashText(String(value));
    case "code":
      // An exception code (APPLICATION_LAUNCH_UNRESOLVED) is a constant, never user data,
      // so it is stored readable: the journal must say why a run stopped.
      return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(value) ? value : hashText(String(value));
    case "resolution":
      return typeof value === "string" ? hashText(value) : "[REDACTED]";
    case "safeResumePoint":
    case "state":
      return typeof value === "string" && STATE_VALUES.has(value)
        ? value
        : hashText(String(value));
    case "screenshots":
      return sanitizeScreenshots(value);
    case "kind":
    case "semanticKey":
    case "stage":
      return sanitizeSlug(value);
    case "status":
      return typeof value === "string" && EVIDENCE_STATUSES.has(value)
        ? value
        : hashText(String(value));
    default:
      return "[REDACTED]";
  }
}

function sanitizeEvidence(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") return hashText(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeEvidence(item));
  }
  if (typeof value === "object") {
    const sanitized = {};
    for (const [key, nestedValue] of Object.entries(value)) {
      if (KNOWN_SENSITIVE_KEYS.has(key)) {
        sanitized[key] = "[REDACTED]";
      } else if (CONTROLLED_KEYS.has(key)) {
        sanitized[key] = sanitizeControlledValue(nestedValue, key);
      } else {
        const safeKey = `field_${createHash("sha256").update(key).digest("hex")}`;
        sanitized[safeKey] = SENSITIVE_KEY.test(key)
          ? "[REDACTED]"
          : sanitizeEvidence(nestedValue);
      }
    }
    return sanitized;
  }
  return null;
}

function exceptionCause(value) {
  const cause = requiredText(value, "Exception cause");
  if (!EXCEPTION_CAUSES.has(cause)) {
    throw new TypeError("Exception cause must be a recognized typed cause.");
  }
  return cause;
}

function parseJson(value) {
  return JSON.parse(value);
}

function inTransaction(database, operation) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function normalizeRequest(request) {
  assertObject(request, "Application request");
  const emailTrack = assertEmailTrack(request.emailTrack);
  const url = requiredText(request.url, "Application URL");
  const sanitizedUrl = sanitizeUrl(url);
  if (sanitizedUrl === "[REDACTED]") {
    throw new TypeError("Application URL must be a valid URL.");
  }

  return {
    employer: requiredText(request.employer, "Employer"),
    employerKey: canonicalKey(request.employer, "Employer"),
    requisition: requiredText(request.requisition, "Requisition"),
    requisitionKey: canonicalKey(request.requisition, "Requisition"),
    emailTrack,
    url: sanitizedUrl,
    title: request.title == null ? null : requiredText(request.title, "Job title"),
    descriptionHash: request.descriptionHash == null
      ? null
      : requiredText(request.descriptionHash, "Description hash"),
    source: request.source == null ? "extension" : requiredText(request.source, "Source"),
    userSelected: request.userSelected !== false,
    requestedAt: request.requestedAt ?? new Date().toISOString(),
    retryBudget: request.retryBudget ?? 0,
    modelBudget: request.modelBudget ?? 0
  };
}

export function openJournal(path) {
  const databasePath = requiredText(path, "Journal path");
  const database = new DatabaseSync(databasePath);
  let closed = false;

  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA busy_timeout = 5000");
  if (databasePath !== ":memory:") database.exec("PRAGMA journal_mode = WAL");
  database.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));

  const journalMode = database.prepare("PRAGMA journal_mode").get().journal_mode;

  function requireOpen() {
    if (closed) throw new Error("Journal is closed.");
  }

  function getRun(runId) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    const row = database.prepare(`
      SELECT
        runs.*,
        application_requests.source,
        application_requests.requested_at,
        application_requests.user_selected,
        application_requests.request_url,
        application_requests.description_hash AS request_description_hash,
        jobs.employer,
        jobs.requisition,
        jobs.canonical_url,
        jobs.title,
        jobs.description_hash,
        jobs.status AS job_status
      FROM runs
      JOIN application_requests ON application_requests.id = runs.request_id
      JOIN jobs ON jobs.id = runs.job_id
      WHERE runs.id = ?
    `).get(id);
    if (!row) return null;

    const transitions = database.prepare(`
      SELECT previous_state, next_state, evidence_json, created_at
      FROM run_transitions WHERE run_id = ? ORDER BY id
    `).all(id).map((transition) => ({
      previousState: transition.previous_state,
      nextState: transition.next_state,
      evidence: parseJson(transition.evidence_json),
      createdAt: transition.created_at
    }));
    const pages = database.prepare(`
      SELECT id, ats_stage, page_fingerprint, adapter, actions_json,
             readback_summary_json, created_at
      FROM page_attempts WHERE run_id = ? ORDER BY id
    `).all(id).map((page) => ({
      id: page.id,
      stage: page.ats_stage,
      fingerprint: page.page_fingerprint,
      adapter: page.adapter,
      actions: parseJson(page.actions_json),
      readbackSummary: parseJson(page.readback_summary_json),
      createdAt: page.created_at
    }));
    const attachments = database.prepare(`
      SELECT id, kind, source_path, output_path, sha256, size_bytes,
             page_count, upload_receipt_json, created_at
      FROM attachments WHERE run_id = ? ORDER BY id
    `).all(id).map((attachment) => ({
      id: attachment.id,
      kind: attachment.kind,
      sourcePath: attachment.source_path,
      outputPath: attachment.output_path,
      sha256: attachment.sha256,
      sizeBytes: attachment.size_bytes,
      pageCount: attachment.page_count,
      uploadReceipt: parseJson(attachment.upload_receipt_json),
      createdAt: attachment.created_at
    }));
    const submitAttempts = database.prepare(`
      SELECT pre_submit_evidence_json, clicked_at, outcome, reconciliation_state
      FROM submit_attempts WHERE run_id = ? ORDER BY id
    `).all(id).map((attempt) => ({
      preSubmitEvidence: parseJson(attempt.pre_submit_evidence_json),
      clickedAt: attempt.clicked_at,
      outcome: attempt.outcome,
      reconciliationState: attempt.reconciliation_state
    }));
    const receipts = database.prepare(`
      SELECT confirmation_number, confirmation_url, email_receipt_identifier,
             screenshots_json
      FROM receipts WHERE run_id = ? ORDER BY id
    `).all(id).map((receipt) => ({
      confirmationNumber: receipt.confirmation_number,
      confirmationUrl: receipt.confirmation_url,
      emailReceiptIdentifier: receipt.email_receipt_identifier,
      screenshots: parseJson(receipt.screenshots_json)
    }));
    const exceptions = database.prepare(`
      SELECT cause, last_proven_state, safe_resume_point, required_resolution,
             supporting_evidence_json
      FROM exceptions WHERE run_id = ? ORDER BY id
    `).all(id).map((exception) => ({
      cause: exception.cause,
      lastProvenState: exception.last_proven_state,
      safeResumePoint: exception.safe_resume_point,
      requiredResolution: exception.required_resolution,
      supportingEvidence: parseJson(exception.supporting_evidence_json)
    }));

    return {
      id: row.id,
      state: row.state,
      leaseId: row.lease_id,
      retryBudget: row.retry_budget,
      modelBudget: row.model_budget,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      job: {
        employer: row.employer,
        requisition: row.requisition,
        url: row.canonical_url,
        title: row.title,
        descriptionHash: row.description_hash,
        status: row.job_status
      },
      request: {
        source: row.source,
        emailTrack: row.email_track,
        requestedAt: row.requested_at,
        userSelected: Boolean(row.user_selected),
        url: row.request_url,
        descriptionHash: row.request_description_hash
      },
      transitions,
      pages,
      attachments,
      submitAttempts,
      receipts,
      exceptions
    };
  }

  function createRun(request) {
    requireOpen();
    const normalized = normalizeRequest(request);

    return inTransaction(database, () => {
      const duplicate = database.prepare(`
        SELECT state FROM runs
        WHERE employer_key = ? AND requisition_key = ? AND email_track = ?
          AND state != 'exception'
        ORDER BY created_at DESC LIMIT 1
      `).get(normalized.employerKey, normalized.requisitionKey, normalized.emailTrack);
      if (duplicate) {
        if (SUBMITTED_STATES.has(duplicate.state)) {
          throw new Error("A submitted identity already exists; explicit override is required.");
        }
        throw new Error("An active run already holds this application identity lease.");
      }

      const now = new Date().toISOString();
      database.prepare(`
        INSERT INTO jobs (
          employer, employer_key, requisition, requisition_key, canonical_url,
          title, description_hash, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'selected', ?, ?)
        ON CONFLICT (employer_key, requisition_key) DO UPDATE SET
          canonical_url = excluded.canonical_url,
          title = COALESCE(excluded.title, jobs.title),
          description_hash = COALESCE(excluded.description_hash, jobs.description_hash),
          updated_at = excluded.updated_at
      `).run(
        normalized.employer,
        normalized.employerKey,
        normalized.requisition,
        normalized.requisitionKey,
        normalized.url,
        normalized.title,
        normalized.descriptionHash,
        now,
        now
      );
      const job = database.prepare(`
        SELECT id FROM jobs WHERE employer_key = ? AND requisition_key = ?
      `).get(normalized.employerKey, normalized.requisitionKey);

      const requestId = randomUUID();
      const runId = randomUUID();
      database.prepare(`
        INSERT INTO application_requests (
          id, job_id, source, email_track, requested_at, user_selected, request_url, description_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        requestId,
        job.id,
        normalized.source,
        normalized.emailTrack,
        normalized.requestedAt,
        normalized.userSelected ? 1 : 0,
        normalized.url,
        normalized.descriptionHash
      );
      database.prepare(`
        INSERT INTO runs (
          id, request_id, job_id, employer_key, requisition_key, email_track,
          state, lease_id, retry_budget, model_budget, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      `).run(
        runId,
        requestId,
        job.id,
        normalized.employerKey,
        normalized.requisitionKey,
        normalized.emailTrack,
        randomUUID(),
        normalized.retryBudget,
        normalized.modelBudget,
        now,
        now
      );
      database.prepare(`
        INSERT INTO run_transitions (
          run_id, previous_state, next_state, evidence_json, created_at
        ) VALUES (?, NULL, 'queued', '{}', ?)
      `).run(runId, now);

      return getRun(runId);
    });
  }

  function recordRunContext(runId, context) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    assertObject(context, "Run context");
    if (Object.keys(context).length !== 1) throw new TypeError("Run context contains an unexpected key.");
    if (typeof context.description !== "string" || context.description.length > 500000 || context.description.includes("\0")) {
      throw new TypeError("Run description is invalid.");
    }
    const descriptionHash = createHash("sha256").update(context.description).digest("hex");
    return inTransaction(database, () => {
      const run = database.prepare(`
        SELECT application_requests.description_hash
        FROM runs JOIN application_requests ON application_requests.id = runs.request_id
        WHERE runs.id = ?
      `).get(id);
      if (!run || run.description_hash !== descriptionHash) throw new Error("Run context does not match the selected job.");
      const now = new Date().toISOString();
      database.prepare(`
        INSERT INTO run_contexts (run_id, description_text, description_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (run_id) DO UPDATE SET
          description_text = excluded.description_text,
          description_hash = excluded.description_hash,
          updated_at = excluded.updated_at
      `).run(id, context.description, descriptionHash, now, now);
      return true;
    });
  }

  function getRunContext(runId) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    const row = database.prepare(`
      SELECT description_text, description_hash FROM run_contexts WHERE run_id = ?
    `).get(id);
    if (!row) return null;
    if (createHash("sha256").update(row.description_text).digest("hex") !== row.description_hash) {
      throw new Error("Stored run context failed integrity validation.");
    }
    return { description: row.description_text };
  }

  function normalizeApplicationTarget(target) {
    assertObject(target, "Application target");
    if (Object.keys(target).sort().join(",") !== "adapter,requisition,url") {
      throw new TypeError("Application target contains an unexpected key.");
    }
    if (!APPLICATION_ADAPTERS.has(target.adapter)) throw new TypeError("Application adapter is invalid.");
    const requisition = requiredText(target.requisition, "Application requisition");
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(requisition)) {
      throw new TypeError("Application requisition is invalid.");
    }
    let parsed;
    try { parsed = new URL(requiredText(target.url, "Application URL")); }
    catch { throw new TypeError("Application URL is invalid."); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) {
      throw new TypeError("Application URL is invalid.");
    }
    parsed.search = "";
    parsed.hash = "";
    return { adapter: target.adapter, url: parsed.href, requisition };
  }

  function recordApplicationTarget(runId, target) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    const normalized = normalizeApplicationTarget(target);
    return inTransaction(database, () => {
      const run = database.prepare("SELECT id FROM runs WHERE id = ?").get(id);
      if (!run) throw new Error("Run not found.");
      const existing = database.prepare(`
        SELECT adapter, application_url, requisition FROM application_targets WHERE run_id = ?
      `).get(id);
      if (existing) {
        if (existing.adapter !== normalized.adapter || existing.application_url !== normalized.url
            || existing.requisition !== normalized.requisition) {
          throw new Error("Application target is already bound.");
        }
        return { adapter: existing.adapter, url: existing.application_url, requisition: existing.requisition };
      }
      const now = new Date().toISOString();
      database.prepare(`
        INSERT INTO application_targets (
          run_id, adapter, application_url, requisition, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, normalized.adapter, normalized.url, normalized.requisition, now, now);
      return normalized;
    });
  }

  function getApplicationTarget(runId) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    const row = database.prepare(`
      SELECT adapter, application_url, requisition FROM application_targets WHERE run_id = ?
    `).get(id);
    return row ? { adapter: row.adapter, url: row.application_url, requisition: row.requisition } : null;
  }

  function transitionRun(runId, next, evidence = {}) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    const requestedState = requiredText(next, "Next state");
    assertObject(evidence, "Transition evidence");
    if (!STATE_VALUES.has(requestedState)) {
      throw new Error(`Unknown run state: ${requestedState}`);
    }

    return inTransaction(database, () => {
      const current = database.prepare("SELECT state FROM runs WHERE id = ?").get(id);
      if (!current) throw new Error(`Run not found: ${id}`);
      const nextState = (
        current.state === RUN_STATES.USER_SUBMITTING
        && requestedState === RUN_STATES.SUBMITTED
        && evidence.outcome === "unknown"
      ) ? RUN_STATES.RECONCILIATION_REQUIRED : requestedState;
      if (!TRANSITIONS.get(current.state)?.has(nextState)) {
        throw new Error(`Invalid state transition from ${current.state} to ${nextState}.`);
      }
      if (
        nextState === RUN_STATES.RECONCILIATION_REQUIRED
        && evidence.outcome !== "unknown"
      ) {
        throw new Error("Reconciliation requires evidence of an unknown outcome.");
      }

      const now = new Date().toISOString();
      database.prepare("UPDATE runs SET state = ?, updated_at = ? WHERE id = ?")
        .run(nextState, now, id);
      database.prepare(`
        INSERT INTO run_transitions (
          run_id, previous_state, next_state, evidence_json, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(id, current.state, nextState, JSON.stringify(sanitizeEvidence(evidence)), now);

      if (nextState === RUN_STATES.EXCEPTION) {
        const cause = exceptionCause(evidence.cause);
        const safeResumePoint = evidence.safeResumePoint ?? null;
        if (safeResumePoint !== null && !STATE_VALUES.has(safeResumePoint)) {
          throw new TypeError("Exception safe resume point must be a run state.");
        }
        const requiredResolution = hashText(requiredText(
          evidence.resolution ?? "Manual review required",
          "Exception resolution"
        ));
        database.prepare(`
          INSERT INTO exceptions (
            run_id, cause, last_proven_state, safe_resume_point,
            required_resolution, supporting_evidence_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          cause,
          current.state,
          safeResumePoint,
          requiredResolution,
          JSON.stringify(sanitizeEvidence(evidence)),
          now
        );
      }
      if (nextState === RUN_STATES.USER_SUBMITTING) {
        database.prepare(`
          INSERT INTO submit_attempts (
            run_id, pre_submit_evidence_json, clicked_at, outcome,
            reconciliation_state, created_at
          ) VALUES (?, ?, ?, 'pending', NULL, ?)
        `).run(id, JSON.stringify(sanitizeEvidence(evidence)), now, now);
      }
      if (nextState === RUN_STATES.SUBMITTED) {
        database.prepare(`
          UPDATE submit_attempts SET outcome = 'submitted'
          WHERE id = (
            SELECT id FROM submit_attempts
            WHERE run_id = ? AND outcome = 'pending'
            ORDER BY id DESC LIMIT 1
          )
        `).run(id);
      }
      if (nextState === RUN_STATES.RECONCILIATION_REQUIRED) {
        database.prepare(`
          UPDATE submit_attempts
          SET outcome = 'unknown', reconciliation_state = 'required'
          WHERE id = (
            SELECT id FROM submit_attempts
            WHERE run_id = ? AND outcome = 'pending'
            ORDER BY id DESC LIMIT 1
          )
        `).run(id);
      }
      if (nextState === RUN_STATES.RECEIPT_CONFIRMED) {
        const screenshots = sanitizeScreenshots(evidence.screenshots ?? []);
        database.prepare(`
          INSERT INTO receipts (
            run_id, confirmation_number, confirmation_url,
            email_receipt_identifier, screenshots_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          id,
          evidence.confirmationNumber == null
            ? null
            : sanitizeIdentifier(evidence.confirmationNumber),
          evidence.confirmationUrl == null ? null : sanitizeUrl(evidence.confirmationUrl),
          evidence.emailReceiptIdentifier == null
            ? null
            : sanitizeIdentifier(evidence.emailReceiptIdentifier),
          JSON.stringify(screenshots),
          now
        );
      }

      return getRun(id);
    });
  }

  function recordPage(runId, result) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    assertObject(result, "Page result");

    return inTransaction(database, () => {
      if (!database.prepare("SELECT 1 FROM runs WHERE id = ?").get(id)) {
        throw new Error(`Run not found: ${id}`);
      }
      const now = new Date().toISOString();
      const receipt = database.prepare(`
        INSERT INTO page_attempts (
          run_id, ats_stage, page_fingerprint, adapter, actions_json,
          readback_summary_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        requiredText(result.stage, "ATS stage"),
        (() => {
          const fingerprint = requiredText(result.fingerprint, "Page fingerprint");
          return /^sha256:[a-f\d]{64}$/i.test(fingerprint)
            ? fingerprint.toLowerCase()
            : hashText(fingerprint);
        })(),
        requiredText(result.adapter, "Adapter"),
        JSON.stringify(sanitizeEvidence(result.actions ?? [])),
        JSON.stringify(sanitizeEvidence(result.readbackSummary ?? {})),
        now
      );
      return { id: Number(receipt.lastInsertRowid), createdAt: now };
    });
  }

  function recordAttachment(runId, receipt) {
    requireOpen();
    const id = requiredText(runId, "Run id");
    assertObject(receipt, "Attachment receipt");
    const sha256 = requiredText(receipt.sha256, "Attachment SHA-256");
    if (!/^[a-f\d]{64}$/i.test(sha256)) {
      throw new TypeError("Attachment SHA-256 must contain 64 hexadecimal characters.");
    }
    if (!Number.isSafeInteger(receipt.sizeBytes) || receipt.sizeBytes < 0) {
      throw new TypeError("Attachment size must be a non-negative integer.");
    }
    if (!Number.isSafeInteger(receipt.pageCount) || receipt.pageCount < 1) {
      throw new TypeError("Attachment page count must be a positive integer.");
    }

    return inTransaction(database, () => {
      if (!database.prepare("SELECT 1 FROM runs WHERE id = ?").get(id)) {
        throw new Error(`Run not found: ${id}`);
      }
      const now = new Date().toISOString();
      const result = database.prepare(`
        INSERT INTO attachments (
          run_id, kind, source_path, output_path, sha256, size_bytes,
          page_count, upload_receipt_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        requiredText(receipt.kind, "Attachment kind"),
        requiredText(receipt.sourcePath, "Attachment source path"),
        requiredText(receipt.outputPath, "Attachment output path"),
        sha256.toLowerCase(),
        receipt.sizeBytes,
        receipt.pageCount,
        JSON.stringify(sanitizeEvidence(receipt.uploadReceipt ?? {})),
        now
      );
      return { id: Number(result.lastInsertRowid), createdAt: now };
    });
  }

  function close() {
    if (closed) return;
    database.close();
    closed = true;
  }

  return Object.freeze({
    journalMode,
    createRun,
    transitionRun,
    recordPage,
    recordAttachment,
    recordRunContext,
    getRunContext,
    recordApplicationTarget,
    getApplicationTarget,
    getRun,
    close
  });
}
