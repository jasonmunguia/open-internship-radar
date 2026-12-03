// Passive recorder for manual applications. It only reads the page: it never
// clicks, types, or blocks events, and redacts secrets before anything leaves it.
(() => {
// A recorder left behind by a reloaded extension loses chrome.runtime.id; replace it.
if (globalThis.__internshipApplyRecorder?.alive()) return;

const SENSITIVE = /password|passcode|\bssn\b|social security|one[- ]?time|verification code|\botp\b|\bpin\b|security code|cvv|card number/i;
const FIELD_SELECTOR = "input, select, textarea, [role='combobox'], [aria-haspopup='listbox'], [contenteditable='true']";
const SKIPPED_TYPES = new Set(["hidden", "submit", "button", "image", "reset"]);
const ACTION_SELECTOR = "button, [role='button'], a, input[type='submit'], input[type='button']";
const HTML_LIMIT = 500000;

const text = (value, limit = 500) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";
const visible = element => {
  const rect = element.getBoundingClientRect?.();
  const style = globalThis.getComputedStyle?.(element);
  return Boolean(rect && rect.width > 0 && rect.height > 0 && style?.visibility !== "hidden" && style?.display !== "none");
};

function labelFor(element) {
  const byIds = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/)
    .map(id => id && document.getElementById(id)?.innerText).filter(Boolean).join(" ");
  const container = element.closest("[data-automation-id^='formField'], fieldset, [role='group'], [role='radiogroup']");
  return text(byIds)
    || text(element.getAttribute("aria-label"))
    || text(element.labels?.[0]?.innerText)
    || text(container?.querySelector("label, legend")?.innerText)
    || text(element.getAttribute("placeholder"))
    || text(element.getAttribute("name"));
}

function isSecret(element, label = labelFor(element)) {
  const type = (element.getAttribute("type") ?? "").toLowerCase();
  const identity = `${label} ${element.name ?? ""} ${element.id ?? ""} ${element.getAttribute("autocomplete") ?? ""}`;
  return type === "password" || /one-time-code|current-password|new-password/.test(element.getAttribute("autocomplete") ?? "")
    || SENSITIVE.test(identity);
}

function fieldValue(element, type) {
  if (element.tagName === "SELECT") return [...element.selectedOptions].map(option => text(option.text));
  if (type === "checkbox" || type === "radio") return element.checked;
  if (type === "file") {
    const names = [...(element.files ?? [])].map(file => file.name);
    if (names.length) return names;
    // ATSs upload immediately and clear the input; the filename stays on screen.
    const shown = element.closest("[class*='file'], [class*='upload'], [data-automation-id*='file']")?.innerText ?? "";
    return [...new Set(shown.match(/[^\s\\/]+\.(?:pdf|docx?|rtf|txt|pages)\b/gi) ?? [])];
  }
  // Custom dropdowns (react-select and similar) show the choice beside an empty text box.
  if (element.getAttribute("role") === "combobox" && !element.value) {
    const shown = text(element.closest("[class*='value-container'], [class*='ValueContainer']")?.innerText);
    if (shown && !/^select\b/i.test(shown)) return shown;
  }
  if ("value" in element && element.tagName !== "BUTTON") return text(element.value, 5000);
  return text(element.innerText, 1000);
}

function fields() {
  return [...document.querySelectorAll(FIELD_SELECTOR)].flatMap(element => {
    const type = (element.getAttribute("type") ?? "").toLowerCase();
    if (SKIPPED_TYPES.has(type)) return [];
    const label = labelFor(element);
    const secret = isSecret(element, label);
    return [{
      tag: element.tagName.toLowerCase(),
      type,
      role: element.getAttribute("role") ?? "",
      label,
      name: text(element.getAttribute("name")),
      id: text(element.id),
      automationId: text(element.closest("[data-automation-id]")?.getAttribute("data-automation-id")),
      required: element.required === true || element.getAttribute("aria-required") === "true",
      visible: visible(element),
      options: element.tagName === "SELECT" ? [...element.options].map(option => text(option.text)) : undefined,
      optionValue: type === "radio" || type === "checkbox" ? text(element.value) : undefined,
      value: type === "password" && element.value ? "[saved to Keychain]" : secret ? "[redacted]" : fieldValue(element, type)
    }];
  });
}

function pageHtml() {
  const clone = document.documentElement.cloneNode(true);
  clone.querySelectorAll("script, style, noscript, link, meta, svg").forEach(node => node.remove());
  clone.querySelectorAll("*").forEach(node => {
    for (const name of ["value", "style", "class", "srcdoc"]) node.removeAttribute(name);
  });
  const html = clone.outerHTML;
  return { html: html.slice(0, HTML_LIMIT), truncated: html.length > HTML_LIMIT };
}

function capture(trigger) {
  return {
    url: location.href,
    title: document.title,
    capturedAt: new Date().toISOString(),
    trigger,
    activeStep: text(document.querySelector("[data-automation-id='progressBarActiveStep']")?.innerText)
      .replace(/\b(?:current\s+)?step\s+\d+\s+of\s+\d+\b/gi, "").trim(),
    headings: [...document.querySelectorAll("h1, h2, h3, legend, [role='heading']")].map(node => text(node.innerText)).filter(Boolean).slice(0, 40),
    automationIds: [...new Set([...document.querySelectorAll("[data-automation-id]")].map(node => node.getAttribute("data-automation-id")))].slice(0, 400),
    fields: fields(),
    // Handed to the local helper for Keychain; it is removed before anything is saved.
    credentials: [...document.querySelectorAll("input[type='password']")].map(input => input.value).filter(Boolean).slice(0, 1).map(value => ({ value })),
    actions: actions.splice(0),
    ...pageHtml()
  };
}

// Action log: what the user did between captures, in order. Field contents are
// never logged here (the snapshot holds final values); secrets log nothing but the event.
const started = Date.now();
const actions = [];
const ACTION_LIMIT = 400;
const LOGGED_KEYS = new Set(["Enter", "Tab", "Escape", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Backspace", "Delete", "Home", "End", "PageDown", "PageUp", " "]);

function describe(element) {
  if (!(element instanceof Element)) return {};
  const field = element.closest(FIELD_SELECTOR);
  const option = element.closest("[role='option'], option, [role='menuitem'], [role='treeitem']");
  const listbox = option?.closest("[role='listbox'], [role='menu'], [role='tree'], select");
  const target = option ?? element.closest(ACTION_SELECTOR) ?? field ?? element;
  const secret = field ? isSecret(field) : false;
  // A popup list is usually tied back to its dropdown through aria-controls.
  const owner = listbox?.id ? document.querySelector(`[aria-controls="${CSS.escape(listbox.id)}"], [aria-owns="${CSS.escape(listbox.id)}"]`) : null;
  return {
    tag: target.tagName.toLowerCase(),
    role: target.getAttribute("role") ?? "",
    type: (target.getAttribute("type") ?? "").toLowerCase(),
    text: secret ? "" : text(target.innerText || target.getAttribute("aria-label") || "", 120),
    field: field ? labelFor(field) : "",
    list: owner ? labelFor(owner) : listbox ? text(listbox.getAttribute("aria-label") || (listbox.getAttribute("aria-labelledby") ?? "").split(/\s+/).map(id => id && document.getElementById(id)?.innerText).join(" "), 120) : "",
    automationId: text(target.closest("[data-automation-id]")?.getAttribute("data-automation-id"), 120),
    secret
  };
}

function log(kind, element, extra = {}) {
  actions.push({ at: Date.now() - started, kind, ...describe(element), ...extra });
  if (actions.length >= ACTION_LIMIT) send({ kind: "actions" });
}

const lastInput = new WeakMap();
document.addEventListener("input", event => {
  // One entry per burst of typing into a field, not one per keystroke.
  const field = event.target;
  const now = Date.now();
  if (now - (lastInput.get(field) ?? 0) > 2000) log(event.inputType === "insertFromPaste" ? "paste" : "type", field);
  lastInput.set(field, now);
}, true);
document.addEventListener("paste", event => log("paste", event.target), true);
document.addEventListener("change", event => {
  const field = event.target;
  const selected = field.tagName === "SELECT" ? [...field.selectedOptions].map(option => text(option.text)).join(", ") : undefined;
  log("change", field, { checked: typeof field.checked === "boolean" && /checkbox|radio/i.test(field.type) ? field.checked : undefined, selected: isSecret(field) ? undefined : selected });
}, true);
document.addEventListener("keydown", event => {
  if (LOGGED_KEYS.has(event.key)) log("key", event.target, { key: event.key === " " ? "Space" : event.key });
}, true);
let lastScroll = 0;
document.addEventListener("scroll", event => {
  const now = Date.now();
  if (now - lastScroll < 1000) return;
  lastScroll = now;
  const box = event.target instanceof Element ? event.target : document.scrollingElement;
  log("scroll", event.target instanceof Element ? event.target : null, { scrollTop: Math.round(box?.scrollTop ?? 0), inList: event.target instanceof Element && event.target.matches("[role='listbox'], [role='menu'], [role='listbox'] *") });
}, true);

function send(trigger) {
  try {
    chrome.runtime.sendMessage({ type: "RECORD_CAPTURE", capture: capture(trigger) }).catch(() => {});
  } catch { /* A reloaded extension leaves an orphaned recorder; it stays silent. */ }
}

// Capture phase so the snapshot holds the user's answers before the page advances.
document.addEventListener("click", event => {
  log("click", event.target, { x: Math.round(event.clientX), y: Math.round(event.clientY) });
  const action = event.target instanceof Element ? event.target.closest(ACTION_SELECTOR) : null;
  if (action) send({ kind: "click", label: text(action.innerText || action.getAttribute("aria-label") || action.value, 120) });
}, true);

// Single-page ATSs change steps without a navigation; watch for a new view.
let view = "";
const viewKey = () => `${location.href}|${text(document.querySelector("[data-automation-id='progressBarActiveStep']")?.innerText)}|${text(document.querySelector("h1, h2")?.innerText)}`;
setInterval(() => {
  const next = viewKey();
  if (next !== view) { view = next; send({ kind: "view" }); }
}, 1500);

globalThis.__internshipApplyRecorder = { capture, alive: () => Boolean(globalThis.chrome?.runtime?.id) };
})();
