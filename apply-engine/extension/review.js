import { REVIEW_REPORTS_KEY } from "./review-model.js";

const SAFE_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const SHA256 = /^[a-f\d]{64}$/;

function failure() {
  const error = new Error("Review evidence is unavailable.");
  error.code = "INVALID_REVIEW_REPORT";
  return error;
}

function validReport(report) {
  return report && typeof report === "object" && !Array.isArray(report)
    && report.storageKey === REVIEW_REPORTS_KEY
    && report.version === 1
    && SAFE_ID.test(report.runId ?? "")
    && report.state === "ready_for_user_submit"
    && ["EDU", "PERSONAL"].includes(report.identityTrack)
    // Single-page forms (Greenhouse, Ashby, Lever) are reviewed on the application page, as
    // review-model.js already allows; this check used to refuse them, so their review tab failed.
    && (report.stage === "review" || (report.stage === "application" && report.adapter !== "workday"))
    && report.finalAction?.present === true
    && report.finalAction?.enabled === true
    && report.finalAction?.clickCount === 0
    && Array.isArray(report.verifiedFields)
    && Array.isArray(report.residuals)
    && report.residuals.length === 0
    && report.resume?.verified === true
    && SHA256.test(report.resume?.sha256 ?? "");
}

export function selectReviewReport(reports, runId) {
  if (!Array.isArray(reports) || reports.length > 100 || !SAFE_ID.test(runId ?? "")) throw failure();
  const matches = reports.filter(report => report?.runId === runId);
  if (matches.length !== 1 || !validReport(matches[0])) throw failure();
  return matches[0];
}

function fileLine(file, includeYear) {
  if (!file || typeof file.file !== "string" || !file.file || /[\\/\u0000-\u001f\u007f]/.test(file.file)
      || file.verified !== true || !SHA256.test(file.sha256 ?? "")) throw failure();
  return [file.file, ...(includeYear ? [String(file.graduationYear)] : []), file.sha256.slice(0, 8)].join(" · ");
}

function tailoringLines(tailoring) {
  if (!tailoring || tailoring.standingFallback !== false) {
    return { tailoringShip: tailoring?.note ?? "STANDING FALLBACK - not tailored", tailoringGaps: "—", tailoringGates: "—" };
  }
  const gates = tailoring.gates ?? {};
  return {
    tailoringShip: tailoring.ship.join(", ") || "none",
    tailoringGaps: tailoring.gaps.length ? tailoring.gaps.map(([req, note]) => `${req}: ${note}`).join(" · ") : "none",
    tailoringGates: `${gates.pages} page · check_fill exit ${gates.checkFill} · check_select exit ${gates.checkSelect} · ${tailoring.rounds} fix round(s)`
  };
}

const SOURCE_LABELS = Object.freeze({ bank: "BANK", policy: "POLICY", drafted: "DRAFTED - review before submitting", unanswered: "UNANSWERED - needs you" });

// Pre-fetched form questions: drafted answers are marked as drafts, unanswered ones listed.
export function questionLines(questions) {
  if (!questions || !Array.isArray(questions.items)) return { summary: "No pre-fetched questions for this run", items: [] };
  const count = source => questions.items.filter(item => item.source === source).length;
  const summary = questions.status === "ok"
    ? `${questions.items.length} from ${questions.ats}: ${count("bank") + count("policy")} bank/policy, ${count("drafted")} drafted, ${count("unanswered")} unanswered`
    : `questions: unknown (${questions.ats}${questions.reason ? `: ${questions.reason}` : ""})`;
  return {
    summary,
    items: questions.items.map(item => Object.freeze({
      source: item.source,
      text: `[${SOURCE_LABELS[item.source] ?? "UNANSWERED - needs you"}]${item.required ? " (required)" : ""} ${item.label}${item.answer ? ` -> ${item.answer}` : item.reason ? ` (${item.reason})` : ""}`
    }))
  };
}

export function reviewView(report) {
  if (!validReport(report) || !report.job || typeof report.job !== "object") throw failure();
  const fields = [...report.verifiedFields];
  if (!fields.length || fields.some(value => typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(value))) throw failure();
  return Object.freeze({
    employer: String(report.job.employer),
    role: String(report.job.title),
    requisition: String(report.job.requisition),
    identity: report.identityTrack,
    state: report.state,
    adapter: String(report.adapter),
    resume: fileLine(report.resume, true),
    transcript: report.transcript ? fileLine(report.transcript, false) : "Not requested by this application",
    fields: Object.freeze(fields),
    residuals: "0",
    finalAction: "Enabled and untouched (0 clicks)",
    ...tailoringLines(report.tailoring),
    questions: questionLines(report.questions),
    createdAt: new Date(report.createdAt).toLocaleString()
  });
}

async function install() {
  const status = document.getElementById("review-status");
  try {
    const runId = new URL(location.href).searchParams.get("runId");
    const stored = await chrome.storage.local.get(REVIEW_REPORTS_KEY);
    const view = reviewView(selectReviewReport(stored[REVIEW_REPORTS_KEY] ?? [], runId));
    for (const key of ["employer", "role", "requisition", "identity", "state", "adapter", "resume", "transcript", "residuals", "finalAction", "createdAt", "tailoringShip", "tailoringGaps", "tailoringGates"]) {
      document.getElementById(key).textContent = view[key];
    }
    const list = document.getElementById("verified-fields");
    for (const field of view.fields) {
      const item = document.createElement("li");
      item.textContent = field;
      list.append(item);
    }
    document.getElementById("questionsSummary").textContent = view.questions.summary;
    const questionList = document.getElementById("prefetched-questions");
    for (const line of view.questions.items) {
      const item = document.createElement("li");
      item.textContent = line.text;
      item.dataset.source = line.source;
      questionList.append(item);
    }
    status.textContent = "Review complete. Inspect the employer form before submitting.";
    document.documentElement.dataset.ready = "true";
  } catch {
    status.textContent = "Review evidence is unavailable. Return to the application and reopen the extension.";
    document.documentElement.dataset.ready = "false";
  }
}

if (globalThis.document && globalThis.chrome?.storage?.local) void install();
