import { isUnambiguousJobPosting, normalizeAdapterSignal } from "./generic.js";

export const WORKDAY_ADAPTER = "workday";
export const WORKDAY_STAGES = Object.freeze([
  "account",
  "resume_import",
  "my_information",
  "my_experience",
  "application_questions",
  "voluntary_disclosures",
  "self_identify",
  "review"
]);

const STAGE_BY_PRIMARY_SIGNAL = new Map([
  ["job posting", "landing"],
  ["job description", "landing"],
  ["start your application", "launch_choice"],
  ["account", "account"],
  ["create account", "account"],
  ["create account sign in", "account"],
  ["sign in", "account"],
  ["log in", "account"],
  ["verify your email", "account"],
  ["verify email address", "account"],
  ["email verification", "account"],
  ["check your email", "account"],
  ["resume import", "resume_import"],
  ["upload resume", "resume_import"],
  ["autofill with a resume", "resume_import"],
  ["autofill with resume", "resume_import"],
  ["my information", "my_information"],
  ["my experience", "my_experience"],
  ["application questions", "application_questions"],
  ["voluntary disclosures", "voluntary_disclosures"],
  ["self identify", "self_identify"],
  ["self identification", "self_identify"],
  ["review", "review"],
  ["review application", "review"]
]);
const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const SAFE_AUTOMATION_ID = /^[A-Za-z0-9:_-]{1,256}$/;
const ROLES = new Set(["combobox", "listbox"]);

function workdayFailure(code) {
  const error = new Error(code);
  error.name = "WorkdayAdapterError";
  error.code = code;
  return error;
}

const CONTAINER_STAGES = new Map([
  ["apply flow loading page", "loading"],
  ["apply adventure page", "launch_choice"],
  ["apply flow auto fill page", "resume_import"],
  ["apply flow my info page", "my_information"],
  ["apply flow my exp page", "my_experience"],
  ["apply flow primary questions page", "application_questions"],
  ["apply flow secondary questions page", "application_questions"],
  ["apply flow voluntary disclosures page", "voluntary_disclosures"],
  ["apply flow self identification page", "self_identify"],
  // Intel's tenant names the same step applyFlowSelfIdentifyPage (2026-10-04).
  ["apply flow self identify page", "self_identify"],
  ["apply flow review page", "review"],
  ["sign in content", "account"]
]);

// Workday's progress bar lags the page by one navigation; the page container is current.
const DIALOG_CHOICE_IDS = ["autofill with resume", "apply manually", "use my last application"];

function containerStage(signals) {
  const ids = Array.isArray(signals.dataAutomationIds) ? signals.dataAutomationIds.map(normalizeAdapterSignal) : [];
  if (ids.includes("apply flow loading page")) return "loading";
  // Some tenants render the start dialog without its container id; its choice buttons are enough.
  if (DIALOG_CHOICE_IDS.some(id => ids.includes(id))) return "launch_choice";
  const stages = [...new Set(ids.map(id => CONTAINER_STAGES.get(id)).filter(Boolean))];
  if (stages.length === 1) return stages[0];
  // Two step containers at once is a transition (old step leaving, next arriving); the
  // progress bar still names the old step, so wait rather than trust it.
  if (stages.length > 1 && !stages.includes("account")) return "loading";
  // The apply-flow shell renders before its step content; treat the bare shell as loading.
  if (!stages.length && ids.includes("apply flow page")) return "loading";
  return null;
}

// A tenant's own posting container settles the landing question even when the careers
// site shows unrelated inputs (job search, cookie banner) that look like a form.
export function isWorkdayPostingPage(snapshot) {
  const ids = snapshot?.signals?.dataAutomationIds;
  const normalized = Array.isArray(ids) ? ids.map(normalizeAdapterSignal) : [];
  return normalized.includes("job posting page")
    && !normalized.some(id => id.startsWith("apply ") || DIALOG_CHOICE_IDS.includes(id));
}

export function detectWorkdayStage(snapshot) {
  const signals = snapshot?.signals;
  if (!signals || typeof signals !== "object" || Array.isArray(signals)) return "unknown";
  const fromContainer = containerStage(signals);
  if (fromContainer) return fromContainer;
  const active = normalizeAdapterSignal(signals.activeStep);
  if (active && STAGE_BY_PRIMARY_SIGNAL.has(active)) {
    const stage = STAGE_BY_PRIMARY_SIGNAL.get(active);
    return stage === "landing" && !isUnambiguousJobPosting(snapshot) && !isWorkdayPostingPage(snapshot) ? "unknown" : stage;
  }
  const heading = normalizeAdapterSignal(signals.heading);
  if (heading && STAGE_BY_PRIMARY_SIGNAL.has(heading)) {
    const stage = STAGE_BY_PRIMARY_SIGNAL.get(heading);
    return stage === "landing" && !isUnambiguousJobPosting(snapshot) && !isWorkdayPostingPage(snapshot) ? "unknown" : stage;
  }

  const ids = Array.isArray(signals.dataAutomationIds)
    ? signals.dataAutomationIds.map(normalizeAdapterSignal).filter(Boolean)
    : [];
  // Live Workday postings title the page with the role and may show a job-search box, so
  // the tenant's own posting container (with nothing applied over it) is the landing page.
  if (isWorkdayPostingPage(snapshot)) return "landing";
  const inferred = new Set();
  if (ids.some(value => /^(?:create account|sign in|login|email verification|verify email)$/.test(value))) inferred.add("account");
  if (ids.some(value => /^(?:resume upload|resume import|file upload input ref)$/.test(value))) inferred.add("resume_import");
  return inferred.size === 1 ? [...inferred][0] : "unknown";
}

function requiredText(value, code, limit = 512) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw workdayFailure(code);
  return value.trim().replace(/\s+/g, " ");
}

function normalizedPath(value) {
  if (!Array.isArray(value) || !value.length || value.length > 8) return null;
  const path = value.map(segment => typeof segment === "string" ? segment.trim().replace(/\s+/g, " ") : "");
  if (path.some(segment => !segment || segment.length > 256)) return null;
  return path;
}

function availablePaths(descriptor) {
  if (Array.isArray(descriptor?.optionPaths)) {
    const paths = descriptor.optionPaths.map(normalizedPath);
    if (paths.some(path => path === null)) throw workdayFailure("WORKDAY_CUSTOM_OPTION_AMBIGUOUS");
    return paths;
  }
  if (!Array.isArray(descriptor?.options)) throw workdayFailure("WORKDAY_CUSTOM_CONTROL_UNRESOLVED");
  const paths = descriptor.options.map(option => normalizedPath([option]));
  if (paths.some(path => path === null)) throw workdayFailure("WORKDAY_CUSTOM_OPTION_AMBIGUOUS");
  return paths;
}

function preferredPaths(preferred, hierarchical) {
  if (!Array.isArray(preferred) || !preferred.length) throw workdayFailure("WORKDAY_CUSTOM_OPTION_UNAVAILABLE");
  const paths = hierarchical
    ? preferred.map(value => Array.isArray(value) ? normalizedPath(value) : normalizedPath([value]))
    : preferred.map(option => normalizedPath([option]));
  if (paths.some(path => path === null)) throw workdayFailure("WORKDAY_CUSTOM_OPTION_UNAVAILABLE");
  return paths;
}

function pathKey(path) {
  return path.map(normalizeAdapterSignal).join("\u0000");
}

export function buildWorkdayCustomCommit(descriptor, preferred) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) {
    throw workdayFailure("WORKDAY_CUSTOM_CONTROL_UNRESOLVED");
  }
  const semanticKey = requiredText(descriptor.semanticKey, "WORKDAY_CUSTOM_CONTROL_UNRESOLVED", 128);
  if (!SAFE_KEY.test(semanticKey)) throw workdayFailure("WORKDAY_CUSTOM_CONTROL_UNRESOLVED");
  const role = normalizeAdapterSignal(descriptor.role);
  if (!ROLES.has(role)) throw workdayFailure("WORKDAY_CUSTOM_CONTROL_UNRESOLVED");
  const accessibleNames = [descriptor.label, descriptor.ariaLabel]
    .filter(value => typeof value === "string" && value.trim())
    .map(value => requiredText(value, "WORKDAY_CUSTOM_CONTROL_UNRESOLVED"));
  const normalizedNames = [...new Set(accessibleNames.map(normalizeAdapterSignal))];
  if (normalizedNames.length !== 1 || descriptor.locatorMatchCount !== 1) {
    throw workdayFailure("WORKDAY_CUSTOM_CONTROL_UNRESOLVED");
  }
  const dataAutomationId = requiredText(
    descriptor.dataAutomationId,
    "WORKDAY_CUSTOM_CONTROL_UNRESOLVED",
    256
  );
  if (!SAFE_AUTOMATION_ID.test(dataAutomationId)) throw workdayFailure("WORKDAY_CUSTOM_CONTROL_UNRESOLVED");

  const choices = availablePaths(descriptor);
  const hierarchical = Array.isArray(descriptor.optionPaths);
  const normalizedChoices = choices.map(path => ({ path, key: pathKey(path) }));
  const duplicateKeys = normalizedChoices
    .map(choice => choice.key)
    .filter((key, index, keys) => keys.indexOf(key) !== index);
  if (duplicateKeys.length) throw workdayFailure("WORKDAY_CUSTOM_OPTION_AMBIGUOUS");

  for (const wanted of preferredPaths(preferred, hierarchical)) {
    const matches = normalizedChoices.filter(choice => hierarchical && wanted.length === 1
      ? normalizeAdapterSignal(choice.path.at(-1)) === normalizeAdapterSignal(wanted[0])
      : choice.key === pathKey(wanted));
    if (matches.length > 1) throw workdayFailure("WORKDAY_CUSTOM_OPTION_AMBIGUOUS");
    if (matches.length === 1) {
      return Object.freeze({
        semanticKey,
        role,
        locator: Object.freeze({ accessibleName: accessibleNames[0], dataAutomationId }),
        optionPath: Object.freeze([...matches[0].path])
      });
    }
  }
  throw workdayFailure("WORKDAY_CUSTOM_OPTION_UNAVAILABLE");
}

export function verifyWorkdayCustomCommit(receipt, request) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)
      || !request || typeof request !== "object" || Array.isArray(request)) return false;
  if (receipt.committed !== true || receipt.verified !== true || receipt.semanticKey !== request.semanticKey
      || normalizeAdapterSignal(receipt.role) !== normalizeAdapterSignal(request.role)) return false;
  if (normalizeAdapterSignal(receipt.locator?.accessibleName) !== normalizeAdapterSignal(request.locator?.accessibleName)
      || receipt.locator?.dataAutomationId !== request.locator?.dataAutomationId) return false;
  const observed = normalizedPath(receipt.optionPath);
  const expected = normalizedPath(request.optionPath);
  return observed !== null && expected !== null && pathKey(observed) === pathKey(expected);
}
