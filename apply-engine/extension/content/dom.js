(function installDom(api) {
"use strict";
const { describeControl, normalizeQuestion } = api;
if (typeof describeControl !== "function" || typeof normalizeQuestion !== "function") throw new Error("CONTENT_DEPENDENCY_MISSING");
const CONTROL_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[role='combobox']",
  "[role='listbox']",
  "[role='radiogroup']",
  "[role='spinbutton']",
  "[role='radio']",
  "[role='checkbox']",
  "[role='switch']",
  "button[aria-haspopup='listbox']",
  "button[aria-haspopup='menu']"
].join(",");
const TRAP_WORDS = /\b(?:honeypot|honey pot|bot trap|bottrap|website url trap|leave (?:this|it) blank)\b/;
const DOCUMENT_EPOCH_ATTRIBUTE = "data-internship-apply-document-epoch";
const NODE_BINDING_ATTRIBUTE = "data-internship-apply-node-binding";
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const epochs = new WeakMap();
const nodeBindings = new WeakMap();
// File inputs that sites hide behind a styled "Select file" button. Only these may be bound
// while invisible; every other control must be visible to be bound or resolved.
const hiddenUploads = new WeakSet();

function isHiddenUploadInput(control) {
  return String(control?.tagName ?? "").toUpperCase() === "INPUT"
    && String(control?.type ?? control?.getAttribute?.("type") ?? "").toLowerCase() === "file"
    && control?.disabled !== true && control?.isConnected !== false;
}
let tokenSequence = 0;

function contentFailure(code) {
  const error = new Error(code);
  error.name = "ApplicationContentError";
  error.code = code;
  return error;
}

function compact(value, limit = 240) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function isVisibleControl(control, root = control?.ownerDocument ?? globalThis.document) {
  if (!control || control.disabled === true || control.hidden === true || control.readOnly === true || control.isConnected === false) return false;
  if (String(control.type ?? "").toLowerCase() === "hidden") return false;
  if (control.closest?.("[hidden], [inert], [aria-hidden='true']")) return false;
  if (control.getAttribute?.("aria-hidden") === "true" || control.getAttribute?.("aria-readonly") === "true" || control.getAttribute?.("inert") !== null) return false;
  try { if (control.matches?.(":disabled")) return false; } catch { return false; }
  try { if (typeof root?.contains === "function" && !root.contains(control)) return false; } catch { return false; }
  const style = root?.defaultView?.getComputedStyle?.(control);
  const drawn = !(style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || Number(style.opacity) === 0))
    && !(typeof control.getClientRects === "function"
      && (rects => rects.length === 0 || rects.every(rect => Number(rect?.width) === 0 && Number(rect?.height) === 0))([...control.getClientRects()]));
  if (drawn) return true;
  // Custom-styled radios and checkboxes (Workday) hide the input and draw its label instead;
  // the person operates the label, so a visible own label makes the input usable.
  const type = String(control.type ?? "").toLowerCase();
  if (type !== "radio" && type !== "checkbox") return false;
  return styledChoiceLabels(control, root).some(label => isVisibleControl(label, root));
}

function styledChoiceLabels(control, root) {
  const labels = [];
  try { labels.push(...(control.labels ?? [])); } catch { /* fixture controls */ }
  const id = compact(control?.id);
  if (id) {
    try { labels.push(...root.querySelectorAll(`label[for="${id.replace(/"/g, '\\"')}"]`)); } catch { /* invalid id */ }
  }
  return [...new Set(labels)].filter(label => label && label !== control && String(label.type ?? "").toLowerCase() !== "radio");
}

function ownLabel(control) {
  try {
    const labels = [...(control?.labels ?? [])]
      .map(label => compact(label?.innerText ?? label?.textContent))
      .filter(Boolean);
    if (labels.length) return labels.join(" ");
  } catch {
    // Fall through to explicit document and ancestor labels.
  }
  const id = compact(control?.id);
  if (id) {
    try {
      const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(id) : id.replace(/["\\]/g, "\\$&");
      const label = control?.ownerDocument?.querySelector?.(`label[for="${escaped}"]`);
      const value = compact(label?.innerText ?? label?.textContent);
      if (value) return value;
    } catch {
      // A malformed author-provided id is not a reason to fail the page scan.
    }
  }
  const ancestor = control?.closest?.("label");
  return compact(ancestor?.innerText ?? ancestor?.textContent);
}

function legend(control) {
  try {
    const fieldset = control?.closest?.("fieldset");
    return compact(fieldset?.querySelector?.(":scope > legend")?.innerText
      ?? fieldset?.querySelector?.(":scope > legend")?.textContent);
  } catch {
    return "";
  }
}

function structuralLabel(control) {
  let ancestor = control?.parentElement;
  for (let depth = 0; ancestor && depth < 5; depth += 1, ancestor = ancestor.parentElement) {
    if (["FORM", "BODY", "HTML"].includes(String(ancestor.tagName ?? "").toUpperCase())) break;
    let controls;
    try {
      controls = [...ancestor.querySelectorAll(CONTROL_SELECTOR)]
        .filter(candidate => isVisibleControl(candidate, control?.ownerDocument));
    } catch { return ""; }
    if (controls.length !== 1 || controls[0] !== control) continue;
    const children = [...(ancestor.children ?? [])];
    const branch = children.find(child => child === control || child?.contains?.(control));
    const branchIndex = children.indexOf(branch);
    if (branchIndex < 1) continue;
    const label = children.slice(0, branchIndex)
      .map(child => compact(child?.innerText ?? child?.textContent))
      .filter(Boolean)
      .join(" ");
    if (label && label.length <= 240) return label;
  }
  return "";
}

// The question a radio/checkbox group answers, when it is not a <legend>: Lever puts it in
// .application-question > .application-label; ARIA groups name it with aria-labelledby.
// The question label of a legend-less fieldset (Ashby): a direct <label> child that does not
// wrap an option input itself.
function fieldsetHeading(control) {
  try {
    const fieldset = control?.closest?.("fieldset");
    if (!fieldset || fieldset.querySelector?.(":scope > legend")) return null;
    return [...(fieldset.children ?? [])].find(child => String(child.tagName).toUpperCase() === "LABEL"
      && !child.querySelector?.("input, select, textarea")) ?? null;
  } catch { return null; }
}

function groupQuestion(control) {
  const type = String(control?.type ?? "").toLowerCase();
  if (type !== "radio" && type !== "checkbox") return "";
  try {
    const lever = control.closest?.(".application-question")?.querySelector?.(".application-label");
    if (lever) return compact(lever.innerText ?? lever.textContent);
    // Ashby: a legend-less fieldset whose question is a heading <label> child of the fieldset.
    const heading = fieldsetHeading(control);
    if (heading) return compact(heading.innerText ?? heading.textContent);
    const group = control.closest?.("[role='radiogroup'], [role='group']");
    const ids = compact(group?.getAttribute?.("aria-labelledby"));
    if (ids) {
      const doc = control.ownerDocument;
      return compact(ids.split(/\s+/).map(id => doc?.getElementById?.(id)?.textContent ?? "").join(" "));
    }
    const named = compact(group?.getAttribute?.("aria-label"));
    if (named) return named;
  } catch { /* fall through */ }
  return "";
}

function controlLabel(control) {
  return [...new Set([legend(control) || groupQuestion(control), ownLabel(control) || structuralLabel(control)].filter(Boolean))].join(" ");
}

// The question alone for a radio group (legend or group label), without its first option.
function radioGroupQuestion(control) {
  return legend(control) || groupQuestion(control);
}

function controlKind(control) {
  const role = compact(control?.getAttribute?.("role") ?? control?.role).toLowerCase();
  if (role) return role;
  const tag = String(control?.tagName ?? "").toLowerCase();
  // Workday renders selects as a popup button and multiselects as a search input.
  if (tag === "button" && ["listbox", "menu", "true"].includes(compact(control?.getAttribute?.("aria-haspopup")).toLowerCase())) return "combobox";
  if (tag === "input" && control?.closest?.("[data-automation-id='multiSelectContainer'], [data-uxi-widget-type='multiselect']")) return "combobox";
  if (tag === "select") return control?.multiple ? "select-multiple" : "select-one";
  if (tag === "textarea") return "textarea";
  return String(control?.type || "text").toLowerCase();
}

function describeDomControl(control, labelOverride) {
  const label = typeof labelOverride === "string" && labelOverride.trim() ? labelOverride : controlLabel(control);
  return describeControl({
    label,
    labels: label ? [{ textContent: label }] : control?.labels,
    name: control?.name,
    id: control?.id,
    placeholder: control?.placeholder,
    type: controlKind(control),
    required: control?.required === true || control?.getAttribute?.("aria-required") === "true",
    options: control?.options,
    getAttribute(name) {
      if (name === "aria-label") return control?.getAttribute?.("aria-label") ?? control?.ariaLabel ?? null;
      if (name === "autocomplete") return control?.getAttribute?.("autocomplete") ?? control?.autocomplete ?? null;
      if (name === "role") return control?.getAttribute?.("role") ?? control?.role ?? null;
      if (name === "required") return control?.getAttribute?.("required") ?? (control?.required ? "" : null);
      return control?.getAttribute?.(name) ?? null;
    }
  });
}

function isLikelyTrap(control, descriptor = describeDomControl(control)) {
  const evidence = normalizeQuestion([
    descriptor.label,
    descriptor.ariaLabel,
    descriptor.name,
    descriptor.id
  ].filter(Boolean).join(" "));
  return TRAP_WORDS.test(evidence);
}

function listControls(root = globalThis.document) {
  try {
    if (typeof root?.querySelectorAll !== "function") throw contentFailure("DOM_SCAN_FAILED");
    return [...root.querySelectorAll(CONTROL_SELECTOR)]
      .filter(control => isVisibleControl(control, root))
      .filter(control => !isLikelyTrap(control));
  } catch (error) {
    if (error?.code === "DOM_SCAN_FAILED") throw error;
    throw contentFailure("DOM_SCAN_FAILED");
  }
}

function opaqueToken() {
  tokenSequence += 1;
  const uuid = globalThis.crypto?.randomUUID?.().replace(/-/g, "_");
  if (uuid && OPAQUE_TOKEN.test(uuid)) return uuid;
  const entropy = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${tokenSequence.toString(36)}`;
  return (`iae_${entropy}_${"0".repeat(128)}`).slice(0, 40);
}

function documentEpoch(root) {
  if (!root || (typeof root !== "object" && typeof root !== "function")) throw contentFailure("DOCUMENT_BINDING_FAILED");
  const documentElement = root.documentElement;
  if (!documentElement || typeof documentElement.setAttribute !== "function" || typeof documentElement.getAttribute !== "function") {
    throw contentFailure("DOCUMENT_BINDING_FAILED");
  }
  let epoch = epochs.get(root);
  if (!epoch) {
    epoch = opaqueToken();
    epochs.set(root, epoch);
    try { documentElement.setAttribute(DOCUMENT_EPOCH_ATTRIBUTE, epoch); } catch { throw contentFailure("DOCUMENT_BINDING_FAILED"); }
  }
  if (documentElement.getAttribute(DOCUMENT_EPOCH_ATTRIBUTE) !== epoch) throw contentFailure("STALE_DOCUMENT_BINDING");
  return epoch;
}

function createNodeBinding(control, root = control?.ownerDocument ?? globalThis.document, { hiddenUpload = false } = {}) {
  const permittedHidden = hiddenUpload === true && isHiddenUploadInput(control);
  if ((!permittedHidden && !isVisibleControl(control, root)) || typeof control?.setAttribute !== "function") throw contentFailure("NODE_BINDING_FAILED");
  // (A visible but vaguely labelled file input may also be bound this way; nothing else changes.)
  if (permittedHidden) hiddenUploads.add(control);
  const epoch = documentEpoch(root);
  const prior = nodeBindings.get(control);
  if (prior) {
    if (prior.root !== root || prior.binding.documentEpoch !== epoch
      || control.getAttribute?.(NODE_BINDING_ATTRIBUTE) !== prior.binding.nodeToken) {
      throw contentFailure("STALE_NODE_BINDING");
    }
    resolveNodeBinding(root, prior.binding);
    return prior.binding;
  }
  const nodeToken = opaqueToken();
  try { control.setAttribute(NODE_BINDING_ATTRIBUTE, nodeToken); } catch { throw contentFailure("NODE_BINDING_FAILED"); }
  let matches;
  try { matches = [...root.querySelectorAll(`[${NODE_BINDING_ATTRIBUTE}="${nodeToken}"]`)]; }
  catch { throw contentFailure("NODE_BINDING_FAILED"); }
  if (matches.length !== 1 || matches[0] !== control) throw contentFailure("NODE_BINDING_FAILED");
  const binding = Object.freeze({ documentEpoch: epoch, nodeToken });
  nodeBindings.set(control, { root, binding });
  return binding;
}

function resolveNodeBinding(root, binding) {
  if (!binding || !OPAQUE_TOKEN.test(binding.documentEpoch) || !OPAQUE_TOKEN.test(binding.nodeToken)) {
    throw contentFailure("INVALID_NODE_BINDING");
  }
  if (root?.documentElement?.getAttribute?.(DOCUMENT_EPOCH_ATTRIBUTE) !== binding.documentEpoch) {
    throw contentFailure("STALE_DOCUMENT_BINDING");
  }
  let matches;
  try { matches = [...root.querySelectorAll(`[${NODE_BINDING_ATTRIBUTE}="${binding.nodeToken}"]`)]; }
  catch { throw contentFailure("NODE_BINDING_FAILED"); }
  if (matches.length !== 1 || (!isVisibleControl(matches[0], root) && !hiddenUploads.has(matches[0]))) throw contentFailure("STALE_NODE_BINDING");
  const trusted = nodeBindings.get(matches[0]);
  if (!trusted || trusted.root !== root || trusted.binding.documentEpoch !== binding.documentEpoch
    || trusted.binding.nodeToken !== binding.nodeToken) throw contentFailure("STALE_NODE_BINDING");
  return matches[0];
}

function publicDescriptor(control) {
  const descriptor = describeDomControl(control);
  return Object.freeze({
    label: controlLabel(control),
    kind: controlKind(control),
    required: descriptor.required,
    descriptor
  });
}

function pageInventory(root = globalThis.document) {
  const location = root?.location ?? {};
  return Object.freeze({
    page: Object.freeze({
      host: compact(location.hostname, 253),
      path: compact(location.pathname, 1024),
      title: compact(root?.title, 240)
    }),
    controls: Object.freeze(listControls(root).map(publicDescriptor))
  });
}

Object.assign(api, {
  fieldsetHeading,
  radioGroupQuestion,
  controlKind,
  controlLabel,
  contentFailure,
  createNodeBinding,
  describeDomControl,
  documentEpoch,
  isLikelyTrap,
  isVisibleControl,
  listControls,
  pageInventory,
  resolveNodeBinding
});

})(globalThis.InternshipApply ??= {});
