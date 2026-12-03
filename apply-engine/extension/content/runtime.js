(function installApplicationRuntime(api) {
"use strict";

const {
  activateApplicationLaunch,
  activateSafeAdvance,
  contentFailure,
  controlKind,
  controlLabel,
  createNodeBinding,
  describeDomControl,
  documentEpoch,
  findApplicationLaunch,
  inspectFinalSubmit,
  isVisibleControl,
  listControls,
  matchSemanticField,
  normalizeQuestion,
  resolveNodeBinding,
  scanAndFill
} = api;
const dependencies = [
  activateApplicationLaunch,
  activateSafeAdvance,
  contentFailure,
  controlKind,
  controlLabel,
  createNodeBinding,
  describeDomControl,
  documentEpoch,
  findApplicationLaunch,
  inspectFinalSubmit,
  isVisibleControl,
  listControls,
  matchSemanticField,
  normalizeQuestion,
  resolveNodeBinding,
  scanAndFill
];
if (dependencies.some(value => typeof value !== "function")) throw new Error("CONTENT_DEPENDENCY_MISSING");

const MAX_BODY_TEXT = 500000;
const MAX_PROFILE_ROWS = 64;
const EMAIL = /[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+/gu;
const ACCOUNT_ACTIONS = new Set(["create account", "sign in", "log in", "login", "continue", "verify", "verify email"]);
const ACCOUNT_HEADINGS = /\b(?:create account|sign in|log in|login|verify (?:your )?email|email verification|check your email)\b/i;
const ACCOUNT_CONTEXT_CUE = /\b(?:signed in|logged in|account (?:email|profile)|profile email|welcome back)\b/i;
const CONFIRMATION_SUCCESS = [
  /^(?:your|the) (?:job |employment )?application (?:has been|was|is) (?:successfully )?(?:submitted|received|completed)\b/i,
  /^(?:we|our team) (?:have )?(?:successfully )?received your (?:job |employment )?application\b/i,
  /^application (?:successfully )?(?:submitted|received|complete)\b/i
];
const CONFIRMATION_FAILURE = /\b(?:not|never|pending|incomplete|failed|unsuccessful|processing|awaiting|draft|could not|unable to|needs? (?:to|further)|requires? (?:submission|completion|further)|still (?:must|needs?|requires?))\b/i;

function compact(value, limit = 240) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function bodyText(root) {
  return compact(root?.body?.innerText ?? root?.body?.textContent, MAX_BODY_TEXT);
}

function accountBindingEvidence(root) {
  const text = bodyText(root);
  const accountCue = ACCOUNT_CONTEXT_CUE.test(text);
  const emails = accountCue
    ? [...new Set([...text.matchAll(EMAIL)].map(match => normalizedEmail(match[0])).filter(Boolean))].sort()
    : [];
  return JSON.stringify({ accountCue, emails });
}

function emailIdentityControls(root) {
  return listControls(root).filter(control => controlKind(control) === "email"
    || /\bemail\b/.test(normalizeQuestion(controlLabel(control) || control?.getAttribute?.("aria-label"))));
}

function accountSnapshotEvidence(root) {
  return JSON.stringify({
    account: accountBindingEvidence(root),
    emailControlValues: emailIdentityControls(root).map(control => normalizedEmail(control?.value))
  });
}

function selectedIdentityEmail(plan) {
  let value = plan?.answers?.identity?.email ?? plan?.answers?.["identity.email"];
  if (value && typeof value === "object" && !Array.isArray(value)) value = value.value;
  return normalizedEmail(value);
}

function hasIdentityEmailConflict(plan, root, selectedEmail) {
  if (!selectedEmail) return false;
  return listControls(root).some(control => {
    const descriptor = describeDomControl(control);
    if (matchSemanticField(descriptor, plan?.answers) !== "identity.email") return false;
    const current = normalizedEmail(control?.value);
    return Boolean(current && current !== selectedEmail);
  });
}

function all(root, selector, code = "RUNTIME_SCAN_FAILED") {
  try { return [...root.querySelectorAll(selector)]; }
  catch { throw contentFailure(code); }
}

function visible(items, root) {
  return items.filter(item => {
    try { return isVisibleControl(item, root); } catch { return false; }
  });
}

function actionText(control) {
  return [...new Set([
    compact(control?.getAttribute?.("aria-label")),
    compact(control?.innerText),
    compact(control?.textContent),
    compact(control?.value),
    compact(control?.getAttribute?.("title"))
  ].filter(Boolean))].join(" | ");
}

function headingSignals(root) {
  const headings = visible(all(root, "h1, h2, legend, [role='heading']"), root)
    .map(item => compact(item?.innerText ?? item?.textContent))
    .filter(Boolean)
    .slice(0, 24);
  // Workday marks its current step with progressBarActiveStep rather than
  // aria-current, and prefixes the label with a screen-reader step counter.
  const step = visible(all(root, "[aria-current='step'], [aria-current='true'], [data-automation-id*='progress'] [aria-current], [data-automation-id='progressBarActiveStep']"), root)
    .map(item => compact(String(item?.innerText ?? item?.textContent ?? item?.getAttribute?.("aria-label") ?? "")
      .replace(/\b(?:current\s+)?step\s+\d+\s+of\s+\d+\b/gi, " ")))
    .find(Boolean);
  const known = headings.find(value => /^(?:job posting|job description|account|create account|sign in|log in|verify your email|email verification|check your email|resume import|upload resume|autofill with a resume|my information|my experience|application questions|voluntary disclosures|self identif(?:y|ication)|review|review application)$/i.test(value));
  return { heading: headings[0] ?? "", activeStep: step || known || "" };
}

const CAPTCHA_FRAME = /(?:google\.com|recaptcha\.net)\/recaptcha\/|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com/i;

// A visible challenge frame with no filled response token means the user must act.
// Workday's recoverable failure page ("Something went wrong. Please refresh the page and then
// try again. Error Code: ...") replaces the step content but keeps the apply shell.
function siteErrorPage(root) {
  const text = String(root?.body?.innerText ?? root?.body?.textContent ?? "").slice(0, 20000);
  return /something went wrong[\s\S]{0,120}refresh the page/i.test(text);
}

function captchaChallenge(root) {
  const frames = visible(all(root, "iframe"), root)
    .map(frame => String(frame?.getAttribute?.("src") ?? frame?.src ?? ""))
    .filter(src => CAPTCHA_FRAME.test(src) && !/[?&]size=invisible\b/i.test(src));
  if (!frames.length) return false;
  return !all(root, "[name='g-recaptcha-response'], [name='h-captcha-response'], [name='cf-turnstile-response']")
    .some(token => compact(token?.value, 4096));
}

function dataAutomationIds(root) {
  return all(root, "[data-automation-id]")
    .map(item => compact(item?.getAttribute?.("data-automation-id"), 256))
    .filter(Boolean)
    .slice(0, 128);
}

async function sha256(value) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw contentFailure("PAGE_FINGERPRINT_UNAVAILABLE");
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function snapshotState(root) {
  const epoch = documentEpoch(root);
  const controls = listControls(root).map(control => {
    const descriptor = describeDomControl(control);
    return {
      kind: controlKind(control),
      label: controlLabel(control),
      question: descriptor.question,
      name: descriptor.name,
      id: descriptor.id,
      required: descriptor.required
    };
  });
  const headings = headingSignals(root);
  const automationIds = dataAutomationIds(root);
  const applicationLaunch = findApplicationLaunch(root);
  const finalSubmit = inspectFinalSubmit(root);
  const accountBinding = accountSnapshotEvidence(root);
  const href = String(root?.location?.href ?? globalThis.location?.href ?? "");
  let url;
  try { url = new URL(href); } catch { throw contentFailure("INVALID_APPLICATION_URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw contentFailure("INVALID_APPLICATION_URL");
  const applicationForm = controls.length > 0;
  const pageKind = !applicationForm && (headings.heading || root?.querySelector?.("[itemprop='description']"))
    ? "Job Posting"
    : "";
  const signals = Object.freeze({
    ...headings,
    pageKind,
    applicationForm,
    ...(captchaChallenge(root) ? { captcha: true } : {}),
    ...(siteErrorPage(root) ? { siteError: true } : {}),
    dataAutomationId: automationIds.length > 0,
    dataAutomationIds: Object.freeze(automationIds)
  });
  const fingerprintInput = JSON.stringify({
    origin: url.origin,
    path: url.pathname,
    signals,
    controls,
    accountBinding,
    applicationLaunch: applicationLaunch ? { kind: applicationLaunch.kind, label: applicationLaunch.label } : null,
    finalSubmit
  });
  return { epoch, controls, signals, applicationLaunch, finalSubmit, url, fingerprintInput };
}

// A cookie-consent banner hides the form until answered (Workday's legal notice after a fresh
// browser session: the HP run stopped on "account not verified" behind it). Decline it: that
// dismisses the banner without consenting to tracking, and applications work either way.
const CONSENT_DECLINE = "[data-automation-id='legalNoticeDeclineButton'], #onetrust-reject-all-handler";
async function dismissConsentBanner(root) {
  let button = null;
  try { button = root.querySelector?.(CONSENT_DECLINE) ?? null; } catch { button = null; }
  if (!button || !isVisibleControl(button, root)) return false;
  button.click?.();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await (typeof api.pageDelay === "function" ? api.pageDelay(root, 150) : Promise.resolve());
    let still = null;
    try { still = root.querySelector?.(CONSENT_DECLINE) ?? null; } catch { still = null; }
    if (!still || !isVisibleControl(still, root)) return true;
  }
  return true;
}

async function snapshotDocument(root = globalThis.document) {
  await dismissConsentBanner(root);
  const captured = snapshotState(root);
  const fingerprint = await sha256(captured.fingerprintInput);
  const stable = snapshotState(root);
  if (stable.epoch !== captured.epoch || stable.url.href !== captured.url.href
      || stable.fingerprintInput !== captured.fingerprintInput) {
    throw contentFailure("PAGE_BINDING_LOST");
  }
  return Object.freeze({
    url: captured.url.href,
    fingerprint,
    documentEpoch: captured.epoch,
    signals: captured.signals,
    applicationLaunch: captured.applicationLaunch,
    finalSubmit: captured.finalSubmit,
    launchCandidates: captured.applicationLaunch ? [] : api.launchCandidates(root)
  });
}

function normalizedEmail(value) {
  return typeof value === "string" && value.length <= 320 ? value.normalize("NFKC").toLowerCase() : "";
}

async function verifySelectedIdentity(input, root = globalThis.document) {
  const selected = normalizedEmail(input?.email);
  if (!selected || !selected.includes("@")) throw contentFailure("INVALID_IDENTITY_PROOF");
  // Workday only renders its apply-flow step pages to a signed-in candidate; reaching one
  // with no credential form left is proof the selected account is signed in.
  let applyFlowStep = false;
  try {
    applyFlowStep = Boolean(root.querySelector("[data-automation-id^='applyFlow'][data-automation-id$='Page']:not([data-automation-id='applyFlowPage'])"))
      && !root.querySelector("input[type='password']") && !root.querySelector("[data-automation-id='signInContent']");
  } catch { applyFlowStep = false; }
  if (applyFlowStep) return Object.freeze({ verified: true, mode: "authenticated" });
  // Workday's header account button shows the signed-in email (Intel 2026-10-04: sign-in
  // succeeded but the step body was still blank, so nothing else proved who was signed in).
  // Exactly the selected email, with no credential form left, is proof; any other is a conflict.
  let headerEmail = "";
  try {
    const button = root.querySelector("[data-automation-id='utilityButtonAccountTasksMenu'] button, #accountSettingsButton");
    headerEmail = normalizedEmail(String(button?.innerText ?? button?.textContent ?? "").trim());
  } catch { headerEmail = ""; }
  if (headerEmail && headerEmail.includes("@")) {
    if (headerEmail !== selected) return Object.freeze({ verified: false, mode: "conflict" });
    let credentialForm = true;
    try { credentialForm = Boolean(root.querySelector("input[type='password']") || root.querySelector("[data-automation-id='signInContent']")); } catch { credentialForm = true; }
    if (!credentialForm) return Object.freeze({ verified: true, mode: "authenticated" });
    // Signed in per the header, but Workday still shows the old credential form for a moment
    // after a successful submit (Oshkosh 2026-10-14: email in the header, Sign In form still
    // on screen). That is a sign-in in progress, never a guest: a second submit on that form
    // drops the new session.
    return Object.freeze({ verified: false, mode: "signing_in" });
  }
  const text = bodyText(root);
  const accountCue = ACCOUNT_CONTEXT_CUE.test(text);
  const bodyEmails = accountCue
    ? new Set([...text.matchAll(EMAIL)].map(match => normalizedEmail(match[0])).filter(Boolean))
    : new Set();
  if (bodyEmails.size === 1 && bodyEmails.has(selected)) return Object.freeze({ verified: true, mode: "authenticated" });
  if (bodyEmails.size > 0) return Object.freeze({ verified: false, mode: "conflict" });

  const emailControls = emailIdentityControls(root);
  const controlValues = emailControls.map(control => normalizedEmail(control?.value)).filter(Boolean);
  if (controlValues.some(value => value !== selected)) return Object.freeze({ verified: false, mode: "conflict" });
  if (!accountCue && emailControls.length === 1 && (controlValues.length === 0 || controlValues[0] === selected)) {
    return Object.freeze({ verified: true, mode: "guest" });
  }
  const guestActions = visible(all(root, "button, input[type='button'], input[type='submit'], [role='button']"), root)
    .map(actionText)
    .flatMap(value => value.split("|").map(normalizeQuestion))
    .filter(Boolean);
  if (!accountCue && guestActions.length > 0
      && guestActions.every(value => ["create account", "sign in", "log in", "login"].includes(value))) {
    return Object.freeze({ verified: true, mode: "guest" });
  }
  if (accountCue) return Object.freeze({ verified: false, mode: "unknown" });
  return Object.freeze({ verified: false, mode: "unknown" });
}

function setNative(control, property, value) {
  let prototype = control;
  while ((prototype = Object.getPrototypeOf(prototype))) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
    if (typeof descriptor?.set === "function") {
      descriptor.set.call(control, value);
      return;
    }
  }
  control[property] = value;
}

// A real mouse press is pointerdown/mousedown -> pointerup/mouseup -> click; Workday wires its
// account buttons to mousedown, so a bare click() never submits.
function pressLikeUser(target) {
  const view = target?.ownerDocument?.defaultView ?? globalThis;
  const fire = (type, Constructor) => {
    const Ctor = typeof Constructor === "function" ? Constructor : view.Event;
    try { target.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, button: 0, buttons: type.endsWith("down") ? 1 : 0, view })); } catch { /* best effort */ }
  };
  fire("pointerdown", view.PointerEvent); fire("mousedown", view.MouseEvent);
  fire("pointerup", view.PointerEvent); fire("mouseup", view.MouseEvent);
  if (typeof target.click === "function") target.click(); else fire("click", view.MouseEvent);
}

function change(control) {
  const EventConstructor = control?.ownerDocument?.defaultView?.Event ?? globalThis.Event;
  for (const type of ["input", "change"]) {
    control.dispatchEvent?.(typeof EventConstructor === "function" ? new EventConstructor(type, { bubbles: true }) : { type });
  }
}

async function settle(root) {
  await Promise.resolve();
  const schedule = root?.defaultView?.setTimeout ?? globalThis.setTimeout;
  if (typeof api.pageDelay === "function") await api.pageDelay(root, 0);
  else if (typeof schedule === "function") await new Promise(resolve => schedule(resolve, 0));
  await Promise.resolve();
}

function optionItems(root) {
  return visible(all(root, "[role='option'], [role='menuitem'], [data-automation-id*='promptOption']"), root)
    .map(control => ({ control, text: compact(control?.innerText ?? control?.textContent ?? control?.getAttribute?.("aria-label"), 512) }))
    .filter(item => item.text)
    .slice(0, 100);
}

function automationId(control) {
  return compact(control?.getAttribute?.("data-automation-id"), 256);
}

function selectedText(control) {
  return compact(control?.value ?? control?.getAttribute?.("aria-valuetext") ?? control?.innerText ?? control?.textContent, 512);
}

function exactOption(options, wanted) {
  const normalized = normalizeQuestion(wanted);
  const matches = options.filter(option => normalizeQuestion(option.text) === normalized);
  return matches.length === 1 ? matches[0] : null;
}

async function inspectCustomControl(control, semanticKey, plan, root, assertActive = () => {}) {
  const descriptor = describeDomControl(control);
  const label = controlLabel(control) || compact(control?.getAttribute?.("aria-label"));
  const ariaLabel = compact(control?.getAttribute?.("aria-label"));
  const id = automationId(control);
  if (!label || (ariaLabel && normalizeQuestion(ariaLabel) !== normalizeQuestion(label)) || !id) return null;
  const locatorMatchCount = listControls(root).filter(candidate => automationId(candidate) === id
    && normalizeQuestion(controlLabel(candidate) || candidate?.getAttribute?.("aria-label")) === normalizeQuestion(label)).length;
  if (locatorMatchCount !== 1) return null;
  assertActive();
  control.click?.();
  await settle(root);
  assertActive();
  if (semanticKey === "major") {
    const searchTerm = plan?.answers?.major?.searchTerm;
    if (typeof searchTerm !== "string" || normalizeQuestion(searchTerm) !== "economics") return null;
    assertActive();
    setNative(control, "value", searchTerm);
    change(control);
    await settle(root);
    assertActive();
  }
  const options = optionItems(root);
  const names = options.map(option => option.text);
  if (!names.length || new Set(names.map(normalizeQuestion)).size !== names.length) return null;
  const preferred = semanticKey === "major"
    ? plan?.answers?.major?.options
    : undefined;
  const current = selectedText(control);
  const selectedOptions = options.filter(option => option.control?.getAttribute?.("aria-selected") === "true"
    || option.control?.getAttribute?.("aria-checked") === "true"
    || option.control?.getAttribute?.("data-selected") === "true");
  const committed = selectedOptions.length === 1
    && normalizeQuestion(selectedOptions[0].text) === normalizeQuestion(current)
    ? selectedOptions[0].text
    : undefined;
  const selected = Array.isArray(preferred)
    ? preferred.find(value => committed !== undefined && normalizeQuestion(value) === normalizeQuestion(committed))
    : committed;
  const publicDescriptor = {
    semanticKey,
    role: controlKind(control),
    label,
    ariaLabel: ariaLabel || label,
    dataAutomationId: id,
    locatorMatchCount,
    options: Object.freeze(names),
    verified: selected !== undefined
  };
  if (selected !== undefined) {
    publicDescriptor.receipt = Object.freeze({
      committed: true,
      verified: true,
      semanticKey,
      role: publicDescriptor.role,
      locator: Object.freeze({ accessibleName: label, dataAutomationId: id }),
      optionPath: Object.freeze([selected])
    });
  }
  return Object.freeze(publicDescriptor);
}

async function scanApplicationPage(plan = {}, binding, root = globalThis.document) {
  if (!binding || typeof binding !== "object" || Array.isArray(binding)
      || typeof binding.url !== "string"
      || !/^[a-f\d]{64}$/.test(binding.fingerprint ?? "")
      || !/^[A-Za-z0-9_-]{32,128}$/.test(binding.documentEpoch ?? "")) {
    throw contentFailure("INVALID_PAGE_BINDING");
  }
  const current = await snapshotDocument(root);
  if (current.url !== binding.url || current.fingerprint !== binding.fingerprint
      || current.documentEpoch !== binding.documentEpoch) {
    throw contentFailure("PAGE_BINDING_LOST");
  }
  const accountBinding = accountBindingEvidence(root);
  const selectedEmail = selectedIdentityEmail(plan);
  const assertActive = () => {
    let url;
    try { url = new URL(String(root?.location?.href ?? globalThis.location?.href ?? "")); }
    catch { throw contentFailure("PAGE_BINDING_LOST"); }
    if (url.href !== binding.url || documentEpoch(root) !== binding.documentEpoch
        || accountBindingEvidence(root) !== accountBinding
        || hasIdentityEmailConflict(plan, root, selectedEmail)) {
      throw contentFailure("PAGE_BINDING_LOST");
    }
  };
  assertActive();
  // Work history and education come from the structured resume, never from the page's parser.
  const sections = await api.fillSections(plan, root, { assertActive });
  const generic = await scanAndFill(plan, root, { assertActive, exclude: sections.handled });
  const result = Object.freeze({
    ...generic,
    counts: Object.freeze({
      scanned: generic.counts.scanned + sections.scanned,
      matched: generic.counts.matched + sections.scanned,
      // A section value that already matched counts as satisfied even though nothing was written.
      filled: generic.counts.filled + Math.max(sections.filled, sections.verified),
      verified: generic.counts.verified + sections.verified
    }),
    mappings: Object.freeze([...generic.mappings, ...sections.mappings]),
    verifiedKeys: Object.freeze([...(generic.verifiedKeys ?? []), ...(sections.verifiedKeys ?? [])]),
    residualRequired: Object.freeze([...generic.residualRequired, ...sections.residual]),
    sectionsGreen: sections.scanned > 0 && sections.residual.length === 0,
    ...(sections.changed ? { rescanRequired: true, sectionsChanged: true } : {})
  });
  const customControls = [];
  for (const control of listControls(root)) {
    assertActive();
    const kind = controlKind(control);
    if (!new Set(["combobox", "listbox"]).has(kind)) continue;
    const descriptor = describeDomControl(control);
    const semanticKey = matchSemanticField(descriptor, plan?.answers);
    if (!semanticKey) continue;
    const inspected = await inspectCustomControl(control, semanticKey, plan, root, assertActive);
    if (inspected) customControls.push(inspected);
    // One custom mutation per round keeps conditional fields observable.
    break;
  }
  return Object.freeze({ ...result, customControls: Object.freeze(customControls) });
}

async function commitWorkdayCustom(request, root = globalThis.document) {
  if (!request || typeof request !== "object" || !["combobox", "listbox"].includes(normalizeQuestion(request.role))) {
    throw contentFailure("INVALID_CUSTOM_COMMIT");
  }
  const accessibleName = compact(request.locator?.accessibleName);
  const id = compact(request.locator?.dataAutomationId, 256);
  const path = request.optionPath;
  if (!accessibleName || !id || !Array.isArray(path) || path.length !== 1 || !compact(path[0], 512)) {
    throw contentFailure("INVALID_CUSTOM_COMMIT");
  }
  const candidates = listControls(root).filter(control => automationId(control) === id
    && normalizeQuestion(controlLabel(control) || control?.getAttribute?.("aria-label")) === normalizeQuestion(accessibleName)
    && normalizeQuestion(controlKind(control)) === normalizeQuestion(request.role));
  if (candidates.length !== 1) throw contentFailure("CUSTOM_CONTROL_BINDING_CHANGED");
  const control = candidates[0];
  control.click?.();
  await settle(root);
  const option = exactOption(optionItems(root), path[0]);
  if (!option || option.control?.disabled === true || option.control?.getAttribute?.("aria-disabled") === "true") {
    throw contentFailure("CUSTOM_OPTION_AMBIGUOUS");
  }
  option.control.click?.();
  await settle(root);
  const verified = normalizeQuestion(selectedText(control)) === normalizeQuestion(path[0]);
  return Object.freeze({
    committed: true,
    verified,
    semanticKey: request.semanticKey,
    role: request.role,
    locator: Object.freeze({ accessibleName, dataAutomationId: id }),
    optionPath: Object.freeze([...path])
  });
}

// Password rules are usually written out on the page ("A minimum of 8 characters",
// "A numeric character") or in a validation error after a rejected attempt, not in
// input attributes. Read both so the generated password satisfies them first time.
function passwordRulesText(control, root) {
  const scope = control?.closest?.("form, [data-automation-id='signInContent'], [role='group']") ?? root?.body;
  const explicit = [...(root?.querySelectorAll?.("[data-automation-id='passwordRulesList'], [data-automation-id*='assword'][data-automation-id*='ule']") ?? [])]
    .map(node => compact(node?.innerText ?? node?.textContent, 1500)).join(" ");
  return compact(`${explicit} ${compact(scope?.innerText ?? scope?.textContent, 4000)}`, 6000);
}

function passwordConstraints(control, root = control?.ownerDocument ?? globalThis.document) {
  const attributeMin = Number.isInteger(control?.minLength) && control.minLength > 0 ? control.minLength : undefined;
  const maxLength = Number.isInteger(control?.maxLength) && control.maxLength > 0 ? control.maxLength : undefined;
  const pattern = compact(control?.pattern ?? control?.getAttribute?.("pattern"), 512);
  const rules = passwordRulesText(control, root);
  const lengthMatch = rules.match(/\b(?:minimum of|at least|min(?:imum)?\.?)\s*(\d{1,3})\s*characters?\b|\b(\d{1,3})\s*(?:characters?|chars?) (?:minimum|or more|at least)\b/i);
  const textMin = lengthMatch ? Number(lengthMatch[1] ?? lengthMatch[2]) : undefined;
  const minLength = [attributeMin, textMin].filter(value => Number.isInteger(value) && value > 0 && value <= 128).reduce((best, value) => Math.max(best, value), 0) || undefined;
  const requiredCharacterClasses = [];
  if (/\[a-z\]|lowercase/i.test(pattern) || /\blower ?case\b/i.test(rules)) requiredCharacterClasses.push("lowercase");
  if (/\[A-Z\]|uppercase/.test(pattern) || /\bupper ?case\b/i.test(rules)) requiredCharacterClasses.push("uppercase");
  if (/\\d|\[0-9\]|number|digit/i.test(pattern) || /\b(?:numeric|number|digit)\b/i.test(rules)) requiredCharacterClasses.push("digit");
  if (/special|symbol|[^A-Za-z0-9\\]/i.test(pattern) || /\b(?:special character|symbol|non-?alphanumeric)\b/i.test(rules)) requiredCharacterClasses.push("special");
  return Object.freeze({
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined && maxLength > 0 ? { maxLength } : {}),
    ...(requiredCharacterClasses.length ? { requiredCharacterClasses: Object.freeze([...new Set(requiredCharacterClasses)]) } : {})
  });
}

function accountInventory(root = globalThis.document) {
  const controls = listControls(root);
  const password = controls.filter(control => controlKind(control) === "password");
  const email = controls.filter(control => controlKind(control) === "email"
    || /\bemail\b/.test(normalizeQuestion(controlLabel(control) || control?.getAttribute?.("aria-label"))));
  const text = bodyText(root);
  const verification = /\b(?:verification code|security code|one time code|check your email|verify (?:your )?email)\b/i.test(text);
  // Two password boxes mean a create form; one means sign-in, even when the page also
  // links to the other form ("Don't have an account yet? Create Account").
  let headingText = "";
  try { headingText = compact([...root.querySelectorAll("h1, h2, h3, legend")].map(node => node?.innerText ?? node?.textContent ?? "").join(" "), 2000); } catch { headingText = ""; }
  const mode = password.length >= 2 ? "create"
    : password.length === 1 ? (/\bcreate account\b/i.test(headingText) && !/\b(?:sign in|log in|login)\b/i.test(headingText) ? "create" : "login")
      : /\bcreate account\b/i.test(headingText) ? "create"
        : /\b(?:sign in|log in|login)\b/i.test(headingText) ? "login"
          : /\bcreate account\b/i.test(text) ? "create" : /\b(?:sign in|log in|login)\b/i.test(text) ? "login" : verification ? "verify" : "unknown";
  const visibleActions = visible(all(root, "button, input[type='button'], input[type='submit'], [role='button']"), root)
    .filter(control => control?.disabled !== true && control?.getAttribute?.("aria-disabled") !== "true")
    .map(control => ({ control, label: actionText(control) }));
  let accountActions = visibleActions.filter(item => {
      const signals = item.label.split("|").map(normalizeQuestion).filter(Boolean);
      return signals.length > 0 && signals.every(signal => ACCOUNT_ACTIONS.has(signal));
    });
  // A create-account page also shows a Sign In button (and vice versa); keep the one that
  // matches the page's mode so the step is not ambiguous.
  const credentialForm = password[0]?.closest?.("form, [data-automation-id='signInContent'], [role='group']") ?? null;
  const createPattern = /\bcreate account\b/;
  const loginPattern = /\b(?:sign in|log in|login)\b/;
  if (accountActions.length > 1) {
    const wanted = mode === "create" ? createPattern : mode === "login" ? loginPattern : null;
    let matching = wanted ? accountActions.filter(item => wanted.test(normalizeQuestion(item.label))) : [];
    // A header Sign In button also matches; keep the one inside the credential form.
    if (matching.length > 1 && credentialForm) matching = matching.filter(item => credentialForm.contains?.(item.control));
    if (matching.length === 1) accountActions = matching;
  }
  // The other mode's entry point ("Already have an account? Sign In" / "Create Account").
  const otherPattern = mode === "create" ? loginPattern : mode === "login" ? createPattern : null;
  const switches = otherPattern ? visibleActions.filter(item => otherPattern.test(normalizeQuestion(item.label))
    && !accountActions.some(chosen => chosen.control === item.control)
    && (!credentialForm || credentialForm.contains?.(item.control) || /\b(?:already have|don ?t have|dont have|no account|new user|first time)\b/.test(normalizeQuestion(item.control?.parentElement?.innerText ?? "")))) : [];
  // Consent / terms boxes that gate account creation.
  let allBoxes = [];
  try { allBoxes = [...root.querySelectorAll("input[type='checkbox']")]; } catch { allBoxes = []; }
  const consentBoxes = allBoxes.filter(control => control.checked !== true && control.disabled !== true
    && /\b(?:consent|terms|acknowledge|agree|privacy)\b/.test(normalizeQuestion(controlLabel(control) || control?.getAttribute?.("aria-label") || control?.labels?.[0]?.textContent)));
  const verificationFields = controls.filter(control => {
    const kind = controlKind(control);
    const signal = normalizeQuestion([
      controlLabel(control), control?.getAttribute?.("aria-label"), control?.getAttribute?.("autocomplete"),
      control?.name, control?.id
    ].filter(Boolean).join(" "));
    return ["text", "tel", "number"].includes(kind)
      && /\b(?:verification|security|one time|confirmation|access|otp) (?:pass)?code\b|\bone time code\b/.test(signal);
  });
  const verificationActions = visibleActions.filter(item => {
    const signals = item.label.split("|").map(normalizeQuestion).filter(Boolean);
    return signals.length > 0 && signals.every(signal => ["verify", "verify email", "continue", "confirm"].includes(signal));
  });
  const binding = Object.freeze({
    documentEpoch: documentEpoch(root),
    email: email.length === 1 ? createNodeBinding(email[0], root) : null,
    passwords: Object.freeze(password.map(control => createNodeBinding(control, root))),
    accountAction: accountActions.length === 1 ? createNodeBinding(accountActions[0].control, root) : null,
    // Styled checkboxes hide the input (opacity 0); bind the visible label instead.
    accountSwitch: switches.length === 1 ? createNodeBinding(switches[0].control, root) : null,
    consent: Object.freeze(consentBoxes.map(control => {
      const label = control.labels?.[0] ?? (control.id ? root.querySelector?.(`label[for="${control.id}"]`) : null);
      const node = isVisibleControl(control, root) ? control : label;
      return node && isVisibleControl(node, root) ? createNodeBinding(node, root) : null;
    }).filter(Boolean)),
    verificationField: verificationFields.length === 1 ? createNodeBinding(verificationFields[0], root) : null,
    verificationAction: verificationActions.length === 1 ? createNodeBinding(verificationActions[0].control, root) : null
  });
  return Object.freeze({
    mode,
    verification,
    emailCount: email.length,
    passwordCount: password.length,
    constraints: password.length ? passwordConstraints(password[0], root) : Object.freeze({}),
    binding
  });
}

async function prepareAccountStep(input, root = globalThis.document) {
  const email = normalizedEmail(input?.email);
  const password = typeof input?.password === "string" && input.password.length <= 1024 ? input.password : "";
  if (!email || !password) throw contentFailure("INVALID_ACCOUNT_INPUT");
  const binding = input?.binding;
  if (!binding || binding.documentEpoch !== documentEpoch(root) || !Array.isArray(binding.passwords)) {
    throw contentFailure("ACCOUNT_FIELDS_UNRESOLVED");
  }
  const emailControls = binding.email ? [resolveNodeBinding(root, binding.email)] : [];
  const passwordControls = binding.passwords.map(value => resolveNodeBinding(root, value));
  if (emailControls.length !== 1 || passwordControls.length < 1 || passwordControls.length > 2) {
    throw contentFailure("ACCOUNT_FIELDS_UNRESOLVED");
  }
  // Workday's account forms carry a bot gate that silently drops submits arriving a few
  // milliseconds after the fields were set. Fill the way a person does: focus, type, pause.
  const pause = ms => (typeof api.pageDelay === "function" ? api.pageDelay(root, ms)
    : new Promise(resolve => (root?.defaultView?.setTimeout ?? setTimeout)(resolve, ms)));
  const Ctor = name => root?.defaultView?.[name] ?? globalThis[name] ?? root?.defaultView?.Event ?? globalThis.Event;
  const emit = (control, name, type, init) => { try { control.dispatchEvent?.(new (Ctor(name))(type, init)); } catch { /* fixture documents lack some event types */ } };
  const typeField = async (control, value) => {
    control.focus?.(); emit(control, "FocusEvent", "focus", { bubbles: false });
    emit(control, "FocusEvent", "focusin", { bubbles: true });
    setNative(control, "value", "");
    for (const character of String(value)) {
      setNative(control, "value", `${control.value}${character}`);
      emit(control, "InputEvent", "input", { bubbles: true, inputType: "insertText", data: character });
      await pause(25 + Math.floor(Math.random() * 40));
    }
    change(control);
    await pause(150);
    control.blur?.(); emit(control, "FocusEvent", "focusout", { bubbles: true });
    await pause(200 + Math.floor(Math.random() * 200));
  };
  await typeField(emailControls[0], email);
  for (const control of passwordControls) await typeField(control, password);
  for (const value of Array.isArray(binding.consent) ? binding.consent : []) {
    const node = resolveNodeBinding(root, value);
    const isLabel = String(node?.tagName ?? "").toUpperCase() === "LABEL";
    const box = isLabel ? (node.control ?? (node.htmlFor ? root.getElementById?.(node.htmlFor) : null)) : node;
    if (!box || box.checked === true) continue;
    node.click?.();
    await settle(root);
    if (box.checked !== true && !isLabel) { setNative(box, "checked", true); change(box); }
    if (box.checked !== true && isLabel) { box.click?.(); await settle(root); }
  }
  await settle(root);
  if (emailControls[0].value !== email || passwordControls.some(control => control.value !== password)) {
    throw contentFailure("ACCOUNT_FIELD_READBACK_FAILED");
  }
  const action = binding.accountAction ? resolveNodeBinding(root, binding.accountAction) : null;
  if (!action || action?.disabled === true || action?.getAttribute?.("aria-disabled") === "true") throw contentFailure("ACCOUNT_ACTION_UNRESOLVED");
  const label = actionText(action);
  const signals = label.split("|").map(normalizeQuestion).filter(Boolean);
  if (!signals.length || !signals.every(signal => ACCOUNT_ACTIONS.has(signal))) throw contentFailure("ACCOUNT_ACTION_UNRESOLVED");
  // Workday covers its submit button with a transparent overlay; a real click reaches both,
  // so click the overlay, then the submit control underneath, then the form itself.
  await pause(400 + Math.floor(Math.random() * 300));
  action.focus?.();
  await pause(120);
  pressLikeUser(action);
  const form = action.closest?.("form") ?? action.closest?.("[data-automation-id='signInContent']") ?? null;
  const submit = form?.querySelector?.("button[type='submit'], [data-automation-id$='SubmitButton']") ?? null;
  await settle(root);
  if (submit && submit !== action && !submit.disabled) pressLikeUser(submit);
  await settle(root);
  if (form && typeof form.requestSubmit === "function" && form.querySelector?.("input[type='password']")?.isConnected && root.contains(form)) {
    try { form.requestSubmit(submit && submit.type === "submit" ? submit : undefined); } catch { /* submit buttons already clicked */ }
  }
  return Object.freeze({ activated: true, label });
}

// Switches between the Create Account and Sign In forms by clicking the page's own link.
async function activateAccountSwitch(input, root = globalThis.document) {
  const binding = input?.binding;
  if (!binding || binding.documentEpoch !== documentEpoch(root) || !binding.accountSwitch) throw contentFailure("ACCOUNT_SWITCH_UNRESOLVED");
  const action = resolveNodeBinding(root, binding.accountSwitch);
  if (!action || action.disabled === true) throw contentFailure("ACCOUNT_SWITCH_UNRESOLVED");
  const label = actionText(action);
  action.click?.();
  await settle(root);
  return Object.freeze({ activated: true, label });
}

async function applyVerificationCode(input, root = globalThis.document) {
  const code = typeof input?.code === "string" ? input.code.trim() : "";
  if (!/^[A-Za-z0-9]{4,10}$/.test(code) || !/\d/.test(code)) throw contentFailure("INVALID_VERIFICATION_CODE");
  const binding = input?.binding;
  if (!binding || binding.documentEpoch !== documentEpoch(root)) throw contentFailure("VERIFICATION_FIELD_UNRESOLVED");
  const field = binding.verificationField ? resolveNodeBinding(root, binding.verificationField) : null;
  if (!field) throw contentFailure("VERIFICATION_FIELD_UNRESOLVED");
  setNative(field, "value", code); change(field);
  await settle(root);
  if (String(field.value) !== code) throw contentFailure("VERIFICATION_READBACK_FAILED");
  const action = binding.verificationAction ? resolveNodeBinding(root, binding.verificationAction) : null;
  if (!action || action?.disabled === true || action?.getAttribute?.("aria-disabled") === "true") throw contentFailure("VERIFICATION_ACTION_UNRESOLVED");
  const label = actionText(action);
  if (!label.split("|").map(normalizeQuestion).filter(Boolean)
      .every(signal => ["verify", "verify email", "continue", "confirm"].includes(signal))) {
    throw contentFailure("VERIFICATION_ACTION_UNRESOLVED");
  }
  action.click?.();
  return Object.freeze({ activated: true, label });
}

function exactVisibleOccurrences(text, value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...text.matchAll(new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, "g"))].length;
}

function verifyAttachmentSummary(expected, root = globalThis.document) {
  const basename = compact(expected?.basename, 1024);
  if (!basename || /[\\/]/.test(basename) || !["resume", "transcript"].includes(expected?.kind)) {
    throw contentFailure("INVALID_ATTACHMENT_SUMMARY");
  }
  const controls = listControls(root).filter(control => controlKind(control) === "file");
  const inputMatches = controls.filter(control => {
    const files = [...(control.files ?? [])];
    return files.length === 1 && files[0]?.name === basename
      && (expected.sizeBytes === undefined || files[0]?.size === expected.sizeBytes);
  });
  const summaryNodes = visible(all(root, [
    "[data-automation-id*='attachment']",
    "[data-automation-id*='Attachment']",
    "[data-automation-id*='file']",
    "[data-automation-id*='File']",
    "[data-automation-id*='resume']",
    "[data-automation-id*='Resume']",
    "[data-automation-id*='transcript']",
    "[data-automation-id*='Transcript']"
  ].join(",")), root).filter(node => {
    const signal = normalizeQuestion(`${automationId(node)} ${node?.getAttribute?.("aria-label") ?? ""}`);
    const requiredKind = expected.kind === "resume" ? /\b(?:resume|cv|file|attachment)\b/ : /\b(?:transcript|file|attachment)\b/;
    return requiredKind.test(signal)
      && exactVisibleOccurrences(compact(node?.innerText ?? node?.textContent, 4096), basename) === 1;
  });
  // Sites without automation ids (Greenhouse) show the uploaded name as a plain element.
  let leafNodes = [];
  if (!inputMatches.length && !summaryNodes.length) {
    try {
      leafNodes = visible([...root.querySelectorAll("body *")], root)
        .filter(node => (node.children?.length ?? 0) === 0 && compact(node?.innerText ?? node?.textContent, 300) === basename);
    } catch { leafNodes = []; }
  }
  // Workday renders the uploaded file name inside nested file-* containers while the hidden
  // input may still hold the file: several witnesses of one upload are one upload. Two
  // inputs holding the file, or no witness at all, are not verified.
  const count = inputMatches.length + summaryNodes.length + (leafNodes.length === 1 ? 1 : 0);
  const verified = inputMatches.length <= 1 && count >= 1;
  return Object.freeze({ verified, count });
}

async function verifyFileControl(descriptor, expected, root = globalThis.document) {
  if (!descriptor || typeof descriptor !== "object" || descriptor.controlType !== "file"
      || !["resume", "attachments.transcript"].includes(descriptor.semanticKey)
      || !expected || typeof expected !== "object"
      || !["resume", "transcript"].includes(expected.kind)
      || typeof expected.basename !== "string" || !expected.basename || /[\\/]/.test(expected.basename)
      || !/^[a-f\d]{64}$/.test(expected.sha256 ?? "")
      || !Number.isSafeInteger(expected.sizeBytes) || expected.sizeBytes <= 0) {
    throw contentFailure("INVALID_FILE_READBACK");
  }
  const semanticKind = descriptor.semanticKey === "resume" ? "resume" : "transcript";
  if (semanticKind !== expected.kind) throw contentFailure("INVALID_FILE_READBACK");
  const control = resolveNodeBinding(root, descriptor.binding);
  if (controlKind(control) !== "file") throw contentFailure("FILE_READBACK_BINDING_CHANGED");
  const files = [...(control.files ?? [])];
  if (files.length !== 1) return Object.freeze({ verified: false, count: files.length });
  const file = files[0];
  if (!file || file.name !== expected.basename || file.size !== expected.sizeBytes
      || typeof file.arrayBuffer !== "function") {
    return Object.freeze({ verified: false, count: 1 });
  }
  const digest = await globalThis.crypto?.subtle?.digest("SHA-256", await file.arrayBuffer());
  if (!digest) throw contentFailure("FILE_DIGEST_UNAVAILABLE");
  const sha = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  await settle(root);
  const stable = resolveNodeBinding(root, descriptor.binding);
  const stableFiles = [...(stable.files ?? [])];
  const verified = stable === control && stableFiles.length === 1 && stableFiles[0] === file
    && sha === expected.sha256;
  return Object.freeze({
    kind: expected.kind,
    basename: expected.basename,
    sha256: expected.sha256,
    sizeBytes: expected.sizeBytes,
    count: 1,
    verified
  });
}

function exactProfileValues(node, root) {
  const values = new Set();
  const add = raw => {
    if (typeof raw !== "string") return;
    for (const line of raw.split(/\r?\n/u)) {
      const normalized = normalizeQuestion(compact(line, 300));
      if (normalized) values.add(normalized);
    }
  };
  add(node?.innerText ?? node?.textContent);
  return values;
}

function valuePresent(values, raw) {
  const value = compact(raw, 300);
  if (!value) return true;
  const normalized = normalizeQuestion(value);
  if (!normalized) return false;
  if (values.has(normalized)) return true;
  const date = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!date) return false;
  const month = ["", "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"][Number(date[2])];
  const short = month.slice(0, 3);
  const day = String(Number(date[3]));
  const monthNumber = String(Number(date[2]));
  return [
    `${date[1]} ${date[2]} ${date[3]}`,
    `${monthNumber} ${day} ${date[1]}`,
    `${date[2]} ${date[3]} ${date[1]}`,
    `${month} ${day} ${date[1]}`,
    `${short} ${day} ${date[1]}`,
    `${month} ${date[1]}`,
    `${short} ${date[1]}`
  ].some(candidate => values.has(normalizeQuestion(candidate)));
}

function profileContainers(root) {
  const candidates = visible(all(root, [
    "[data-automation-id*='education']",
    "[data-automation-id*='Education']",
    "[data-automation-id*='experience']",
    "[data-automation-id*='Experience']",
    "[data-automation-id*='workHistory']",
    "[data-automation-id*='WorkHistory']"
  ].join(",")), root).map(node => {
    const automation = normalizeQuestion(automationId(node));
    const kind = /education/.test(automation) ? "education" : /experience|work history/.test(automation) ? "experience" : null;
    return {
      node,
      kind,
      text: compact(node?.innerText ?? node?.textContent, 4096),
      values: exactProfileValues(node, root)
    };
  }).filter(item => item.kind && item.text);
  return candidates.filter(candidate => !candidates.some(other => other !== candidate
    && other.kind === candidate.kind && candidate.node?.contains?.(other.node)
    && normalizeQuestion(other.text) !== normalizeQuestion(candidate.text)));
}

function rowValues(row, kind) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const primary = kind === "education" ? row.institution : row.organization;
  const secondary = kind === "education" ? (row.major ?? row.degree) : row.title;
  if (!compact(primary, 300) || !compact(secondary, 300)) return null;
  return [primary, kind === "education" ? row.degree : row.title,
    kind === "education" ? row.major : undefined, row.startDate, row.endDate]
    .filter(value => compact(value, 300));
}

function compareResumeProfile(profile, root = globalThis.document) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)
      || !Array.isArray(profile.education) || !Array.isArray(profile.experience)
      || !Array.isArray(profile.residuals)
      || profile.education.length + profile.experience.length > MAX_PROFILE_ROWS) {
    throw contentFailure("INVALID_RESUME_PROFILE");
  }
  const containers = profileContainers(root);
  let missing = profile.residuals.length;
  let conflicting = 0;
  const used = new Set();
  for (const [kind, rows] of [["education", profile.education], ["experience", profile.experience]]) {
    for (const row of rows) {
      const values = rowValues(row, kind);
      if (!values) { missing += 1; continue; }
      const candidates = containers.filter(container => container.kind === kind
        && values.every(value => valuePresent(container.values, value)));
      if (candidates.length === 1 && !used.has(candidates[0])) {
        used.add(candidates[0]);
        continue;
      }
      const primary = values[0];
      const partial = containers.filter(container => container.kind === kind && valuePresent(container.values, primary));
      if (candidates.length > 1 || partial.length === 1) conflicting += 1;
      else missing += 1;
    }
  }
  const extra = containers.filter(container => !used.has(container)).length;
  return Object.freeze({
    verified: missing === 0 && conflicting === 0 && extra === 0,
    mutated: false,
    diff: Object.freeze({ missing, conflicting, extra })
  });
}

function inspectSubmissionConfirmation(root = globalThis.document) {
  const text = bodyText(root);
  const sentences = text.match(/[^\n.!?]+[.!?]?/g)?.map(value => compact(value, 1000)).filter(Boolean) ?? [];
  if (CONFIRMATION_FAILURE.test(text)
      || !sentences.some(sentence => CONFIRMATION_SUCCESS.some(pattern => pattern.test(sentence)))) {
    return Object.freeze({ confirmed: false });
  }
  const match = text.match(/\b(?:confirmation|application|reference)\s*(?:number|id|#)?\s*[:#-]\s*([A-Za-z0-9-]{4,64})\b/i);
  let url;
  try {
    const current = new URL(String(root?.location?.href ?? ""));
    if (current.protocol === "https:" && !current.username && !current.password && !current.port) url = `${current.origin}${current.pathname}`;
  } catch { /* Confirmation text can still supply a bounded number. */ }
  return Object.freeze({
    confirmed: Boolean(match || url),
    ...(match ? { confirmationNumber: match[1] } : {}),
    ...(url ? { confirmationUrl: url } : {})
  });
}

Object.assign(api, {
  accountInventory,
  activateAccountSwitch,
  applyVerificationCode,
  commitWorkdayCustom,
  compareResumeProfile,
  inspectSubmissionConfirmation,
  prepareAccountStep,
  scanApplicationPage,
  snapshotDocument,
  verifyAttachmentSummary,
  verifyFileControl,
  verifySelectedIdentity
});

})(globalThis.InternshipApply ??= {});
