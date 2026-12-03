export const REVIEW_REPORTS_KEY = "applicationReviewReports";
const SHA256 = /^[a-f\d]{64}$/;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const SAFE_FIELD = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

function failure(reason = "") {
  const error = new Error("INVALID_REVIEW_REPORT");
  error.code = "INVALID_REVIEW_REPORT";
  if (reason) error.detail = `report:${reason}`;
  return error;
}

function text(value, limit = 512) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) throw failure("L14");
  return value.trim().replace(/\s+/g, " ");
}

function safeUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw failure("L20"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw failure("L21");
  return `${url.origin}${url.pathname}`;
}

function attachmentProof(result, semanticKey) {
  const receipts = result?.attachments;
  if (!Array.isArray(receipts)) throw failure("L27");
  const matches = receipts.filter(receipt => receipt?.semanticKey === semanticKey && receipt.verified === true);
  return matches.length === 1;
}

function fileSummary(file, verified, includeYear = false) {
  if (!file || typeof file !== "object" || Array.isArray(file)
      || typeof file.label !== "string" || !file.label || file.label.length > 1024
      || /[\\/\u0000-\u001f\u007f]/.test(file.label)
      || !SHA256.test(file.sha256 ?? "") || verified !== true) throw failure("L36");
  const output = { file: file.label, sha256: file.sha256, verified: true };
  if (includeYear) {
    if (![2027, 2028].includes(file.graduationYear)) throw failure("L39");
    output.graduationYear = file.graduationYear;
    return Object.freeze({ file: output.file, sha256: output.sha256, graduationYear: output.graduationYear, verified: true });
  }
  return Object.freeze(output);
}

// What the shared tailoring pipeline decided, shown before Submit: SHIP list, Gaps, gate exit
// codes. A resume without that record is labelled as an untailored standing fallback.
function tailoringSummary(tailoring) {
  const loose = (value, limit) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
  if (!tailoring || typeof tailoring !== "object" || tailoring.pipeline !== "resume-delivery-rule-7") {
    const why = loose(tailoring?.fallback ?? (tailoring ? "no pipeline record" : "resume has no tailoring record"), 200);
    return Object.freeze({ standingFallback: true, note: `STANDING FALLBACK - not tailored (${why})` });
  }
  const gates = tailoring.gates ?? {};
  return Object.freeze({
    standingFallback: false,
    ship: Object.freeze((Array.isArray(tailoring.ship) ? tailoring.ship : []).map(id => loose(id, 40)).filter(Boolean).slice(0, 60)),
    gaps: Object.freeze(Object.entries(tailoring.gaps ?? {}).slice(0, 60).map(([req, note]) => Object.freeze([loose(req, 20), loose(note, 300)]))),
    gates: Object.freeze({ pages: Number(gates.pages), checkFill: Number(gates.check_fill), checkSelect: Number(gates.check_select) }),
    rounds: Number(tailoring.rounds) || 0,
    folder: loose(String(tailoring.directory ?? "").split("/").filter(Boolean).at(-1), 200)
  });
}

// Form questions pre-fetched from the ATS before the form opened: each with where its answer
// came from (bank, policy, drafted, unanswered). Absent when the run had no pre-fetch.
const QUESTION_SOURCES = new Set(["bank", "policy", "drafted", "unanswered"]);
function questionsSummary(questions) {
  if (!questions || typeof questions !== "object" || !Array.isArray(questions.items)) return null;
  const loose = (value, limit) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
  return Object.freeze({
    ats: loose(questions.ats, 40),
    status: loose(questions.status, 20),
    reason: loose(questions.reason, 200),
    items: Object.freeze(questions.items.slice(0, 80).map(item => Object.freeze({
      label: loose(item?.label, 300),
      source: QUESTION_SOURCES.has(item?.source) ? item.source : "unanswered",
      required: item?.required === true,
      answer: loose(item?.answer, 1200),
      reason: loose(item?.reason, 200)
    })))
  });
}

export function buildReviewReport({ run, job, plan, result, verifiedFields, clickCount = 0, createdAt }) {
  if (!run || !job || !plan || !result || !verifiedFields
      || !SAFE_ID.test(run.runId ?? "") || !["edu", "personal"].includes(run.track)
      || result.state !== "ready_for_user_submit"
      // Single-page forms (Greenhouse, Ashby, Lever) are reviewed on the application page.
      || !(result.stage === "review" || (result.stage === "application" && result.adapter !== "workday"))
      || !["workday", "greenhouse", "lever", "ashby", "smartrecruiters", "generic"].includes(result.adapter)
      || !Number.isSafeInteger(result.rounds) || result.rounds < 1
      || clickCount !== 0 || !Number.isSafeInteger(createdAt) || createdAt < 0
      || result.finalSubmit?.present !== true || result.finalSubmit.count !== 1
      || result.finalSubmit.enabledCount !== 1) throw failure("L56");

  const resumeVerified = attachmentProof(result, "resume");
  const transcriptVerified = attachmentProof(result, "attachments.transcript");
  const transcriptExpected = transcriptVerified;
  const fields = Object.entries(verifiedFields);
  if (!fields.length || fields.some(([key, value]) => !SAFE_FIELD.test(key) || value !== true)) throw failure("L62");

  const report = {
    storageKey: REVIEW_REPORTS_KEY,
    version: 1,
    runId: run.runId,
    state: result.state,
    identityTrack: run.track.toUpperCase(),
    job: Object.freeze({
      employer: text(job.employer),
      title: text(job.title),
      requisition: text(job.requisition, 256),
      url: safeUrl(job.url)
    }),
    adapter: result.adapter,
    stage: result.stage,
    rounds: result.rounds,
    resume: fileSummary(plan.resume, resumeVerified, true),
    tailoring: tailoringSummary(plan.resume?.tailoring),
    questions: questionsSummary(plan.questions),
    transcript: transcriptExpected ? fileSummary(plan.transcript, transcriptVerified) : null,
    verifiedFields: Object.freeze(fields.map(([key]) => key).sort()),
    residuals: Object.freeze([]),
    finalAction: Object.freeze({ present: true, enabled: true, clickCount: 0 }),
    createdAt
  };
  return Object.freeze(report);
}
