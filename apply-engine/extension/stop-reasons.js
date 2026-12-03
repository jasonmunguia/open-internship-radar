// Plain-English stop reasons: what happened, and the one thing to do next.
// Every exception code maps to a message; unknown codes fall back by family, never to blank.
const RETAP = "Fix it in the application window, then tap EDU or PERSONAL again on this tab — the run continues from the page you're on. Nothing was submitted.";

const SPECIFIC = Object.freeze({
  APPLICATION_LAUNCH_UNRESOLVED: {
    what: "It couldn't tell which button starts the application.",
    next: "Click Apply yourself, then tap EDU or PERSONAL again on this tab. Nothing was submitted."
  },
  APPLICATION_LAUNCH_UNAVAILABLE: {
    what: "The application didn't open after Apply.",
    next: "Click Apply yourself, then tap EDU or PERSONAL again on this tab. Nothing was submitted."
  },
  APPLICATION_LAUNCH_FAILED: {
    what: "Apply was clicked but the application page didn't load as expected.",
    next: RETAP
  },
  CAPTCHA_REQUIRED: {
    what: "A CAPTCHA wasn't solved within 10 minutes.",
    next: "Solve the CAPTCHA, then tap EDU or PERSONAL again on this tab."
  },
  REQUIRED_FIELDS_UNRESOLVED: {
    what: "Everything it could answer is filled; the questions listed below need you.",
    next: "Answer them in the application window, then tap EDU or PERSONAL again on this tab to finish the check. It never submits."
  },
  STAGE_UNRESOLVED: {
    what: "This page layout isn't recognized yet.",
    next: "Tell Claude the company — the page was saved for it as a test case. Meanwhile you can finish this page yourself and tap again."
  },
  SITE_ERROR_PAGE: {
    what: "The job site showed an error page twice in a row.",
    next: "Reload the page, then tap EDU or PERSONAL again on this tab."
  },
  RESUME_NOT_VERIFIED: {
    what: "The resume upload couldn't be confirmed on the page.",
    next: "Check the attached resume in the application window, then tap again."
  },
  ACCOUNT_NOT_VERIFIED: {
    what: "Stopped before the resume step: the selected email couldn't be confirmed on this account.",
    next: "Sign in with the right email (EDU vs PERSONAL), then tap again."
  },
  TAB_CLOSED: { what: "The application tab was closed.", next: "Open the posting again and tap EDU or PERSONAL." },
  TAB_BINDING_LOST: {
    what: "The application tab moved to another site or window.",
    next: "Go back to the application page and tap EDU or PERSONAL again."
  },
  RESTART_ARC_REQUIRED: { what: "The local helper isn't reachable.", next: "Quit and reopen Arc, then tap again." },
  NATIVE_STATUS_UNAVAILABLE: { what: "The local helper stopped answering.", next: "Quit and reopen Arc, then tap again." },
  BRIDGE_UNAVAILABLE: { what: "The local helper isn't reachable.", next: "Quit and reopen Arc, then tap again." },
  STORAGE_UNAVAILABLE: { what: "The extension couldn't save its state.", next: "Reload the extension (or restart Arc), then tap again." },
  RUN_BUSY: { what: "Another application run is still active.", next: "Let it finish or close its tab, then tap again." },
  TAB_ALREADY_BOUND: { what: "This tab already has a run that can't be restarted.", next: "Open the posting in a new tab and tap again." },
  HTTPS_REQUIRED: { what: "This page isn't a secure (https) page.", next: "Open the job's https link and tap again." },
  START_FAILED: { what: "The run couldn't start.", next: "Tap again; if it repeats, tell Claude." },
  SUBMISSION_RECONCILIATION_REQUIRED: {
    what: "A submit click was seen but the outcome isn't confirmed.",
    next: "Check the site or your email for a confirmation before doing anything else."
  },
  UNSUPPORTED_ATS_OR_FRAME: { what: "This job site isn't supported yet.", next: "Apply manually; tell Claude the site." }
});

const FAMILIES = [
  [/^(?:ACCOUNT|IDENTITY|INVALID_IDENTITY|INVALID_ACCOUNT)/, { what: "Account sign-in or creation didn't go through.", next: "Finish signing in yourself, then tap EDU or PERSONAL again on this tab." }],
  [/^(?:VERIFICATION|INVALID_VERIFICATION)/, { what: "The email verification step didn't complete.", next: "Enter the code yourself, then tap again." }],
  [/(?:RESUME|PARSED_PROFILE|ATTACHMENT|FILE_)/, { what: "The resume step didn't verify.", next: "Check the resume on the page, then tap again." }],
  [/^(?:CUSTOM_|VALIDATION_|INVALID_CUSTOM)/, { what: "A dropdown or field didn't keep its answer.", next: RETAP }],
  [/^(?:PAGE_|WORKDAY_STAGE|SAFE_|STALE_|NODE_|DOCUMENT_|DOM_|ACTION_|INVALID_PAGE|INVALID_NODE|INVALID_SAFE)/, { what: "The page changed under it while it was working.", next: RETAP }],
  [/(?:FINAL|SUBMIT)/, { what: "It stopped short of anything submit-like, on purpose.", next: "Review the page yourself; nothing was submitted." }]
];

export function explainStop(code) {
  const key = typeof code === "string" ? code.toUpperCase() : "";
  if (!key) return { what: "It stopped without recording a reason.", next: "Tell Claude; the extension's run log has the details." };
  if (SPECIFIC[key]) return SPECIFIC[key];
  const family = FAMILIES.find(([pattern]) => pattern.test(key));
  return family ? family[1] : { what: `Stopped (${key}).`, next: RETAP };
}

export function stopMessage(code, detail) {
  const { what, next } = explainStop(code);
  const extra = typeof detail === "string" && detail.trim() ? ` Detail: ${detail.trim()}` : "";
  return `${what} ${next}${extra}`;
}
