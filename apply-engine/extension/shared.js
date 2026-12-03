const TRACKS = new Set(["edu", "personal"]);
const ACTIVE_STATES = new Set([
  "queued", "preflighted", "account_ready", "resume_ready", "filling", "verifying",
  "ready_for_user_submit", "user_submitting", "submitted", "receipt_confirmed",
  "exception", "reconciliation_required"
]);

export function pageHost(tab) {
  try {
    const url = new URL(tab?.url);
    return ["http:", "https:"].includes(url.protocol) ? url.host : null;
  } catch {
    return null;
  }
}

export function buildStartApplyMessage(track, tab) {
  if (!TRACKS.has(track)) throw new TypeError("Apply track must be edu or personal.");
  if (!Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId)) {
    throw new TypeError("Apply tab and window must be selected.");
  }
  return { type: "START_APPLY", track, tabId: tab.id, windowId: tab.windowId };
}

export function canStartApply(tab, status) {
  // A stopped run (never a submit-clicked one) can be continued by tapping again on its tab.
  const retryable = status?.state === "exception" && status?.clickObserved !== true;
  return Boolean(pageHost(tab)) && !status?.busy && !status?.activeRun
    && (retryable || (!status?.runId && !ACTIVE_STATES.has(status?.state)));
}

function shortHash(value) {
  return typeof value === "string" && value.length ? value.slice(0, 8) : null;
}

const STATUS_PRESENTATIONS = Object.freeze({
  idle: Object.freeze({ stage: "Ready", active: false, tone: "idle" }),
  queued: Object.freeze({ stage: "Starting", active: true, tone: "working" }),
  preflighted: Object.freeze({ stage: "Checking", active: true, tone: "working" }),
  account_ready: Object.freeze({ stage: "Account Ready", active: true, tone: "working" }),
  resume_ready: Object.freeze({ stage: "Resume Ready", active: true, tone: "working" }),
  filling: Object.freeze({ stage: "Filling Form", active: true, tone: "working" }),
  verifying: Object.freeze({ stage: "Verifying", active: true, tone: "working" }),
  ready_for_user_submit: Object.freeze({ stage: "Review Ready", active: false, tone: "review" }),
  user_submitting: Object.freeze({ stage: "Awaiting Submit", active: true, tone: "working" }),
  submitted: Object.freeze({ stage: "Checking Receipt", active: true, tone: "working" }),
  receipt_confirmed: Object.freeze({ stage: "Completed", active: false, tone: "complete" }),
  exception: Object.freeze({ stage: "Stopped", active: false, tone: "stopped" }),
  reconciliation_required: Object.freeze({ stage: "Stopped", active: false, tone: "stopped" })
});

function statusPresentation(state, exception) {
  if (state === "exception") {
    const code = typeof exception === "string" ? exception.toUpperCase() : "";
    if (code === "RESTART_ARC_REQUIRED") return Object.freeze({ stage: "Restart Arc", active: false, tone: "stopped" });
    if (code === "UNSUPPORTED_ATS_OR_FRAME") return Object.freeze({ stage: "Site Unsupported", active: false, tone: "stopped" });
    if (code === "ACCOUNT_NOT_VERIFIED") return Object.freeze({ stage: "Identity Blocked", active: false, tone: "stopped" });
  }
  return STATUS_PRESENTATIONS[state] ?? Object.freeze({ stage: "Status Unknown", active: false, tone: "stopped" });
}

export function statusView(tab, status = {}) {
  const resume = status.resume ?? {};
  const filename = resume.filename ?? status.resumeFilename;
  const hash = shortHash(resume.sha256 ?? status.resumeHash);
  const state = typeof status.state === "string" ? status.state : "idle";
  return {
    host: pageHost(tab) ?? "No active application page",
    track: TRACKS.has(status.track) ? status.track.toUpperCase() : "Not selected",
    state,
    ...statusPresentation(state, status.exception),
    resume: filename ? `${filename}${hash ? ` (${hash})` : ""}` : "Not prepared",
    verifiedFields: String(Number.isInteger(status.verifiedFieldCount) ? status.verifiedFieldCount : 0),
    exception: typeof status.exception === "string" && status.exception
      ? status.exception
      : state === "exception" ? "STOP_REASON_UNAVAILABLE" : "None"
  };
}
