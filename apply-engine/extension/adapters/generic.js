export const GENERIC_ADAPTER = "generic";

export function normalizeAdapterSignal(value) {
  if (typeof value !== "string") return "";
  return value
    .slice(0, 1024)
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z\d]+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizedPrimarySignals(snapshot) {
  const signals = snapshot?.signals;
  if (!signals || typeof signals !== "object" || Array.isArray(signals)) return [];
  return [signals.activeStep, signals.heading, signals.pageKind]
    .map(normalizeAdapterSignal)
    .filter(Boolean);
}

export function isUnambiguousJobPosting(snapshot) {
  const primary = normalizedPrimarySignals(snapshot);
  const pageKind = normalizeAdapterSignal(snapshot?.signals?.pageKind);
  return snapshot?.signals?.applicationForm === false && (
    /^(?:job posting|job description)$/.test(pageKind)
    || (primary.length > 0 && primary.every(value => /^(?:job posting|job description)$/.test(value)))
  );
}

export function detectGenericStage(snapshot) {
  const primary = new Set(normalizedPrimarySignals(snapshot));
  if (isUnambiguousJobPosting(snapshot)) return "landing";
  if ([...primary].some(value => /^(?:create account|sign in|log in|account|verify your email|verify email address|email verification|check your email)$/.test(value))) return "account";
  if ([...primary].some(value => /^(?:resume import|upload resume|autofill with a resume)$/.test(value))) return "resume_import";
  if ([...primary].some(value => /^(?:review|review application|application review)$/.test(value))) return "review";
  if (snapshot?.signals?.applicationForm === true || snapshot?.finalSubmit?.present === true) return "application";
  return "unknown";
}
