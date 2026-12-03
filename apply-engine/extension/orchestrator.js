import { detectAshbyStage } from "./adapters/ashby.js";
import { detectGenericStage, isUnambiguousJobPosting } from "./adapters/generic.js";
import { detectGreenhouseStage } from "./adapters/greenhouse.js";
import { detectLeverStage } from "./adapters/lever.js";
import { detectSmartRecruitersStage } from "./adapters/smartrecruiters.js";
import {
  buildWorkdayCustomCommit,
  isWorkdayPostingPage,
  detectWorkdayStage,
  verifyWorkdayCustomCommit,
  WORKDAY_STAGES
} from "./adapters/workday.js";

const HOSTS = Object.freeze([
  ["workday", "myworkdayjobs.com"],
  ["greenhouse", "boards.greenhouse.io"],
  ["greenhouse", "job-boards.greenhouse.io"],
  ["lever", "jobs.lever.co"],
  ["ashby", "jobs.ashbyhq.com"],
  ["smartrecruiters", "jobs.smartrecruiters.com"]
]);
const STAGE_DETECTORS = Object.freeze({
  workday: detectWorkdayStage,
  greenhouse: detectGreenhouseStage,
  lever: detectLeverStage,
  ashby: detectAshbyStage,
  smartrecruiters: detectSmartRecruitersStage,
  generic: detectGenericStage
});
const WORKDAY_STAGE_INDEX = new Map(WORKDAY_STAGES.map((stage, index) => [stage, index]));
const SHA256 = /^[a-f\d]{64}$/;
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const SEMANTIC_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const UNSAFE_KEY_PARTS = new Set(["__proto__", "prototype", "constructor"]);
const DEFAULT_MAX_ROUNDS = 48;
const DEFAULT_MAX_SAME_FINGERPRINT = 3;
const SAFE_ADVANCE_LABELS = new Set(["next", "continue", "save and continue"]);

function orchestrationFailure(code) {
  const error = new Error(code);
  error.name = "ApplicationOrchestrationError";
  error.code = code;
  return error;
}

function object(value, code) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw orchestrationFailure(code);
  return value;
}

function applicationUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw orchestrationFailure("INVALID_APPLICATION_URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    throw orchestrationFailure("INVALID_APPLICATION_URL");
  }
  return url;
}

function hostMatches(hostname, parent) {
  return hostname === parent || hostname.endsWith("." + parent);
}

export function detectAdapter(value, documentSignals = {}) {
  const url = applicationUrl(value);
  if (documentSignals?.dataAutomationId === true) return "workday";
  for (const [adapter, host] of HOSTS) {
    if (hostMatches(url.hostname.toLowerCase(), host)) return adapter;
  }
  return "generic";
}

export function detectStage(snapshot) {
  object(snapshot, "INVALID_PAGE_SNAPSHOT");
  const adapter = detectAdapter(snapshot.url, snapshot.signals);
  return STAGE_DETECTORS[adapter](snapshot);
}

function validateRun(run) {
  object(run, "INVALID_RUN");
  if (typeof run.runId !== "string" || !run.runId || run.runId.length > 256) {
    throw orchestrationFailure("INVALID_RUN");
  }
  if (!["edu", "personal"].includes(run.track)) throw orchestrationFailure("INVALID_RUN");
  if (typeof run.identityEmailSha256 !== "string" || !SHA256.test(run.identityEmailSha256)) {
    throw orchestrationFailure("INVALID_RUN");
  }
  const url = applicationUrl(run.url);
  if (typeof run.employerHost !== "string" || url.hostname.toLowerCase() !== run.employerHost.toLowerCase()) {
    throw orchestrationFailure("INVALID_RUN");
  }
  let applicationHost = url.hostname.toLowerCase();
  if (run.applicationHost !== undefined) {
    if (typeof run.applicationHost !== "string" || !/^[a-z0-9.-]+$/.test(run.applicationHost)) {
      throw orchestrationFailure("INVALID_RUN");
    }
    applicationHost = run.applicationHost.toLowerCase();
  }
  return Object.freeze({
    ...run,
    employerHost: url.hostname.toLowerCase(),
    applicationHost,
    url: url.href
  });
}

function validateDriver(driver) {
  object(driver, "INVALID_PAGE_DRIVER");
  for (const method of ["snapshot", "verifyIdentityContext", "preparePlan", "fill", "record", "advance", "readyForReview"]) {
    if (typeof driver[method] !== "function") throw orchestrationFailure("INVALID_PAGE_DRIVER");
  }
  return driver;
}

function validateSnapshot(snapshot, expectedHost) {
  object(snapshot, "INVALID_PAGE_SNAPSHOT");
  const url = applicationUrl(snapshot.url);
  if (url.hostname.toLowerCase() !== expectedHost) throw orchestrationFailure("PAGE_BINDING_LOST");
  if (typeof snapshot.fingerprint !== "string" || !SHA256.test(snapshot.fingerprint)) {
    throw orchestrationFailure("INVALID_PAGE_FINGERPRINT");
  }
  object(snapshot.signals, "INVALID_PAGE_SNAPSHOT");
  if (!OPAQUE_TOKEN.test(snapshot.documentEpoch)) throw orchestrationFailure("INVALID_PAGE_SNAPSHOT");
  return Object.freeze({ ...snapshot });
}

function assertDescriptorDocument(descriptor, snapshot, code) {
  if (!OPAQUE_TOKEN.test(descriptor?.binding?.documentEpoch)
      || descriptor.binding.documentEpoch !== snapshot.documentEpoch) {
    throw orchestrationFailure(code);
  }
}

function validateFillResult(result) {
  object(result, "INVALID_FILL_RESULT");
  object(result.counts, "INVALID_FILL_RESULT");
  const fail = reason => {
    const error = orchestrationFailure("INVALID_FILL_RESULT");
    const c = result.counts ?? {};
    error.detail = `${reason} scanned=${c.scanned} matched=${c.matched} filled=${c.filled} verified=${c.verified} mappings=${result.mappings?.length} attachments=${JSON.stringify((result.attachments ?? []).map(item => item?.semanticKey))}`;
    throw error;
  };
  for (const key of ["scanned", "matched", "filled", "verified"]) {
    if (!Number.isSafeInteger(result.counts[key]) || result.counts[key] < 0) fail(`count:${key}`);
  }
  for (const key of ["mappings", "residualRequired", "attachments", "validationMessages"]) {
    if (!Array.isArray(result[key])) fail(`array:${key}`);
  }
  if (result.customControls !== undefined && !Array.isArray(result.customControls)) fail("customControls");
  if (result.rescanRequired !== undefined && typeof result.rescanRequired !== "boolean") fail("rescanRequired");
  if (result.sectionsChanged !== undefined && typeof result.sectionsChanged !== "boolean") fail("sectionsChanged");
  if (result.validationMessages.some(item => !item || typeof item !== "object" || typeof item.hidden !== "boolean")) fail("validationMessages");
  if (result.counts.matched > result.counts.scanned) fail("matched>scanned");
  if (result.counts.filled > result.counts.matched) fail("filled>matched");
  if (result.counts.verified > result.counts.filled) fail("verified>filled");
  if (result.mappings.length !== result.counts.matched) fail("mappings!=matched");
  if (result.mappings.some(item => !item || typeof item !== "object" || typeof item.semanticKey !== "string" || !item.semanticKey)) fail("mapping:semanticKey");
  const attachmentKeys = result.attachments.map(item => item?.semanticKey);
  if (attachmentKeys.some(key => !["resume", "attachments.transcript"].includes(key))
      || new Set(attachmentKeys).size !== attachmentKeys.length
      || attachmentKeys.some(key => !result.mappings.some(mapping => mapping.semanticKey === key))) fail("attachments");
  return result;
}

function validatePlan(plan, run) {
  object(plan, "INVALID_APPLICATION_PLAN");
  const resume = plan.resume;
  const resumePath = typeof resume?.path === "string" ? resume.path : "";
  const resumeLabel = typeof resume?.label === "string" ? resume.label : "";
  const pathBasename = resumePath.split("/").at(-1);
  if (plan.track !== run.track
      || plan.identityEmailSha256 !== run.identityEmailSha256
      || !plan.answers || typeof plan.answers !== "object" || Array.isArray(plan.answers)
      || plan.answers?.identity?.track !== run.track
      || !resume || typeof resume !== "object" || Array.isArray(resume)
      || !resumePath.startsWith("/") || /[\u0000-\u001f\u007f]/.test(resumePath)
      || !resumeLabel || pathBasename !== resumeLabel || /[\\/\u0000-\u001f\u007f]/.test(resumeLabel)
      || !SHA256.test(resume.sha256)
      || !Number.isSafeInteger(resume.sizeBytes) || resume.sizeBytes <= 0
      || resume.pageCount !== 1
      || ![2027, 2028].includes(resume.graduationYear)
      || own(resume, "year")
      || resume.identity?.track !== run.track
      || resume.identity?.emailSha256 !== run.identityEmailSha256) {
    throw orchestrationFailure("INVALID_APPLICATION_PLAN");
  }
  return plan;
}

function identityReceiptMatches(receipt, run, allowedModes, applicationHost, snapshot) {
  return receipt?.verified === true
    && allowedModes.includes(receipt.mode)
    && receipt.track === run.track
    && receipt.employerHost === run.employerHost
    && receipt.applicationHost === applicationHost
    && receipt.fingerprint === snapshot.fingerprint
    && receipt.documentEpoch === snapshot.documentEpoch
    && receipt.emailSha256 === run.identityEmailSha256;
}

function expectedAttachment(plan, semanticKey) {
  const expected = semanticKey === "resume"
    ? plan?.resume
    : semanticKey === "attachments.transcript"
      ? plan?.transcript
      : null;
  const kind = semanticKey === "resume" ? "resume" : "transcript";
  if (!expected || typeof expected !== "object" || Array.isArray(expected)
      || typeof expected.label !== "string" || !expected.label
      || expected.label.length > 1024 || /[\\/\u0000-\u001f\u007f]/.test(expected.label)
      || typeof expected.sha256 !== "string" || !SHA256.test(expected.sha256)
      || !Number.isSafeInteger(expected.sizeBytes) || expected.sizeBytes <= 0) {
    throw orchestrationFailure("ATTACHMENT_PLAN_UNAVAILABLE");
  }
  return Object.freeze({ kind, basename: expected.label, sha256: expected.sha256, sizeBytes: expected.sizeBytes });
}

function validateEnrichedAttachment(original, enriched) {
  for (const key of [
    "semanticKey", "controlType", "label", "ariaLabel", "question", "name", "id",
    "accept", "multiple", "required"
  ]) {
    if (enriched?.[key] !== original?.[key]) throw orchestrationFailure("FILE_BINDING_UNRESOLVED");
  }
  const before = original?.binding;
  const after = enriched?.binding;
  if (!before || !after
      || after.documentEpoch !== before.documentEpoch
      || after.nodeToken !== before.nodeToken
      || !Number.isSafeInteger(after.tabId) || after.tabId <= 0
      || !Number.isSafeInteger(after.backendNodeId) || after.backendNodeId <= 0
      || after.frameKind !== "top"
      || typeof after.frameId !== "string" || !after.frameId
      || after.sessionId !== null) {
    throw orchestrationFailure("FILE_BINDING_UNRESOLVED");
  }
  return enriched;
}

function attachmentReceiptMatches(receipt, expected) {
  return receipt?.verified === true
    && receipt.kind === expected.kind
    && receipt.basename === expected.basename
    && receipt.sha256 === expected.sha256
    && receipt.sizeBytes === expected.sizeBytes
    && receipt.count === 1;
}

function exceptionResult(context, code, detail) {
  return Object.freeze({
    state: "exception",
    exception: code,
    ...(detail ? { detail: String(detail).slice(0, 900) } : {}),
    uncertain: context.uncertain === true,
    adapter: context.adapter ?? null,
    stage: context.stage ?? "unknown",
    rounds: context.rounds,
    rescans: context.rescans,
    readbacks: Object.freeze([...context.readbacks]),
    attachments: Object.freeze([...context.attachments])
  });
}

function compactPageSummary(context, result, extra = {}) {
  const visibleValidationCount = result.validationMessages.filter(item => item.hidden === false).length;
  return Object.freeze({
    adapter: context.adapter,
    stage: context.stage,
    fingerprint: context.fingerprint,
    counts: Object.freeze({ ...result.counts }),
    residualCount: result.residualRequired.length,
    validationCount: visibleValidationCount,
    hiddenValidationCount: result.validationMessages.length - visibleValidationCount,
    attachmentCount: result.attachments.length,
    finalSubmitPresent: result.finalSubmit?.present === true,
    ...extra
  });
}

function customIdentity(control) {
  return [control?.label ?? "", control?.role ?? control?.kind ?? ""].join("\u0000");
}

function own(value, key) {
  return value !== null && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, key);
}

function semanticValue(root, semanticKey) {
  if (typeof semanticKey !== "string" || !SEMANTIC_KEY.test(semanticKey)) {
    throw orchestrationFailure("CUSTOM_CONTROL_ANSWER_UNRESOLVED");
  }
  let value = root;
  for (const part of semanticKey.split(".")) {
    if (UNSAFE_KEY_PARTS.has(part)) {
      throw orchestrationFailure("CUSTOM_CONTROL_ANSWER_UNRESOLVED");
    }
    if (!own(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

function customChoice(value) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.trim() && value.length <= 8192) return value;
  return null;
}

function plannedCustomPreferences(plan, semanticKey) {
  if (typeof semanticKey !== "string" || !SEMANTIC_KEY.test(semanticKey)
      || semanticKey.split(".").some(part => UNSAFE_KEY_PARTS.has(part))) {
    throw orchestrationFailure("CUSTOM_CONTROL_ANSWER_UNRESOLVED");
  }
  const resolved = own(plan?.resolved, semanticKey) ? plan.resolved[semanticKey] : undefined;
  const answer = resolved ?? semanticValue(plan?.answers, semanticKey);
  const direct = customChoice(answer);
  if (direct !== null) return [direct];
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
    throw orchestrationFailure("CUSTOM_CONTROL_ANSWER_UNRESOLVED");
  }
  if (own(answer, "value")) {
    const value = customChoice(answer.value);
    if (value !== null) return [value];
  }
  if (Array.isArray(answer.options) && answer.options.length > 0 && answer.options.length <= 32) {
    const options = answer.options.map(customChoice);
    if (options.every(value => value !== null)) return options;
  }
  throw orchestrationFailure("CUSTOM_CONTROL_ANSWER_UNRESOLVED");
}

function unresolvedRequired(result, customControls) {
  const verifiedCustom = new Set(
    customControls.filter(control => control?.verified === true).map(customIdentity)
  );
  return result.residualRequired.filter(item => {
    if (item?.reason !== "unsupported-control") return true;
    return !verifiedCustom.has(customIdentity({ label: item.label, kind: item.kind }));
  });
}

// A step is done when nothing required is missing, the site shows no visible error, the
// files are proven and custom controls committed. Optional fields that could not be
// answered do not hold the step (required ones already surface as residuals).
function fillIsGreen(result, requiredResiduals, attachmentGreen, customGreen) {
  return requiredResiduals.length === 0
    && result.validationMessages.every(item => item.hidden === true)
    // Every value the run wrote must read back; a matched optional field it could not
    // answer is not a failure.
    && result.counts.verified === result.counts.filled
    && attachmentGreen
    && customGreen;
}

function finalDescriptor(value) {
  if (!value || typeof value !== "object" || value.kind !== "final-submit" || value.present !== true
      || !Number.isSafeInteger(value.count) || value.count < 1
      || !Number.isSafeInteger(value.enabledCount) || value.enabledCount < 0
      || value.enabledCount > value.count) return null;
  return value;
}

function safeDescriptor(value) {
  if (!value || typeof value !== "object" || value.kind !== "safe-next"
      || value.enabled !== true || typeof value.label !== "string" || !value.label.trim()
      || !OPAQUE_TOKEN.test(value.binding?.documentEpoch)
      || !OPAQUE_TOKEN.test(value.binding?.nodeToken)) return null;
  const signals = actionSegments(value.label);
  const normalized = signals.join(" ");
  if (/\b(?:submit|apply|finish)\b/.test(normalized)
      || /\b(?:send|complete) application\b/.test(normalized)) return null;
  if (!signals.length || !signals.every(signal => SAFE_ADVANCE_LABELS.has(signal))) return null;
  return value;
}

function actionSegments(label) {
  if (typeof label !== "string" || label.length > 1024) return [];
  const segments = label.split("|").map(value => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
  return segments.length <= 5 && segments.every(Boolean) ? segments : [];
}

const LAUNCH_LABELS = Object.freeze({
  landing: ["apply", "apply now", "start application", "begin application", "continue application", "resume application", "apply for this job", "apply for this position", "apply to this job"],
  launch_choice: ["autofill with resume"]
});

function launchDescriptor(value, stage) {
  if (!value || typeof value !== "object" || value.kind !== "application-launch"
      || value.enabled !== true || typeof value.label !== "string" || !value.label.trim()
      || !OPAQUE_TOKEN.test(value.binding?.documentEpoch)
      || !OPAQUE_TOKEN.test(value.binding?.nodeToken)) return null;
  const signals = actionSegments(value.label);
  if (!signals.length || !signals.every(signal => LAUNCH_LABELS[stage].includes(signal))) return null;
  return value;
}

async function safeRecord(driver, summary, run) {
  const boundSummary = Object.freeze({ ...summary, runId: run.runId, track: run.track });
  const receipt = await driver.record(boundSummary);
  if (receipt?.recorded !== true
      || receipt.runId !== run.runId
      || receipt.track !== run.track
      || receipt.fingerprint !== summary.fingerprint
      || receipt.stage !== summary.stage) {
    throw orchestrationFailure("PAGE_RECORD_FAILED");
  }
}

export async function runUntilReview(inputRun, inputDriver, options = {}) {
  const run = validateRun(inputRun);
  const checkedDriver = validateDriver(inputDriver);
  // Remember the last driver call so a thrown code says where it came from.
  let lastCall = "";
  // The real driver is frozen (a Proxy may not rewrap its methods), so wrap into a new object.
  const driver = {};
  for (const key of Object.keys(checkedDriver)) {
    const value = checkedDriver[key];
    driver[key] = typeof value === "function" ? (...args) => { lastCall = key; return value.apply(checkedDriver, args); } : value;
  }
  const record = summary => safeRecord(driver, summary, run);
  const maxRounds = Number.isSafeInteger(options.maxRounds) && options.maxRounds > 0
    ? Math.min(options.maxRounds, 128)
    : DEFAULT_MAX_ROUNDS;
  const stallPollMs = Number.isSafeInteger(options.stallPollMs) && options.stallPollMs >= 0 ? options.stallPollMs : 1000;
  const maxSameFingerprint = Number.isSafeInteger(options.maxSameFingerprint) && options.maxSameFingerprint > 0
    ? Math.min(options.maxSameFingerprint, 8)
    : DEFAULT_MAX_SAME_FINGERPRINT;
  const context = {
    adapter: null,
    stage: "unknown",
    fingerprint: null,
    rounds: 0,
    rescans: 0,
    readbacks: [],
    attachments: []
  };
  let currentHost = run.applicationHost;
  const repeated = new Map();
  const attachmentReceipts = new Map();
  let plan;
  let highestWorkdayStage = -1;
  let accountPrepared = false;
  let identityContextVerified = false;
  let parsedProfileVerified = false;
  let profileBinding = null;
  let resumeAttached = false;
  let applicationLaunched = currentHost !== run.employerHost;
  let launchChoiceMade = false;
  let launchWaits = 0;
  let stageWaits = 0;
  let loadingWaits = 0;
  let siteErrorReloads = 0;
  let stalledWaits = 0;
  let resumeRechecks = 0;
  let staleRetries = 0;
  let movingPageRetries = 0;
  const fillRescans = new Map();
  const sectionRescans = new Map();
  // Why each extra pass happened (site tag + stage), so a round-limit stop explains itself.
  const trail = [];
  const rescan = tag => {
    context.rescans += 1;
    trail.push(`${context.stage ?? "?"}:${tag}`);
    if (trail.length > 16) trail.shift();
  };
  let humanWaits = 0;
  let advanceRetries = 0;
  const askedQuestions = new Set();

  async function verifyExisting(expected, snapshot, descriptor) {
    if (typeof driver.verifyExistingAttachment !== "function") return false;
    const receipt = await driver.verifyExistingAttachment(expected, { run, snapshot, plan, descriptor });
    return attachmentReceiptMatches(receipt, expected) && receipt.runId === run.runId && receipt.track === run.track
      && receipt.fingerprint === snapshot.fingerprint && receipt.documentEpoch === snapshot.documentEpoch
      && (!descriptor || receipt.nodeToken === descriptor.binding.nodeToken);
  }

  try {
    while (context.rounds < maxRounds) {
      context.rounds += 1;
      let snapshot = validateSnapshot(
        await driver.snapshot({ run, round: context.rounds, currentHost }),
        currentHost
      );
      if (snapshot.signals.captcha === true) {
        if (typeof driver.awaitHuman !== "function" || humanWaits >= 3) return exceptionResult(context, "CAPTCHA_REQUIRED");
        humanWaits += 1;
        const receipt = await driver.awaitHuman({ run, snapshot, reason: "CAPTCHA_REQUIRED" });
        if (receipt?.resolved !== true) return exceptionResult(context, "CAPTCHA_REQUIRED");
        rescan("r468");
        continue;
      }
      if (snapshot.signals.siteError === true) {
        // "Something went wrong, please refresh": do exactly that, twice at most.
        if (typeof driver.reloadPage !== "function" || siteErrorReloads >= 2) {
          return exceptionResult(context, "SITE_ERROR_PAGE", `reloads=${siteErrorReloads}`);
        }
        siteErrorReloads += 1;
        await driver.reloadPage({ run, snapshot });
        rescan("r478");
        continue;
      }
      context.adapter = detectAdapter(snapshot.url, snapshot.signals);
      context.stage = STAGE_DETECTORS[context.adapter](snapshot);
      context.fingerprint = snapshot.fingerprint;
      identityContextVerified = false;
      if (context.stage === "loading" && loadingWaits < 60) {
        // Workday shows a loading container between steps (resume parsing after "Autofill with
        // Resume" alone runs 5-20 s). Wait up to a minute; these polls do not spend rounds.
        loadingWaits += 1;
        context.rounds -= 1;
        await new Promise(resolve => setTimeout(resolve, 1000));
        rescan("r491");
        continue;
      }
      if (context.stage === "loading") {
        return exceptionResult(context, "STAGE_UNRESOLVED", `adapter=${context.adapter} loading for ${loadingWaits}s`);
      }
      if (context.stage === "unknown" && context.adapter === "workday" && stageWaits < 10) {
        // A Workday page can be caught between steps; look again before giving up.
        stageWaits += 1;
        await new Promise(resolve => setTimeout(resolve, 1000));
        rescan("r501");
        continue;
      }
      if (context.stage === "unknown") {
        const ids = (snapshot.signals?.dataAutomationIds ?? []).filter(id => /apply|flow|page|content|section|posting|sign/i.test(id)).slice(0, 12);
        return exceptionResult(context, "STAGE_UNRESOLVED",
          `adapter=${context.adapter} heading=${snapshot.signals?.heading ?? ""} step=${snapshot.signals?.activeStep ?? ""} form=${snapshot.signals?.applicationForm} ids=${JSON.stringify(ids)} waits=${stageWaits}`);
      }

      const repeatKey = [currentHost, context.adapter, context.stage, snapshot.fingerprint].join(":");
      const repeatCount = (repeated.get(repeatKey) ?? 0) + 1;
      repeated.set(repeatKey, repeatCount);
      if (repeatCount > maxSameFingerprint) return exceptionResult(context, "PAGE_REPEAT_LIMIT");

      if (context.adapter === "workday" && WORKDAY_STAGE_INDEX.has(context.stage)) {
        const index = WORKDAY_STAGE_INDEX.get(context.stage);
        if (index < highestWorkdayStage) return exceptionResult(context, "WORKDAY_STAGE_REGRESSION");
        highestWorkdayStage = Math.max(highestWorkdayStage, index);
      }


      // A company careers page fronting a Greenhouse job (gh_jid in its URL) opens the
      // standard Greenhouse form for that job id instead of the company's custom page.
      if (!applicationLaunched && context.adapter === "generic" && typeof driver.openEmbeddedApplication === "function") {
        let ghJid = null;
        try { ghJid = new URL(snapshot.url).searchParams.get("gh_jid"); } catch { ghJid = null; }
        if (ghJid && /^\d{4,20}$/.test(ghJid)) {
          const opened = await driver.openEmbeddedApplication(`https://boards.greenhouse.io/embed/job_app?token=${ghJid}`, { run, snapshot });
          let destination;
          try { destination = applicationUrl(opened?.destinationUrl); } catch { return exceptionResult(context, "APPLICATION_LAUNCH_FAILED"); }
          if (opened?.opened !== true || detectAdapter(destination.href, {}) !== "greenhouse") return exceptionResult(context, "APPLICATION_LAUNCH_FAILED");
          applicationLaunched = true;
          currentHost = destination.hostname.toLowerCase();
          rescan("greenhouse-embed");
          continue;
        }
      }

      if (context.stage === "landing" || context.stage === "launch_choice") {
        // Workday's "Start Your Application" dialog is a second, one-time launch
        // step that opens over the posting after Apply.
        const choosing = context.stage === "launch_choice";
        // When it can't safely pick the Apply button, hand that one click to the user instead
        // of ending the run: wait for them to click it, then carry on from the opened page.
        const handOffLaunch = async detail => {
          if (choosing || applicationLaunched || typeof driver.awaitHuman !== "function" || humanWaits >= 3) {
            return exceptionResult(context, "APPLICATION_LAUNCH_UNRESOLVED", detail);
          }
          humanWaits += 1;
          const receipt = await driver.awaitHuman({ run, snapshot, reason: "LAUNCH_NEEDS_CLICK" });
          if (receipt?.resolved !== true) {
            const why = receipt?.movedHost ? `handoff=opened-on ${receipt.movedHost}` : "handoff=no-click";
            return exceptionResult(context, "APPLICATION_LAUNCH_UNRESOLVED", [detail, why].filter(Boolean).join(" "));
          }
          applicationLaunched = true;
          rescan("launch-handoff");
          return null;
        };
        if (!choosing && !isUnambiguousJobPosting(snapshot)
            && !(context.adapter === "workday" && isWorkdayPostingPage(snapshot))) {
          const stop = await handOffLaunch(`stage=${context.stage} not-a-posting heading=${snapshot.signals?.heading ?? ""}`);
          if (stop) return stop;
          continue;
        }
        if ((choosing ? launchChoiceMade : applicationLaunched) || typeof driver.launchApplication !== "function") {
          return exceptionResult(context, "APPLICATION_LAUNCH_UNAVAILABLE");
        }
        const action = launchDescriptor(snapshot.applicationLaunch, context.stage);
        if (!action && choosing && launchWaits < 4) {
          // The start dialog animates in; give it a moment before judging its buttons.
          launchWaits += 1;
          await new Promise(resolve => setTimeout(resolve, 600));
          rescan("r536");
          repeated.delete(repeatKey);
          continue;
        }
        if (!action) {
          const stop = await handOffLaunch(`stage=${context.stage} waits=${launchWaits} launch=${snapshot.applicationLaunch?.label ?? "none"} candidates=${JSON.stringify(snapshot.launchCandidates ?? [])} heading=${snapshot.signals?.heading ?? ""}`);
          if (stop) return stop;
          continue;
        }
        assertDescriptorDocument(action, snapshot, "ACTION_DOCUMENT_MISMATCH");
        // The start dialog's other choices ("Apply Manually") read as submit-shaped buttons;
        // they cannot submit anything, so the final-submit guard applies to postings only.
        if (!choosing && snapshot.finalSubmit && (!finalDescriptor(snapshot.finalSubmit)
            || snapshot.finalSubmit.count !== 1 || snapshot.finalSubmit.enabledCount !== 1
            || !Array.isArray(snapshot.finalSubmit.labels)
            || snapshot.finalSubmit.labels.length !== 1
            || snapshot.finalSubmit.labels[0] !== action.label)) {
          const stop = await handOffLaunch(`stage=${context.stage} launch=${action.label} finalSubmit=${JSON.stringify(snapshot.finalSubmit)}`);
          if (stop) return stop;
          continue;
        }
        const receipt = await driver.launchApplication(action, { run, snapshot, currentHost });
        let destination;
        try { destination = applicationUrl(receipt?.destinationUrl); }
        catch { return exceptionResult(context, "APPLICATION_LAUNCH_FAILED"); }
        const destinationHost = destination.hostname.toLowerCase();
        const supportedDestination = detectAdapter(destination.href, {}) !== "generic";
        if (receipt?.launched !== true
            || receipt?.bindingVerified !== true
            || receipt?.fromFingerprint !== snapshot.fingerprint
            || receipt?.fromHost !== currentHost
            || receipt?.documentEpoch !== action.binding.documentEpoch
            || receipt?.nodeToken !== action.binding.nodeToken
            || (!supportedDestination && destinationHost !== currentHost)) {
          return exceptionResult(context, "APPLICATION_LAUNCH_FAILED");
        }
        applicationLaunched = true;
        if (choosing) launchChoiceMade = true;
        currentHost = destinationHost;
        rescan("r573");
        continue;
      }

      if (context.stage === "account") {
        if (typeof driver.prepareAccount !== "function") return exceptionResult(context, "ACCOUNT_DRIVER_UNAVAILABLE");
        if (accountPrepared) return exceptionResult(context, "ACCOUNT_STAGE_STALLED");
        const receipt = await driver.prepareAccount({ run, snapshot });
        if (!identityReceiptMatches(receipt, run, ["created", "authenticated"], currentHost, snapshot)) {
          return exceptionResult(context, "ACCOUNT_NOT_VERIFIED");
        }
        accountPrepared = true;
        identityContextVerified = true;
        rescan("r586");
        continue;
      }

      if (!identityContextVerified) {
        let receipt;
        try {
          receipt = await driver.verifyIdentityContext({ run, snapshot });
        } catch (error) {
          // Same as a fill: the step re-rendered between snapshot and check. Look again.
          if (error?.code === "PAGE_BINDING_LOST" && movingPageRetries < 12) {
            movingPageRetries += 1;
            context.rounds -= 1;
            await new Promise(resolve => setTimeout(resolve, stallPollMs));
            rescan("identity-moving");
            continue;
          }
          throw error;
        }
        if (!identityReceiptMatches(receipt, run, ["guest", "authenticated"], currentHost, snapshot)) {
          return exceptionResult(context, "ACCOUNT_NOT_VERIFIED");
        }
        identityContextVerified = true;
      }

      if (!plan) {
        plan = validatePlan(
          await driver.preparePlan({
            run,
            snapshot,
            accountReady: accountPrepared || context.stage !== "account"
          }),
          run
        );
      }
      if (context.stage === "my_experience" || context.stage === "review") {
        if (await verifyExisting(expectedAttachment(plan, "resume"), snapshot)) {
          resumeAttached = true;
        } else if (resumeAttached && resumeRechecks < 5) {
          // Right after Continue the old step's container can linger while its upload list is
          // already gone; look again before calling the resume missing.
          resumeRechecks += 1;
          context.rounds -= 1;
          await new Promise(resolve => setTimeout(resolve, stallPollMs));
          rescan("resume-recheck");
          repeated.delete(repeatKey);
          continue;
        } else if (context.stage === "review") {
          return exceptionResult(context, "RESUME_NOT_VERIFIED", `site=1 stage=${context.stage} attached=${resumeAttached} trail=${trail.slice(-6).join(",")}`);
        }
        // My Experience still listing an earlier run's file (HP kept GTM.pdf after this run's
        // upload on Autofill with Resume): fall through to the fill, which removes the stale
        // resume and uploads this run's. Review still demands this run's proof.
      }
      // A continued application reaches My Experience without this run's upload: the fill
      // replaces the earlier file there, and Review still requires this run's proof.
      let filled;
      try {
        filled = await driver.fill({ run, snapshot, plan, adapter: context.adapter, stage: context.stage });
      } catch (error) {
        // A step that is still rendering changes between the snapshot and the fill. Same host:
        // take a fresh snapshot and fill again (fills are idempotent read-back writes).
        if (error?.code === "PAGE_BINDING_LOST" && movingPageRetries < 12) {
          movingPageRetries += 1;
          context.rounds -= 1;
          await new Promise(resolve => setTimeout(resolve, stallPollMs));
          rescan("r624");
          repeated.delete(repeatKey);
          continue;
        }
        throw error;
      }
      if ((!filled || typeof filled !== "object" || !filled.counts) && movingPageRetries < 12) {
        // The content call returned nothing: the step re-rendered under it. Look again.
        movingPageRetries += 1;
        context.rounds -= 1;
        await new Promise(resolve => setTimeout(resolve, stallPollMs));
        rescan("r635");
        repeated.delete(repeatKey);
        continue;
      }
      const result = validateFillResult(filled);
      // Filling changes the page, so the driver asks for a rescan after most fills. That
      // converges: after a few passes on one step, judge the page by the latest result.
      const stepKey = `${currentHost}:${context.stage}`;
      // Adding or removing a work/education row takes one pass per row (six resume rows on a
      // fresh Workday application: Salesforce, 3M). Those passes have their own budget, so a
      // long history converges in one run instead of exhausting the generic rescan cap.
      if (result.sectionsChanged === true) {
        const sectionPasses = (sectionRescans.get(stepKey) ?? 0) + 1;
        sectionRescans.set(stepKey, sectionPasses);
        if (sectionPasses <= 16) {
          rescan("sections");
          repeated.delete(repeatKey);
          continue;
        }
      }
      fillRescans.set(stepKey, (fillRescans.get(stepKey) ?? 0) + (result.rescanRequired === true ? 1 : 0));
      if (result.rescanRequired === true && fillRescans.get(stepKey) > 4 && result.pageAfter
          && result.pageAfter.url === snapshot.url && result.pageAfter.documentEpoch === snapshot.documentEpoch) {
        // Converged: judge, record and advance against the page as the fill left it.
        snapshot = Object.freeze({ ...snapshot, fingerprint: result.pageAfter.fingerprint });
      }
      if (result.rescanRequired === true && fillRescans.get(stepKey) <= 4) {
        rescan("r641");
        repeated.delete(repeatKey);
        continue;
      }
      // Reject stale descriptors before any custom commit, file enrichment, or
      // navigation can consume a result from a different approved document.
      for (const descriptor of result.attachments) {
        assertDescriptorDocument(descriptor, snapshot, "FILE_DOCUMENT_MISMATCH");
      }
      if (result.safeAdvance) assertDescriptorDocument(result.safeAdvance, snapshot, "ACTION_DOCUMENT_MISMATCH");
      const customControls = result.customControls ?? [];
      const customChecks = customControls.map(control => {
        if (context.adapter !== "workday") return { control, request: null, verified: false };
        const request = buildWorkdayCustomCommit(
          control,
          plannedCustomPreferences(plan, control?.semanticKey)
        );
        return {
          control,
          request,
          verified: control?.verified === true && verifyWorkdayCustomCommit(control.receipt, request)
        };
      });
      const invalidVerifiedClaim = customChecks.find(check => check.control?.verified === true && !check.verified);
      if (invalidVerifiedClaim) {
        await record(compactPageSummary(context, result));
        return exceptionResult(context, "CUSTOM_CONTROL_READBACK_INVALID");
      }
      const pendingCustom = customChecks.find(check => !check.verified);
      if (pendingCustom) {
        if (context.adapter !== "workday" || typeof driver.commitCustom !== "function") {
          await record(compactPageSummary(context, result));
          return exceptionResult(context, "CUSTOM_CONTROL_UNRESOLVED");
        }
        const request = pendingCustom.request;
        const receipt = await driver.commitCustom(request, { run, snapshot, plan });
        const verified = verifyWorkdayCustomCommit(receipt, request);
        context.readbacks.push(Object.freeze({ semanticKey: request.semanticKey, verified }));
        await record(compactPageSummary(context, result, { customCommitVerified: verified }));
        if (!verified) return exceptionResult(context, "CUSTOM_CONTROL_READBACK_FAILED");
        rescan("r681");
        continue;
      }

      let attachmentGreen = true;
      let attachmentChanged = false;
      for (const descriptor of result.attachments) {
        assertDescriptorDocument(descriptor, snapshot, "FILE_DOCUMENT_MISMATCH");
        const expected = expectedAttachment(plan, descriptor.semanticKey);
        const receiptKey = [
          currentHost,
          descriptor.semanticKey,
          descriptor.binding?.documentEpoch ?? "",
          descriptor.binding?.nodeToken ?? "",
          expected.sha256
        ].join(":");
        if (attachmentReceipts.get(receiptKey)?.verified === true) {
          if (!await verifyExisting(expected, snapshot, descriptor)) {
            attachmentGreen = false;
            break;
          }
          continue;
        }
        if (typeof driver.enrichFileBinding !== "function" || typeof driver.attach !== "function") {
          attachmentGreen = false;
          break;
        }
        const enriched = validateEnrichedAttachment(
          descriptor,
          object(
            await driver.enrichFileBinding(descriptor, { run, snapshot }),
            "FILE_BINDING_UNRESOLVED"
          )
        );
        assertDescriptorDocument(enriched, snapshot, "FILE_DOCUMENT_MISMATCH");
        const receipt = await driver.attach(enriched, {
          run,
          snapshot,
          plan,
          operationId: [
            "attachment",
            descriptor.semanticKey,
            snapshot.fingerprint,
            descriptor.binding.nodeToken
          ].join(":")
        });
        const verified = attachmentReceiptMatches(receipt, expected);
        const publicReceipt = Object.freeze({ semanticKey: descriptor.semanticKey, verified });
        attachmentReceipts.set(receiptKey, publicReceipt);
        context.attachments.push(publicReceipt);
        if (verified && descriptor.semanticKey === "resume") { resumeAttached = true; resumeRechecks = 0; }
        if (verified) plan = Object.freeze({ ...plan, attachedThisRun: Object.freeze({ ...(plan.attachedThisRun ?? {}), [descriptor.semanticKey]: true }) });
        if (!verified) {
          attachmentGreen = false;
          break;
        }
        attachmentChanged = true;
        break;
      }
      if (attachmentChanged) {
        profileBinding = null;
        parsedProfileVerified = false;
        rescan("r742");
        repeated.delete(repeatKey);
        continue;
      }

      const currentProfileBinding = [currentHost, snapshot.documentEpoch, snapshot.fingerprint, plan.resume.sha256].join(":");
      // With a structured resume the section filler owns work history and education, so the
      // parser-comparison gate is replaced by the section readbacks (reported as residuals).
      if (plan?.resume?.structured && typeof plan.resume.structured === "object") {
        parsedProfileVerified = true;
        profileBinding = currentProfileBinding;
      }
      if (context.adapter === "workday" && ["my_experience", "review"].includes(context.stage)
          && resumeAttached && profileBinding !== currentProfileBinding) {
        const profile = plan?.resume?.resumeProfile ?? plan?.resumeProfile;
        if (!profile || typeof driver.compareParsedProfile !== "function") {
          await record(compactPageSummary(context, result));
          return exceptionResult(context, "PARSED_PROFILE_UNVERIFIED");
        }
        const receipt = await driver.compareParsedProfile(profile, { run, snapshot, resume: plan.resume });
        parsedProfileVerified = receipt?.verified === true
          && receipt?.resumeSha256 === plan.resume.sha256
          && receipt?.fingerprint === snapshot.fingerprint
          && receipt?.diff?.missing === 0
          && receipt?.diff?.conflicting === 0
          && receipt?.diff?.extra === 0;
        context.readbacks.push(Object.freeze({
          semanticKey: "resume.parsedProfile",
          verified: parsedProfileVerified
        }));
        if (!parsedProfileVerified) {
          await record(compactPageSummary(context, result));
          return exceptionResult(context, "PARSED_PROFILE_MISMATCH");
        }
        if (receipt.mutated !== true) profileBinding = currentProfileBinding;
        rescan("r777");
        continue;
      }

      const verifiedCustomControls = customChecks
        .filter(check => check.verified)
        .map(check => ({ ...check.control, verified: true }));
      const requiredResiduals = unresolvedRequired(result, verifiedCustomControls);
      const customGreen = customChecks.every(check => check.verified);
      const green = fillIsGreen(result, requiredResiduals, attachmentGreen, customGreen);
      // Questions no recorded answer covers get one cheap-model pass per page; accepted
      // proposals become employer-scoped recorded answers and the page is scanned again.
      const unknown = requiredResiduals.filter(item => item.reason === "unmapped-required" && typeof item.question === "string" && item.question);
      const askKey = `${snapshot.fingerprint}:${unknown.map(item => item.question).join("|")}`;
      if (!green && unknown.length && typeof driver.resolveQuestions === "function" && !askedQuestions.has(askKey)) {
        askedQuestions.add(askKey);
        const resolved = await driver.resolveQuestions(unknown.map(item => ({ label: item.label, question: item.question, kind: item.kind, options: item.options ?? [] })), { run, snapshot, plan });
        // Proposals answer this page's questions: scope them to the page's own host. (The run's
        // employer host can differ: Samsara's board lives on samsara.com, its form on
        // job-boards.greenhouse.io, and an entry scoped to the former never matched the latter.)
        let pageHost = "";
        try { pageHost = new URL(snapshot.url).hostname; } catch { pageHost = ""; }
        const entries = Object.fromEntries(Object.entries(resolved?.entries && typeof resolved.entries === "object" ? resolved.entries : {})
          .map(([id, entry]) => [id, pageHost && entry?.scope === "employer" ? { ...entry, employer: pageHost } : entry]));
        if (Object.keys(entries).length) {
          plan = Object.freeze({ ...plan, answers: Object.freeze({ ...plan.answers, recorded: Object.freeze({ ...(plan.answers.recorded ?? {}), ...entries }) }) });
          context.readbacks.push(Object.freeze({ semanticKey: "questions.resolved", verified: true, count: Object.keys(entries).length }));
          rescan("r798");
          repeated.delete(repeatKey);
          continue;
        }
      }
      // Controls that went stale mid-fill (the form re-rendered around them) get a fresh pass.
      if (!green && requiredResiduals.length && requiredResiduals.every(item => item.reason === "stale-control") && staleRetries < 3) {
        staleRetries += 1;
        context.rounds -= 1;
        await new Promise(resolve => setTimeout(resolve, stallPollMs));
        rescan("stale-retry");
        repeated.delete(repeatKey);
        continue;
      }
      if (!green) {
        await record(compactPageSummary(context, result));
        const code = !attachmentGreen
          ? "ATTACHMENT_NOT_VERIFIED"
          : result.validationMessages.some(item => item.hidden === false)
            ? "VALIDATION_ERRORS_PRESENT"
            : requiredResiduals.length
              ? "REQUIRED_FIELDS_UNRESOLVED"
              : !customGreen
                ? "CUSTOM_CONTROL_UNRESOLVED"
                : "FIELD_READBACK_MISMATCH";
        // Name what is missing (question label + reason only, no values) so the popup and
        // journal say which field to look at.
        const missing = requiredResiduals.slice(0, 6)
          .map(item => `${String(item.label ?? item.question ?? "?").slice(0, 60)}(${item.reason ?? "?"})`).join("; ");
        const counts = `scanned=${result.counts.scanned} matched=${result.counts.matched} filled=${result.counts.filled} verified=${result.counts.verified}`;
        return exceptionResult(context, code, missing ? `missing=${missing}` : counts);
      }

      const finalSubmit = finalDescriptor(result.finalSubmit);
      if (result.finalSubmit && !finalSubmit) {
        await record(compactPageSummary(context, result));
        return exceptionResult(context, "INVALID_FINAL_ACTION");
      }
      if (finalSubmit) {
        await record(compactPageSummary(context, result));
        if (finalSubmit.enabledCount < 1) return exceptionResult(context, "FINAL_SUBMIT_DISABLED");
        if (context.adapter === "workday" && context.stage !== "review") {
          return exceptionResult(context, "UNEXPECTED_FINAL_ACTION");
        }
        if (!await verifyExisting(expectedAttachment(plan, "resume"), snapshot)) {
          return exceptionResult(context, "RESUME_NOT_VERIFIED", `site=2 stage=${context.stage} attached=${resumeAttached} trail=${trail.slice(-6).join(",")}`);
        }
        if (context.adapter === "workday" && resumeAttached && !parsedProfileVerified) {
          return exceptionResult(context, "PARSED_PROFILE_UNVERIFIED");
        }
        const summary = Object.freeze({
          runId: run.runId,
          track: run.track,
          adapter: context.adapter,
          stage: context.stage,
          fingerprint: snapshot.fingerprint,
          rounds: context.rounds,
          rescans: context.rescans,
          identityContextVerified,
          verifiedFieldCount: result.counts.verified,
          requiredFieldsVerified: requiredResiduals.length === 0,
          noValidationErrors: result.validationMessages.every(item => item.hidden === true),
          attachmentsVerified: attachmentGreen,
          parsedProfileVerified: context.adapter !== "workday" || !resumeAttached || parsedProfileVerified,
          finalSubmit: Object.freeze({
            present: true,
            count: finalSubmit.count,
            enabledCount: finalSubmit.enabledCount
          })
        });
        const ready = await driver.readyForReview(summary);
        if (ready?.recorded !== true
            || ready.runId !== run.runId
            || ready.track !== run.track
            || ready.fingerprint !== snapshot.fingerprint
            || ready.stage !== context.stage) {
          return exceptionResult(context, "REVIEW_STATE_NOT_RECORDED");
        }
        return Object.freeze({
          state: "ready_for_user_submit",
          adapter: context.adapter,
          stage: context.stage,
          rounds: context.rounds,
          rescans: context.rescans,
          readbacks: Object.freeze([...context.readbacks]),
          attachments: Object.freeze([...context.attachments]),
          finalSubmit: summary.finalSubmit
        });
      }

      const safeAdvance = safeDescriptor(result.safeAdvance);
      if (!safeAdvance && !result.safeAdvance && stalledWaits < 8) {
        // Right after Continue the old step can linger without its buttons while the next one
        // loads; look again before calling the page stalled. Waits do not spend rounds.
        stalledWaits += 1;
        context.rounds -= 1;
        await new Promise(resolve => setTimeout(resolve, stallPollMs));
        rescan("r881");
        repeated.delete(repeatKey);
        continue;
      }
      if (!safeAdvance) {
        await record(compactPageSummary(context, result));
        return exceptionResult(context, result.safeAdvance ? "INVALID_SAFE_ACTION" : "PAGE_STALLED",
          `stage=${context.stage} waits=${stalledWaits}`);
      }
      stalledWaits = 0;
      if (context.stage === "resume_import" && !resumeAttached
          && !await verifyExisting(expectedAttachment(plan, "resume"), snapshot)) {
        await record(compactPageSummary(context, result));
        return exceptionResult(context, "RESUME_NOT_VERIFIED",
          `stage=resume_import attachments=${result.attachments.length} mappings=${result.mappings?.length ?? 0} fileInputs=${snapshot.signals?.fileInputs ?? "?"}`);
      }
      await record(compactPageSummary(context, result));
      assertDescriptorDocument(safeAdvance, snapshot, "ACTION_DOCUMENT_MISMATCH");
      let navigation;
      try {
        navigation = await driver.advance(safeAdvance, {
          run,
          snapshot,
          stage: context.stage
        });
      } catch (error) {
        // Workday's save can fail server-side ("Page Error: Network Error", Intel 2026-10-04)
        // and leave the step in place. Scan, fill, and press Save and Continue again, twice
        // at most per run; the step re-validates before anything moves on.
        if (error?.code !== "NAVIGATION_TIMEOUT" || advanceRetries >= 2) throw error;
        advanceRetries += 1;
        rescan("advance-retry");
        repeated.delete(repeatKey);
        continue;
      }
      if (navigation?.navigated !== true
          || navigation?.bindingVerified !== true
          || navigation?.fromFingerprint !== snapshot.fingerprint
          || navigation?.fromHost !== currentHost
          || navigation?.documentEpoch !== safeAdvance.binding.documentEpoch
          || navigation?.nodeToken !== safeAdvance.binding.nodeToken) {
        return exceptionResult(context, "SAFE_ADVANCE_BINDING_FAILED");
      }
    }
    return exceptionResult(context, "PAGE_ROUND_LIMIT", `trail=${trail.join(",")}`);
  } catch (error) {
    context.uncertain = error?.uncertain === true;
    return exceptionResult(
      context,
      error?.code && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "DRIVER_OPERATION_FAILED",
      [typeof error?.detail === "string" ? error.detail : (error?.code ? "" : String(error?.message ?? "")),
        `at=${lastCall} stage=${context.stage} trail=${trail.slice(-6).join(",")}`].filter(Boolean).join(" ")
    );
  }
}
