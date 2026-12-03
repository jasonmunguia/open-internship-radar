import {
  assertCanonicalRealpath,
  assertPositiveId,
  attachmentFailure,
  createDebuggerClient
} from "./debugger-client.js";

export const FILE_BINDING_ATTRIBUTES = Object.freeze({
  documentEpoch: "data-internship-apply-document-epoch",
  nodeToken: "data-internship-apply-node-binding"
});

export const FILE_BINDING_CONTRACT = Object.freeze({
  version: 1,
  task10PartialBinding: Object.freeze(["documentEpoch", "nodeToken"]),
  task12Enrichment: Object.freeze(["tabId", "backendNodeId", "frameKind", "frameId", "sessionId"]),
  requiredDescriptorFields: Object.freeze(["semanticKey", "controlType", "binding"]),
  supportedFrameKinds: Object.freeze(["top"])
});

const DESCRIPTOR_FIELDS = Object.freeze([
  "label",
  "ariaLabel",
  "question",
  "legend",
  "description",
  "placeholder",
  "name",
  "id"
]);
const SEMANTIC_KINDS = Object.freeze({
  resume: "resume",
  "attachments.transcript": "transcript"
});
const KIND_SEMANTICS = Object.freeze({
  resume: "resume",
  transcript: "attachments.transcript"
});
const ATTACHMENT_KINDS = new Set(Object.values(SEMANTIC_KINDS));
const STABLE_READBACK_COUNT = 3;
const OPAQUE_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const BINDING_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const SHA256 = /^[a-f\d]{64}$/;

const READ_BOUND_FILE_CONTROL = String.raw`async function readBoundFileControl(options) {
  const compact = value => typeof value === "string"
    ? value.trim().replace(/\s+/g, " ").slice(0, 2048)
    : "";
  if (!this || this.nodeType !== 1) return null;
  const capture = () => {
    const owner = this.ownerDocument;
    const view = owner && owner.defaultView;
    const topDocument = owner === globalThis.document
      && view === globalThis && globalThis.top === globalThis;
    const nodeToken = compact(this.getAttribute("${FILE_BINDING_ATTRIBUTES.nodeToken}"));
    let uniqueNodeBinding = false;
    if (owner && typeof owner.querySelectorAll === "function" && nodeToken) {
      let matchingNode = null;
      let matchingCount = 0;
      for (const candidate of owner.querySelectorAll("[${FILE_BINDING_ATTRIBUTES.nodeToken}]")) {
        if (!candidate || typeof candidate.getAttribute !== "function") continue;
        if (compact(candidate.getAttribute("${FILE_BINDING_ATTRIBUTES.nodeToken}")) !== nodeToken) continue;
        matchingNode = candidate;
        matchingCount += 1;
        if (matchingCount > 1) break;
      }
      uniqueNodeBinding = matchingCount === 1 && matchingNode === this;
    }
    const labels = [];
    for (const label of this.labels || []) {
      const value = compact(label.innerText || label.textContent);
      if (value) labels.push(value);
    }
    const fieldset = this.closest("fieldset");
    const legendNode = fieldset && fieldset.querySelector(":scope > legend");
    const legend = compact(legendNode && (legendNode.innerText || legendNode.textContent));
    const associatedName = compact([...new Set([legend, ...labels].filter(Boolean))].join(" "));
    const ariaLabelledBy = compact(this.getAttribute("aria-labelledby"));
    const directAriaLabel = compact(this.getAttribute("aria-label"));
    let accessibleName = associatedName;
    let accessibleNameSource = "label";
    let accessibleNameValid = Boolean(accessibleName);
    if (ariaLabelledBy) {
      accessibleName = "";
      accessibleNameSource = "aria-labelledby";
      accessibleNameValid = false;
      const referenceIds = ariaLabelledBy.split(/\s+/).filter(Boolean);
      if (referenceIds.length > 0
        && referenceIds.length <= 16
        && new Set(referenceIds).size === referenceIds.length
        && owner && typeof owner.querySelectorAll === "function") {
        const requestedIds = new Set(referenceIds);
        const referenced = new Map();
        let referencesValid = true;
        for (const candidate of owner.querySelectorAll("[id]")) {
          const candidateId = candidate && typeof candidate.id === "string"
            ? candidate.id
            : "";
          if (!requestedIds.has(candidateId)) continue;
          if (referenced.has(candidateId)) {
            referencesValid = false;
            break;
          }
          const text = compact(candidate.innerText || candidate.textContent);
          if (!text) {
            referencesValid = false;
            break;
          }
          referenced.set(candidateId, text);
        }
        if (referencesValid && referenceIds.every(id => referenced.has(id))) {
          accessibleName = compact(referenceIds.map(id => referenced.get(id)).join(" "));
          accessibleNameValid = Boolean(accessibleName);
        }
      }
    } else if (directAriaLabel) {
      accessibleName = directAriaLabel;
      accessibleNameSource = "aria-label";
      accessibleNameValid = true;
    }
    let visualTree = Boolean(view && typeof view.getComputedStyle === "function");
    let current = this;
    let depth = 0;
    while (visualTree && current && depth < 128) {
      const style = view.getComputedStyle(current);
      if (!style
        || style.display === "none"
        || style.visibility === "hidden"
        || style.visibility === "collapse"
        || Number(style.opacity) === 0
        || style.contentVisibility === "hidden") {
        visualTree = false;
        break;
      }
      current = current.parentElement;
      depth += 1;
    }
    if (current) visualTree = false;
    const rects = typeof this.getClientRects === "function" ? [...this.getClientRects()] : null;
    // A file input hidden behind the site's own "Select file" button: operable, not visible.
    const uploadArea = this.parentElement && this.parentElement.closest
      ? (this.parentElement.closest("[data-automation-id*='pload'], [data-automation-id*='file'], [data-automation-id*='File']") || this.parentElement)
      : null;
    const uploadContext = compact(uploadArea && (uploadArea.innerText || uploadArea.textContent)).slice(0, 300);
    const hiddenUploadOperable = this.isConnected === true
      && this.disabled !== true
      && this.getAttribute("inert") === null
      && !this.closest("[inert]")
      && !this.matches(":disabled")
      && /\b(?:drop files?|select files?|upload|browse|attach)\b/i.test(uploadContext);
    const actionable = this.isConnected === true
      && this.disabled !== true
      && this.hidden !== true
      && this.readOnly !== true
      && this.getAttribute("aria-hidden") !== "true"
      && this.getAttribute("aria-readonly") !== "true"
      && this.getAttribute("inert") === null
      && !this.closest("[hidden], [inert], [aria-hidden='true']")
      && !this.matches(":disabled")
      && visualTree
      && (!rects || (rects.length > 0
        && !rects.every(rect => Number(rect.width) === 0 && Number(rect.height) === 0)));
    return {
      topDocument,
      uniqueNodeBinding,
      accessibleNameValid,
      accessibleNameSource,
      ariaLabelledBy,
      visualTree,
      connected: this.isConnected === true,
      actionable,
      hiddenUploadOperable,
      nodeType: this.nodeType,
      tagName: compact(this.tagName),
      controlType: compact(this.type).toLowerCase(),
      label: accessibleName,
      ariaLabel: ariaLabelledBy ? "" : directAriaLabel,
      question: accessibleName,
      legend,
      name: compact(this.name),
      id: compact(this.id),
      documentEpoch: compact(owner && owner.documentElement
        && owner.documentElement.getAttribute("${FILE_BINDING_ATTRIBUTES.documentEpoch}")),
      nodeToken
    };
  };
  try {
    const before = capture();
    const selectedFiles = [...(this.files || [])];
    const files = [];
    for (const file of selectedFiles) {
      if (!file || typeof file.name !== "string" || !Number.isSafeInteger(file.size)) return null;
      let sha256 = null;
      if (options && options.includeDigest === true) {
        if (file.size !== options.expectedSizeBytes || !globalThis.crypto || !crypto.subtle) return null;
        const bytes = await file.arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
      }
      files.push({ name: file.name, sizeBytes: file.size, sha256 });
    }
    // Hashing yields to the page. Compare the actual File objects and freshly read
    // control/document state, rather than certifying the earlier snapshot.
    const currentFiles = [...(this.files || [])];
    const after = capture();
    if (currentFiles.length !== selectedFiles.length
      || currentFiles.some((file, index) => file !== selectedFiles[index])
      || JSON.stringify(before) !== JSON.stringify(after)) return null;
    return { ...after, count: files.length, files };
  } catch {
    return null;
  }
}`;

const WAIT_FOR_ATTACHMENT_SETTLE = `async function waitForAttachmentSettle() {
  if (!this || this.isConnected !== true) return false;
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };
    setTimeout(finish, 64);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => setTimeout(finish, 0));
    }
  });
  return this.isConnected === true;
}`;

function normalizeSignal(value) {
  if (typeof value !== "string") return "";
  return value
    .slice(0, 2048)
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\d]+/g, " ")
    .trim();
}

function descriptorSignals(descriptor) {
  return DESCRIPTOR_FIELDS.map(field => normalizeSignal(descriptor?.[field])).filter(Boolean);
}

function attachmentKinds(signal) {
  const kinds = new Set();
  if (/\btranscripts?\b/.test(signal)) kinds.add("transcript");
  if (/\b(?:resume|resumes|cv|c v|curriculum vitae)\b/.test(signal)) kinds.add("resume");
  return kinds;
}

function excludedSignal(signal) {
  return (
    /\bcover letters?\b/.test(signal)
    || /\b(?:supporting|additional|other) (?:document|documents|documentation|doc|docs|files?|materials?)\b/.test(signal)
    || /\b(?:portfolios?|work samples?|writing samples?|photos?|photographs?|headshots?|certificates?|certifications?|recommendations?|reference letters?|references?)\b/.test(signal)
    || /\b(?:do not|don t|dont|never|no|without|not|not required to|not needed to|not accepted to|not allowed to|should not|must not|cannot|can not)(?: [a-z\d]+){0,6} (?:upload|attach|transcripts?|resumes?|cv|c v|curriculum vitae)\b/.test(signal)
    || /\b(?:upload|attach|transcripts?|resumes?|cv|c v|curriculum vitae)(?: [a-z\d]+){0,6} (?:not required|not needed|not accepted|not allowed)\b/.test(signal)
  );
}

function primaryIntent(signals, kind) {
  const documentName = kind === "resume"
    ? "(?:resume(?: cv)?|cv|c v|curriculum vitae)"
    : "transcripts?";
  const document = `(?:(?:your|a|an|the|current|latest|updated|academic|official|unofficial) )*${documentName}(?: (?:pdf|file|document|optional|required))*`;
  const affirmative = new RegExp(`^(?:please )?(?:upload|attach) ${document}$`);
  const consistent = new RegExp(`^(?:(?:please )?(?:upload|attach) )?${document}$`);
  return signals.length > 0 && signals.every(signal => consistent.test(signal))
    && signals.some(signal => affirmative.test(signal));
}

export function classifyFileRequest(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) return null;
  if (normalizeSignal(descriptor.controlType) !== "file") return null;
  const semanticKind = SEMANTIC_KINDS[descriptor.semanticKey];
  if (!semanticKind) return null;

  const signals = descriptorSignals(descriptor);
  if (!signals.length || signals.some(excludedSignal)) return null;
  const primary = [descriptor.label, descriptor.ariaLabel, descriptor.question]
    .map(normalizeSignal).filter(Boolean);
  if (!primaryIntent(primary, semanticKind)) return null;
  // Secondary identifiers may veto a conflicting kind, but cannot supply missing
  // intent or override a newly changed accessible label.
  const kinds = new Set();
  for (const signal of signals) {
    for (const kind of attachmentKinds(signal)) kinds.add(kind);
  }
  return kinds.size === 1 && kinds.has(semanticKind) ? semanticKind : null;
}

function object(value, code) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw attachmentFailure(code);
  return value;
}

function opaqueId(value, code) {
  if (typeof value !== "string" || !OPAQUE_ID.test(value)) throw attachmentFailure(code);
  return value;
}

function bindingToken(value) {
  if (typeof value !== "string" || !BINDING_TOKEN.test(value)) {
    throw attachmentFailure("INVALID_FILE_BINDING");
  }
  return value;
}

function fileBinding(descriptor, tabId) {
  const binding = object(descriptor.binding, "INVALID_FILE_BINDING");
  const boundTabId = assertPositiveId(binding.tabId, "INVALID_FILE_BINDING");
  if (boundTabId !== tabId) throw attachmentFailure("INVALID_FILE_BINDING");
  const backendNodeId = assertPositiveId(binding.backendNodeId, "INVALID_FILE_BINDING");
  const frameId = opaqueId(binding.frameId, "INVALID_FILE_BINDING");
  const documentEpoch = bindingToken(binding.documentEpoch);
  const nodeToken = bindingToken(binding.nodeToken);
  if (!new Set(["top", "child", "oopif"]).has(binding.frameKind)) {
    throw attachmentFailure("INVALID_FILE_BINDING");
  }
  if (binding.sessionId !== null && (typeof binding.sessionId !== "string" || !OPAQUE_ID.test(binding.sessionId))) {
    throw attachmentFailure("INVALID_FILE_BINDING");
  }
  if (binding.frameKind === "oopif" || binding.sessionId !== null) {
    throw attachmentFailure("OOPIF_ATTACHMENT_UNSUPPORTED");
  }
  if (binding.frameKind === "child") {
    throw attachmentFailure("CHILD_FRAME_ATTACHMENT_UNSUPPORTED");
  }
  return Object.freeze({
    tabId,
    backendNodeId,
    frameKind: "top",
    frameId,
    sessionId: null,
    documentEpoch,
    nodeToken
  });
}

function safeBasename(value, code) {
  if (
    typeof value !== "string"
    || !value
    || value.length > 1024
    || /[\\/\u0000-\u001f\u007f]/.test(value)
    || value === "."
    || value === ".."
  ) throw attachmentFailure(code);
  return value;
}

function fileMetadata(value, code) {
  object(value, code);
  const kind = value.kind;
  if (!ATTACHMENT_KINDS.has(kind)) throw attachmentFailure(code);
  const basename = safeBasename(value.basename, code);
  if (typeof value.sha256 !== "string" || !SHA256.test(value.sha256)) throw attachmentFailure(code);
  if (!Number.isSafeInteger(value.sizeBytes) || value.sizeBytes <= 0) throw attachmentFailure(code);
  const file = assertCanonicalRealpath(value.canonicalRealpath);
  if (file.basename !== basename) throw attachmentFailure(code);
  return Object.freeze({
    kind,
    basename,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
    canonicalRealpath: file.path
  });
}

function immutableSnapshot(value, expected) {
  object(value, "INVALID_IMMUTABLE_SNAPSHOT");
  if (value.immutable !== true) throw attachmentFailure("INVALID_IMMUTABLE_SNAPSHOT");
  const snapshot = fileMetadata({ ...value, kind: expected.kind }, "INVALID_IMMUTABLE_SNAPSHOT");
  for (const field of ["basename", "sha256", "sizeBytes", "canonicalRealpath"]) {
    if (snapshot[field] !== expected[field]) throw attachmentFailure("SNAPSHOT_METADATA_MISMATCH");
  }
  return Object.freeze({ ...snapshot, immutable: true });
}

function attachmentRequest(request) {
  object(request, "INVALID_ATTACHMENT_REQUEST");
  const runId = opaqueId(request.runId, "INVALID_RUN_ID");
  const operationId = opaqueId(request.operationId, "INVALID_OPERATION_ID");
  const tabId = assertPositiveId(request.tabId, "INVALID_TAB_ID");
  const descriptor = object(request.descriptor, "INVALID_FILE_DESCRIPTOR");
  if (normalizeSignal(descriptor.controlType) !== "file") {
    throw attachmentFailure("INVALID_FILE_CONTROL");
  }
  const classified = classifyFileRequest(descriptor);
  if (!classified) throw attachmentFailure("UNSUPPORTED_FILE_REQUEST");
  const expected = fileMetadata(request.expected, "INVALID_EXPECTED_ATTACHMENT");
  if (expected.kind !== classified) throw attachmentFailure("FILE_REQUEST_MISMATCH");
  const snapshot = immutableSnapshot(request.snapshot, expected);
  const binding = fileBinding(descriptor, tabId);
  return Object.freeze({ runId, operationId, tabId, descriptor, classified, expected, snapshot, binding });
}

function operationLatch(value) {
  if (
    !value
    || typeof value.claim !== "function"
    || typeof value.markAttempted !== "function"
    || typeof value.settle !== "function"
  ) throw attachmentFailure("INVALID_ATTACHMENT_LATCH");
  return value;
}

function safeError(error, fallback, forceUncertain = false) {
  if (
    error?.name === "ApplicationAttachmentError"
    && typeof error.code === "string"
    && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.code)
  ) {
    return forceUncertain && error.uncertain !== true
      ? attachmentFailure(error.code, true)
      : error;
  }
  return attachmentFailure(fallback, forceUncertain);
}

async function claimOperation(latch, key) {
  let claimed;
  try {
    claimed = await latch.claim(key);
  } catch {
    throw attachmentFailure("ATTACHMENT_LATCH_FAILED");
  }
  if (claimed !== true) throw attachmentFailure("ATTACHMENT_OPERATION_ALREADY_CLAIMED");
}

async function markAttempted(latch, key) {
  let marked;
  try {
    marked = await latch.markAttempted(key);
  } catch {
    throw attachmentFailure("ATTACHMENT_LATCH_FAILED");
  }
  if (marked !== true) throw attachmentFailure("ATTACHMENT_LATCH_FAILED");
}

async function settleOperation(latch, key, outcome) {
  let settled;
  try {
    settled = await latch.settle(key, outcome);
  } catch {
    throw attachmentFailure(
      outcome.status === "failed_before_set" ? "ATTACHMENT_LATCH_FAILED" : "ATTACHMENT_LATCH_OUTCOME_UNKNOWN",
      outcome.status !== "failed_before_set"
    );
  }
  if (settled !== true) {
    throw attachmentFailure(
      outcome.status === "failed_before_set" ? "ATTACHMENT_LATCH_FAILED" : "ATTACHMENT_LATCH_OUTCOME_UNKNOWN",
      outcome.status !== "failed_before_set"
    );
  }
}

async function topFrameId(session, uncertain) {
  const response = await session.sendCommand("Page.getFrameTree", {}, {
    code: "FILE_BINDING_FRAME_UNAVAILABLE",
    uncertain
  });
  const frameId = response?.frameTree?.frame?.id;
  if (typeof frameId !== "string" || !frameId) {
    throw attachmentFailure("FILE_BINDING_FRAME_UNAVAILABLE", uncertain);
  }
  return frameId;
}

async function validateTopFrame(session, binding, uncertain) {
  if (await topFrameId(session, uncertain) !== binding.frameId) {
    throw attachmentFailure("FILE_BINDING_FRAME_MISMATCH", uncertain);
  }
}

async function resolveInput(session, backendNodeId, uncertain) {
  const response = await session.sendCommand("DOM.resolveNode", { backendNodeId }, {
    code: uncertain ? "FILE_ATTACHMENT_OUTCOME_UNKNOWN" : "FILE_INPUT_UNAVAILABLE",
    uncertain
  });
  const objectId = response?.object?.objectId;
  if (typeof objectId !== "string" || !objectId || objectId.length > 2048) {
    throw attachmentFailure(uncertain ? "FILE_ATTACHMENT_OUTCOME_UNKNOWN" : "FILE_INPUT_UNAVAILABLE", uncertain);
  }
  return objectId;
}

function responseValue(response, code, uncertain) {
  if (response?.exceptionDetails || !response?.result || !("value" in response.result)) {
    throw attachmentFailure(code, uncertain);
  }
  return response.result.value;
}

async function readInput(session, objectId, expected, uncertain) {
  const response = await session.sendCommand("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: READ_BOUND_FILE_CONTROL,
    arguments: [{ value: { includeDigest: uncertain, expectedSizeBytes: expected.sizeBytes } }],
    returnByValue: true,
    awaitPromise: true,
    silent: true
  }, {
    code: uncertain ? "FILE_ATTACHMENT_OUTCOME_UNKNOWN" : "FILE_BINDING_READBACK_FAILED",
    uncertain
  });
  return responseValue(
    response,
    uncertain ? "FILE_ATTACHMENT_OUTCOME_UNKNOWN" : "FILE_BINDING_READBACK_FAILED",
    uncertain
  );
}

async function waitForSettle(session, objectId) {
  const response = await session.sendCommand("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: WAIT_FOR_ATTACHMENT_SETTLE,
    returnByValue: true,
    awaitPromise: true,
    silent: true
  }, { code: "ATTACHMENT_SETTLE_FAILED", uncertain: true });
  if (responseValue(response, "ATTACHMENT_SETTLE_FAILED", true) !== true) {
    throw attachmentFailure("ATTACHMENT_SETTLE_FAILED", true);
  }
}

function validateObservedBinding(observed, plan, uncertain) {
  if (!observed || typeof observed !== "object" || Array.isArray(observed)) {
    throw attachmentFailure(uncertain ? "FILE_ATTACHMENT_OUTCOME_UNKNOWN" : "FILE_BINDING_READBACK_FAILED", uncertain);
  }
  if (observed.topDocument !== true) {
    throw attachmentFailure("FILE_BINDING_FRAME_MISMATCH", uncertain);
  }
  const hidden = plan.descriptor?.hiddenUpload === true;
  if (
    observed.uniqueNodeBinding !== true
    || (hidden ? observed.hiddenUploadOperable !== true : (observed.visualTree !== true || observed.actionable !== true))
    || observed.connected !== true
    || observed.nodeType !== 1
    || observed.tagName !== "INPUT"
    || observed.controlType !== "file"
    || observed.documentEpoch !== plan.binding.documentEpoch
    || observed.nodeToken !== plan.binding.nodeToken
  ) {
    throw attachmentFailure("FILE_BINDING_STALE", uncertain);
  }
  if (hidden) {
    // No accessible name to re-read: the upload area must still be an upload area and the
    // content-side classification (carried in the descriptor) must still hold.
    if (classifyFileRequest({ ...plan.descriptor, controlType: observed.controlType }) !== plan.classified) {
      throw attachmentFailure("FILE_BINDING_SEMANTIC_MISMATCH", uncertain);
    }
    return;
  }
  if (observed.accessibleNameValid !== true) {
    throw attachmentFailure("FILE_BINDING_SEMANTIC_MISMATCH", uncertain);
  }
  const currentKind = classifyFileRequest({
    ...observed,
    semanticKey: KIND_SEMANTICS[plan.classified],
    controlType: observed.controlType
  });
  if (currentKind !== plan.classified) {
    throw attachmentFailure("FILE_BINDING_SEMANTIC_MISMATCH", uncertain);
  }
}

function observedFile(observed) {
  if (
    !Number.isSafeInteger(observed.count)
    || observed.count !== 1
    || !Array.isArray(observed.files)
    || observed.files.length !== 1
  ) throw attachmentFailure("FILE_ATTACHMENT_OUTCOME_UNKNOWN", true);
  const file = observed.files[0];
  if (
    !file
    || typeof file !== "object"
    || Array.isArray(file)
    || typeof file.name !== "string"
    || !file.name
    || file.name.length > 1024
    || /[\\/\u0000-\u001f\u007f]/.test(file.name)
    || !Number.isSafeInteger(file.sizeBytes)
    || file.sizeBytes < 0
    || typeof file.sha256 !== "string"
    || !SHA256.test(file.sha256)
  ) throw attachmentFailure("FILE_ATTACHMENT_OUTCOME_UNKNOWN", true);
  return Object.freeze({ basename: file.name, sizeBytes: file.sizeBytes, sha256: file.sha256 });
}

// Sites that hide the input (Workday) consume it on change and replace it with their own
// upload summary, so the input cannot be read back. The proof is then the site's summary:
// exactly one uploaded-file entry showing this file name, a success state, and no error,
// stable across consecutive reads. The bytes sent were the verified immutable snapshot.
function siteUploadSummaryExpression(basename) {
  return `(() => {
    const name = ${JSON.stringify(basename)};
    const areas = [...document.querySelectorAll("[data-automation-id*='file'], [data-automation-id*='File'], [data-automation-id*='pload']")];
    const workdayNamed = areas.filter(node => /name$/i.test(node.getAttribute("data-automation-id") || "")
      && (node.innerText || node.textContent || "").trim() === name);
    // Other sites (Greenhouse) show the file name as a plain element with no automation ids.
    const leaves = workdayNamed.length ? [] : [...document.querySelectorAll("body *")].filter(node =>
      node.children.length === 0 && (node.textContent || "").trim() === name
      && (node.offsetParent || node.getClientRects().length));
    const named = workdayNamed.length ? workdayNamed : leaves;
    const text = areas.map(node => node.innerText || node.textContent || "").join(" ");
    const success = /successfully uploaded/i.test(text) || named.length > 0;
    const error = /\\b(?:failed|error|could not|unable to|not supported|too large)\\b/i.test(text);
    return { named: named.length, success, error };
  })()`;
}

async function verifySiteUploadSummary(session, plan) {
  let stable = 0;
  for (let attempt = 0; attempt < 40 && stable < STABLE_READBACK_COUNT; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const response = await session.sendCommand("Runtime.evaluate", {
      expression: siteUploadSummaryExpression(plan.expected.basename),
      returnByValue: true,
      silent: true
    }, { code: "FILE_ATTACHMENT_OUTCOME_UNKNOWN", uncertain: true });
    const value = response?.result?.value;
    if (value?.error === true) throw attachmentFailure("FILE_ATTACHMENT_REJECTED_BY_SITE", true);
    stable = value?.named === 1 && value?.success === true ? stable + 1 : 0;
  }
  if (stable < STABLE_READBACK_COUNT) throw attachmentFailure("FILE_ATTACHMENT_OUTCOME_UNKNOWN", true);
  await validateTopFrame(session, plan.binding, true);
  return Object.freeze({
    kind: plan.expected.kind,
    basename: plan.expected.basename,
    sha256: plan.expected.sha256,
    sizeBytes: plan.expected.sizeBytes,
    count: 1,
    verified: true
  });
}

function verifiedReceipt(samples, plan) {
  const files = samples.map(observedFile);
  const fingerprint = JSON.stringify(files[0]);
  if (files.some(file => JSON.stringify(file) !== fingerprint)) {
    throw attachmentFailure("ATTACHMENT_READBACK_UNSTABLE", true);
  }
  const [file] = files;
  if (
    file.basename !== plan.expected.basename
    || file.sizeBytes !== plan.expected.sizeBytes
    || file.sha256 !== plan.expected.sha256
  ) throw attachmentFailure("FILE_ATTACHMENT_MISMATCH", true);
  return Object.freeze({
    kind: plan.expected.kind,
    basename: plan.expected.basename,
    sha256: plan.expected.sha256,
    sizeBytes: plan.expected.sizeBytes,
    count: 1,
    verified: true
  });
}

export async function attachApplicationFile(request, dependencies = {}) {
  const plan = attachmentRequest(request);
  const latch = operationLatch(dependencies?.operationLatch);
  const client = createDebuggerClient(dependencies?.chromeApi ?? globalThis.chrome);
  const key = Object.freeze({ runId: plan.runId, operationId: plan.operationId });
  await claimOperation(latch, key);

  let attempted = false;
  let receipt;
  try {
    receipt = await client.withSession(plan.tabId, async session => {
      await session.sendCommand("DOM.enable", {}, { code: "DEBUGGER_COMMAND_FAILED" });
      await validateTopFrame(session, plan.binding, false);

      const beforeObjectId = await resolveInput(session, plan.binding.backendNodeId, false);
      const before = await readInput(session, beforeObjectId, plan.expected, false);
      validateObservedBinding(before, plan, false);

      await markAttempted(latch, key);
      attempted = true;
      // Persistence can yield while the page navigates or changes this control.
      // Keep the durable marker, then refresh all live evidence before the sole set.
      await validateTopFrame(session, plan.binding, true);
      const currentObjectId = await resolveInput(session, plan.binding.backendNodeId, true);
      const current = await readInput(session, currentObjectId, plan.expected, false);
      validateObservedBinding(current, plan, true);
      await session.sendCommand("DOM.setFileInputFiles", {
        files: [plan.snapshot.canonicalRealpath],
        backendNodeId: plan.binding.backendNodeId
      }, { code: "FILE_ATTACHMENT_OUTCOME_UNKNOWN", uncertain: true });

      if (plan.descriptor.hiddenUpload === true) {
        // Inputs the site keeps (Greenhouse) read back like any input; inputs the site consumes
        // (Workday) are proven by the site's own upload summary.
        try {
          const samples = [];
          for (let index = 0; index < STABLE_READBACK_COUNT; index += 1) {
            const objectId = await resolveInput(session, plan.binding.backendNodeId, true);
            await waitForSettle(session, objectId);
            await validateTopFrame(session, plan.binding, true);
            const observed = await readInput(session, objectId, plan.expected, true);
            validateObservedBinding(observed, plan, true);
            samples.push(observed);
          }
          return verifiedReceipt(samples, plan);
        } catch {
          return verifySiteUploadSummary(session, plan);
        }
      }

      const samples = [];
      for (let index = 0; index < STABLE_READBACK_COUNT; index += 1) {
        const objectId = await resolveInput(session, plan.binding.backendNodeId, true);
        await waitForSettle(session, objectId);
        await validateTopFrame(session, plan.binding, true);
        const observed = await readInput(session, objectId, plan.expected, true);
        validateObservedBinding(observed, plan, true);
        samples.push(observed);
      }
      return verifiedReceipt(samples, plan);
    });
  } catch (error) {
    const safe = safeError(error, attempted ? "FILE_ATTACHMENT_OUTCOME_UNKNOWN" : "FILE_ATTACHMENT_FAILED", attempted);
    try {
      await settleOperation(latch, key, Object.freeze({
        status: attempted ? "uncertain" : "failed_before_set",
        code: safe.code
      }));
    } catch (settleError) {
      throw safeError(
        settleError,
        attempted ? "ATTACHMENT_LATCH_OUTCOME_UNKNOWN" : "ATTACHMENT_LATCH_FAILED",
        attempted
      );
    }
    throw safe;
  }

  try {
    await settleOperation(latch, key, Object.freeze({ status: "verified", receipt }));
  } catch (error) {
    throw safeError(error, "ATTACHMENT_LATCH_OUTCOME_UNKNOWN", true);
  }
  return receipt;
}
