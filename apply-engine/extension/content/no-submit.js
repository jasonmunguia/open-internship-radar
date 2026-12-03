(function installNoSubmit(api) {
"use strict";
const { contentFailure, createNodeBinding, normalizeQuestion, resolveNodeBinding } = api;
if (typeof contentFailure !== "function" || typeof createNodeBinding !== "function"
    || typeof normalizeQuestion !== "function" || typeof resolveNodeBinding !== "function") {
  throw new Error("CONTENT_DEPENDENCY_MISSING");
}
const ACTION_SELECTOR = [
  "button",
  "input[type='button']",
  "input[type='submit']",
  "input[type='image']",
  "[role='button']"
].join(",");

const SAFE_LABELS = new Set([
  "next",
  "continue",
  "save and continue"
]);
const APPLICATION_LAUNCH_LABELS = new Set([
  "apply",
  "apply now",
  "start application",
  "begin application",
  // A started application: the posting offers to pick it up where it stopped.
  "continue application",
  "resume application",
  // Ashby and Lever posting pages.
  "apply for this job",
  "apply for this position",
  "apply to this job",
  "autofill with resume"
]);

function boundedText(value, limit = 160) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function actionSignals(control) {
  return [...new Set([
    boundedText(control?.getAttribute?.("aria-label") ?? control?.ariaLabel),
    boundedText(control?.innerText),
    boundedText(control?.textContent),
    boundedText(control?.value),
    boundedText(control?.getAttribute?.("title") ?? control?.title)
  ].filter(Boolean))];
}

function visible(control, root) {
  if (!control || control.hidden === true) return false;
  if (control.closest?.("[hidden], [inert], [aria-hidden='true']")) return false;
  if (control.getAttribute?.("aria-hidden") === "true") return false;
  const style = root?.defaultView?.getComputedStyle?.(control);
  if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || Number(style.opacity) === 0)) return false;
  if (typeof control.getClientRects === "function" && control.getClientRects().length === 0) return false;
  return true;
}

function enabled(control) {
  return control?.disabled !== true && control?.getAttribute?.("aria-disabled") !== "true";
}

function controlKind(control) {
  const tag = String(control?.tagName ?? "").toLowerCase();
  return tag === "input" ? String(control?.type || "button").toLowerCase() : tag || "button";
}

function actions(root = globalThis.document) {
  try {
    if (typeof root?.querySelectorAll !== "function") throw contentFailure("ACTION_SCAN_FAILED");
    return [...root.querySelectorAll(ACTION_SELECTOR)].filter(control => visible(control, root));
  } catch (error) {
    if (error?.code === "ACTION_SCAN_FAILED") throw error;
    throw contentFailure("ACTION_SCAN_FAILED");
  }
}

function classifyAdvanceLabel(label) {
  const normalized = normalizeQuestion(label);
  if (!normalized) return "unknown";

  // Final-action language wins even when it is combined with a navigation word.
  if (
    /\bsubmit\b/.test(normalized)
    || /\bsend application\b/.test(normalized)
    || /\bcomplete application\b/.test(normalized)
    || /\bfinish\b/.test(normalized)
    || /\bapply\b/.test(normalized)
  ) return "final-submit";

  return SAFE_LABELS.has(normalized) ? "safe-next" : "unknown";
}

function classifyAction(control) {
  const signals = actionSignals(control);
  const classifications = signals.map(classifyAdvanceLabel);
  if (classifications.includes("final-submit")) return { kind: "final-submit", signals };
  if (classifications.length > 0 && classifications.every(kind => kind === "safe-next")) {
    return { kind: "safe-next", signals };
  }
  return { kind: "unknown", signals };
}

function classifyApplicationLaunch(control) {
  const signals = actionSignals(control);
  const classifications = signals.map(signal => APPLICATION_LAUNCH_LABELS.has(normalizeQuestion(signal)));
  return {
    kind: classifications.length > 0 && classifications.every(Boolean) ? "application-launch" : "unknown",
    signals
  };
}

// Launch controls may be links (Lever: <a href=".../apply">Apply for this job</a>). Links are
// considered for launching only, never for advancing or submitting.
function launchActions(root) {
  let links = [];
  try { links = [...root.querySelectorAll("a[href]")].filter(link => visible(link, root)); } catch { links = []; }
  return [...actions(root), ...links];
}

// Identical copies of one launch label (Ashby/Lever repeat "Apply for this Job") collapse to
// the first, so finding and activating agree on the single control.
function collapseLaunchCopies(candidates) {
  if (candidates.length <= 1) return candidates;
  const labels = new Set(candidates.map(({ classification }) => classification.signals.map(signal => normalizeQuestion(signal)).join("|")));
  return labels.size === 1 ? [candidates[0]] : candidates;
}

function findApplicationLaunch(root = globalThis.document) {
  let candidates = launchActions(root)
    .filter(enabled)
    .map(control => ({ control, classification: classifyApplicationLaunch(control) }))
    .filter(({ classification }) => classification.kind === "application-launch");
  // While a start dialog is open, the posting's own Apply button is still in the DOM behind
  // it; the dialog's choices are the only launch candidates that count.
  let dialog = null;
  try { dialog = root.querySelector?.("[role='dialog'], [data-automation-id='applyAdventurePage'], [data-automation-id='autofillWithResume']")?.closest?.("[role='dialog'], [data-automation-id='applyAdventurePage']") ?? root.querySelector?.("[role='dialog']"); } catch { dialog = null; }
  if (dialog) {
    const inside = candidates.filter(({ control }) => dialog.contains?.(control));
    if (inside.length) candidates = inside;
  }
  candidates = collapseLaunchCopies(candidates);
  if (candidates.length !== 1) return null;
  const [{ control, classification }] = candidates;
  return Object.freeze({
    kind: "application-launch",
    label: classification.signals.join(" | "),
    control: controlKind(control),
    enabled: true,
    binding: createNodeBinding(control, root)
  });
}

// Diagnostic view: every enabled launch-shaped control, with whether a dialog contains it.
function launchCandidates(root = globalThis.document) {
  let dialog = null;
  try { dialog = root.querySelector?.("[role='dialog'], [data-automation-id='applyAdventurePage']"); } catch { dialog = null; }
  return actions(root)
    .map(control => ({ control, classification: classifyApplicationLaunch(control) }))
    .filter(({ classification }) => classification.kind === "application-launch")
    .slice(0, 8)
    .map(({ control, classification }) => `${classification.signals.join(" | ")}${enabled(control) ? "" : " (disabled)"}${dialog?.contains?.(control) ? " (dialog)" : ""}`);
}

function activateApplicationLaunch(descriptor, root = globalThis.document) {
  if (!descriptor || typeof descriptor !== "object" || descriptor.kind !== "application-launch"
      || descriptor.enabled !== true || typeof descriptor.label !== "string"
      || typeof descriptor.control !== "string") {
    throw contentFailure("INVALID_APPLICATION_LAUNCH_BINDING");
  }
  const control = resolveNodeBinding(root, descriptor.binding);
  let candidates = launchActions(root)
    .filter(enabled)
    .map(candidate => ({ control: candidate, classification: classifyApplicationLaunch(candidate) }))
    .filter(candidate => candidate.classification.kind === "application-launch");
  let dialog = null;
  try { dialog = control.closest?.("[role='dialog'], [data-automation-id='applyAdventurePage']"); } catch { dialog = null; }
  if (dialog) candidates = candidates.filter(candidate => dialog.contains?.(candidate.control));
  candidates = collapseLaunchCopies(candidates);
  const current = classifyApplicationLaunch(control);
  if (candidates.length !== 1 || candidates[0].control !== control
      || current.kind !== "application-launch"
      || current.signals.join(" | ") !== descriptor.label
      || controlKind(control) !== descriptor.control || typeof control.click !== "function") {
    throw contentFailure("APPLICATION_LAUNCH_BINDING_CHANGED");
  }
  control.click();
  return Object.freeze({ activated: true, kind: "application-launch", binding: descriptor.binding });
}

function findSafeAdvance(root = globalThis.document) {
  const candidates = actions(root)
    .filter(enabled)
    .map(control => ({ control, classification: classifyAction(control) }))
    .filter(({ classification }) => classification.kind === "safe-next");
  if (candidates.length !== 1) return null;
  const [{ control, classification }] = candidates;
  const label = classification.signals.join(" | ");
  return Object.freeze({
    kind: "safe-next",
    label,
    control: controlKind(control),
    enabled: true,
    binding: createNodeBinding(control, root)
  });
}

function activateSafeAdvance(descriptor, root = globalThis.document) {
  if (!descriptor || typeof descriptor !== "object" || descriptor.kind !== "safe-next"
      || descriptor.enabled !== true || typeof descriptor.label !== "string"
      || typeof descriptor.control !== "string") {
    throw contentFailure("INVALID_SAFE_ACTION_BINDING");
  }
  const control = resolveNodeBinding(root, descriptor.binding);
  const candidates = actions(root)
    .filter(enabled)
    .map(candidate => ({ control: candidate, classification: classifyAction(candidate) }))
    .filter(candidate => candidate.classification.kind === "safe-next");
  const current = classifyAction(control);
  const currentLabel = current.signals.join(" | ");
  if (candidates.length !== 1 || candidates[0].control !== control
      || current.kind !== "safe-next" || currentLabel !== descriptor.label
      || controlKind(control) !== descriptor.control || typeof control.click !== "function") {
    throw contentFailure("SAFE_ACTION_BINDING_CHANGED");
  }
  control.click();
  return Object.freeze({
    activated: true,
    kind: "safe-next",
    binding: descriptor.binding
  });
}

function inspectFinalSubmit(root = globalThis.document) {
  let candidates = actions(root)
    .map(control => ({ control, classification: classifyAction(control) }))
    .filter(({ classification }) => classification.kind === "final-submit");
  // Greenhouse's embedded form keeps a top-of-page "Apply" jump button next to the real
  // "Submit application" submit. A plain non-submit Apply is not a second final action
  // when a submit-type one exists. (This only narrows what is reported; nothing is clicked.)
  const isSubmitType = control => String(control?.type ?? control?.getAttribute?.("type") ?? "").toLowerCase() === "submit";
  const plainApply = ({ control, classification }) => !isSubmitType(control)
    && classification.signals.every(signal => /^apply(?: now)?$/i.test(String(signal).trim()));
  if (candidates.some(({ control }) => isSubmitType(control)) && candidates.some(plainApply)) {
    candidates = candidates.filter(candidate => !plainApply(candidate));
  }
  // Workday repeats the posting's Apply link in a sticky header once the page is scrolled
  // (jobPostingStickyWrapper; SF Fed 2026-10-04). Links with the same label and the same
  // destination are one action: following either loads the same page and submits nothing.
  const linkKey = ({ control, classification }) => {
    if (String(control?.tagName ?? "").toUpperCase() !== "A") return null;
    const href = String(control?.href || control?.getAttribute?.("href") || "").trim();
    if (!href || href.startsWith("#") || /^javascript:/i.test(href)) return null;
    return `${classification.signals.join(" | ")}\n${href}`;
  };
  const seenLinks = new Set();
  candidates = candidates.filter(candidate => {
    const key = linkKey(candidate);
    if (key === null || !enabled(candidate.control)) return true;
    if (seenLinks.has(key)) return false;
    seenLinks.add(key);
    return true;
  });
  if (!candidates.length) return null;
  return Object.freeze({
    kind: "final-submit",
    present: true,
    count: candidates.length,
    enabledCount: candidates.filter(({ control }) => enabled(control)).length,
    labels: Object.freeze(candidates.map(({ classification }) => classification.signals.join(" | ")))
  });
}

Object.assign(api, {
  activateApplicationLaunch,
  activateSafeAdvance,
  classifyAdvanceLabel,
  classifyAction,
  findApplicationLaunch,
  launchCandidates,
  findSafeAdvance,
  inspectFinalSubmit
});

})(globalThis.InternshipApply ??= {});
