import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import vm from "node:vm";

import {
  FILE_BINDING_ATTRIBUTES,
  FILE_BINDING_CONTRACT,
  attachApplicationFile,
  classifyFileRequest
} from "../../extension/attachments.js";

const HASH = "a".repeat(64);
const BASENAME = "PM.pdf";
const REALPATH = `/private/application-files/${BASENAME}`;
const SIZE_BYTES = 1_234;
const DOCUMENT_EPOCH = "d".repeat(32);
const NODE_TOKEN = "n".repeat(32);
const FRAME_ID = "frame-root-42";

function validDescriptor(overrides = {}) {
  const binding = {
    tabId: 42,
    backendNodeId: 73,
    frameKind: "top",
    frameId: FRAME_ID,
    sessionId: null,
    documentEpoch: DOCUMENT_EPOCH,
    nodeToken: NODE_TOKEN,
    ...(overrides.binding ?? {})
  };
  return {
    semanticKey: "resume",
    controlType: "file",
    label: "Upload resume",
    ariaLabel: "",
    question: "Upload resume",
    name: "candidate_resume",
    id: "resume-upload",
    ...overrides,
    binding
  };
}

function validRequest(overrides = {}) {
  const expected = {
    kind: "resume",
    basename: BASENAME,
    sha256: HASH,
    sizeBytes: SIZE_BYTES,
    canonicalRealpath: REALPATH,
    ...(overrides.expected ?? {})
  };
  const snapshot = {
    immutable: true,
    basename: expected.basename,
    sha256: expected.sha256,
    sizeBytes: expected.sizeBytes,
    canonicalRealpath: expected.canonicalRealpath,
    ...(overrides.snapshot ?? {})
  };
  return {
    runId: "run-fixture-1",
    operationId: "attachment-op-1",
    tabId: 42,
    descriptor: validDescriptor(overrides.descriptor),
    expected,
    snapshot,
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => !["descriptor", "expected", "snapshot"].includes(key)))
  };
}

function observedNode(overrides = {}) {
  return {
    topDocument: true,
    uniqueNodeBinding: true,
    accessibleNameValid: true,
    visualTree: true,
    connected: true,
    actionable: true,
    nodeType: 1,
    tagName: "INPUT",
    controlType: "file",
    label: "Upload resume",
    ariaLabel: "",
    question: "Upload resume",
    name: "candidate_resume",
    id: "resume-upload",
    documentEpoch: DOCUMENT_EPOCH,
    nodeToken: NODE_TOKEN,
    count: 1,
    files: [{ name: BASENAME, sizeBytes: SIZE_BYTES, sha256: HASH }],
    ...overrides
  };
}

function fakeChrome({
  frameId = FRAME_ID,
  frameIds,
  preObserved = observedNode({ count: 0, files: [] }),
  postObserved = [observedNode(), observedNode(), observedNode()],
  attachError,
  detachError,
  commandError,
  timeline = [],
  summaries = [],
  siteSummaryDefault = { named: 1, success: true, error: false }
} = {}) {
  const siteSummary = [...summaries];
  const calls = [];
  const postQueue = [...postObserved];
  const frameQueue = Array.isArray(frameIds) ? [...frameIds] : null;
  let attached = false;
  const chrome = {
    debugger: {
      async attach(target, version) {
        calls.push(["attach", structuredClone(target), version]);
        timeline.push("debugger.attach");
        if (attachError) throw attachError;
        assert.equal(attached, false);
        attached = true;
      },
      async sendCommand(target, method, params = {}) {
        calls.push(["sendCommand", structuredClone(target), method, structuredClone(params)]);
        timeline.push(method);
        assert.equal(attached, true, `${method} must use the owned debugger session`);
        if (commandError === method || (typeof commandError === "function" && commandError(method, params))) {
          throw new Error(`private diagnostic for ${method} at ${REALPATH}`);
        }
        if (method === "Page.getFrameTree") {
          const currentFrameId = frameQueue?.shift() ?? frameId;
          return { frameTree: { frame: { id: currentFrameId, url: "https://jobs.fixture.example/apply" } } };
        }
        if (method === "Runtime.evaluate") {
          return { result: { type: "object", value: structuredClone(siteSummary.shift() ?? siteSummaryDefault) } };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `fixture-file-input-${calls.length}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          if (/waitForAttachmentSettle/.test(params.functionDeclaration)) {
            return { result: { type: "boolean", value: true } };
          }
          const value = params.arguments?.[0]?.value?.includeDigest === true
            ? (postQueue.shift() ?? postObserved.at(-1)) : preObserved;
          return { result: { type: "object", value: structuredClone(value) } };
        }
        return {};
      },
      async detach(target) {
        calls.push(["detach", structuredClone(target)]);
        timeline.push("debugger.detach");
        assert.equal(attached, true);
        if (detachError) throw detachError;
        attached = false;
      }
    }
  };
  return { chrome, calls, attached: () => attached };
}

function fakeLatch({ claimResult = true, failMethod, timeline = [] } = {}) {
  const calls = [];
  const claimed = new Set();
  return {
    calls,
    async claim(key) {
      calls.push(["claim", structuredClone(key)]);
      timeline.push("latch.claim");
      if (failMethod === "claim") throw new Error("private latch detail");
      const id = JSON.stringify(key);
      if (claimResult !== true || claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    async markAttempted(key) {
      calls.push(["markAttempted", structuredClone(key)]);
      timeline.push("latch.markAttempted");
      if (failMethod === "markAttempted") throw new Error("private latch detail");
      return true;
    },
    async settle(key, result) {
      calls.push(["settle", structuredClone(key), structuredClone(result)]);
      timeline.push(`latch.settle.${result.status}`);
      if (failMethod === "settle") throw new Error("private latch detail");
      return true;
    }
  };
}

function commandCalls(fake, method) {
  return fake.calls.filter(call => call[0] === "sendCommand" && call[2] === method);
}

async function rejectionCode(promise, code, { uncertain } = {}) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code);
    if (uncertain !== undefined) assert.equal(error.uncertain, uncertain);
    assert.equal(error.message, code);
    return true;
  });
}

test("classifies only explicit file upload intent with matching Task 10 semantics", () => {
  assert.equal(classifyFileRequest(validDescriptor()), "resume");
  assert.equal(classifyFileRequest(validDescriptor({
    semanticKey: "attachments.transcript",
    label: "Attach current transcript",
    question: "Attach current transcript",
    name: "academic_transcript",
    id: "transcript-upload"
  })), "transcript");
  for (const descriptor of [
    validDescriptor({ label: "Resume", question: "Resume", id: "resume-field" }),
    validDescriptor({ controlType: "text" }),
    validDescriptor({ semanticKey: "attachments.transcript" }),
    validDescriptor({ label: "Upload cover letter", question: "Upload cover letter" }),
    validDescriptor({ label: "Upload supporting documents", question: "Upload supporting documents" }),
    validDescriptor({ label: "Upload work samples", question: "Upload work samples" }),
    validDescriptor({ label: "Upload reference letters", question: "Upload reference letters" }),
    validDescriptor({ label: "Upload certificates", question: "Upload certificates" }),
    validDescriptor({ label: "Upload headshots", question: "Upload headshots" }),
    validDescriptor({ label: "Do not upload a resume", question: "Do not upload a resume" }),
    validDescriptor({ label: "Don't upload a resume", question: "Don't upload a resume" }),
    validDescriptor({ label: "You are not required to attach a resume", question: "You are not required to attach a resume" }),
    validDescriptor({ label: "No resume upload is needed", question: "No resume upload is needed" }),
    validDescriptor({ label: "Resume upload is not required", question: "Resume upload is not required" }),
    validDescriptor({ label: "Upload resume or transcript", question: "Upload resume or transcript" }),
    validDescriptor({ label: "Upload resume", ariaLabel: "Attach cover letter" }),
    null,
    "Upload resume"
  ]) assert.equal(classifyFileRequest(descriptor), null);
});

test("refuses unsafe descriptors and metadata before any debugger or latch side effect", async t => {
  const unsafe = [
    [validRequest({ descriptor: { label: "Upload cover letter", question: "Upload cover letter" } }), "UNSUPPORTED_FILE_REQUEST"],
    [validRequest({ descriptor: { label: "Upload supporting document", question: "Upload supporting document" } }), "UNSUPPORTED_FILE_REQUEST"],
    [validRequest({ descriptor: { label: "Do not upload a resume", question: "Do not upload a resume" } }), "UNSUPPORTED_FILE_REQUEST"],
    [validRequest({ descriptor: { controlType: "text" } }), "INVALID_FILE_CONTROL"],
    [validRequest({ expected: { kind: "transcript" } }), "FILE_REQUEST_MISMATCH"],
    [validRequest({ snapshot: { immutable: false } }), "INVALID_IMMUTABLE_SNAPSHOT"],
    [validRequest({ snapshot: { sha256: "b".repeat(64) } }), "SNAPSHOT_METADATA_MISMATCH"]
  ];
  for (const [index, [request, code]] of unsafe.entries()) {
    await t.test(String(index), async () => {
      const fake = fakeChrome();
      const latch = fakeLatch();
      await rejectionCode(attachApplicationFile(request, { chromeApi: fake.chrome, operationLatch: latch }), code, { uncertain: false });
      assert.deepEqual(fake.calls, []);
      assert.deepEqual(latch.calls, []);
    });
  }
});

test("rejects non-canonical paths and malformed immutable metadata before debugger attach", async () => {
  const badPaths = [
    "relative/PM.pdf", "/private//PM.pdf", "/private/./PM.pdf", "/private/../PM.pdf",
    "/private/PM.pdf/", "/private/bad\\name.pdf", "/private/bad\nname.pdf", "/private/bad\0name.pdf"
  ];
  for (const canonicalRealpath of badPaths) {
    const fake = fakeChrome();
    const latch = fakeLatch();
    const request = validRequest({ expected: { canonicalRealpath }, snapshot: { canonicalRealpath } });
    await rejectionCode(attachApplicationFile(request, { chromeApi: fake.chrome, operationLatch: latch }), "INVALID_FILE_PATH", { uncertain: false });
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(latch.calls, []);
  }
  for (const request of [
    validRequest({ expected: { basename: "Other.pdf" } }),
    validRequest({ expected: { sha256: "A".repeat(64) } }),
    validRequest({ expected: { sizeBytes: 0 } })
  ]) {
    const fake = fakeChrome();
    const latch = fakeLatch();
    await assert.rejects(attachApplicationFile(request, { chromeApi: fake.chrome, operationLatch: latch }));
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(latch.calls, []);
  }
});

test("explicitly refuses child and OOPIF bindings without silently targeting the top frame", async () => {
  for (const [binding, code] of [
    [{ frameKind: "child", frameId: "child-frame", sessionId: null }, "CHILD_FRAME_ATTACHMENT_UNSUPPORTED"],
    [{ frameKind: "oopif", frameId: "oopif-frame", sessionId: "child-session" }, "OOPIF_ATTACHMENT_UNSUPPORTED"]
  ]) {
    const fake = fakeChrome();
    const latch = fakeLatch();
    await rejectionCode(attachApplicationFile(validRequest({ descriptor: { binding } }), { chromeApi: fake.chrome, operationLatch: latch }), code, { uncertain: false });
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(latch.calls, []);
  }
});

test("atomically binds, sets exactly once, and verifies stable hash/size readback", async () => {
  const timeline = [];
  const fake = fakeChrome({ timeline });
  const latch = fakeLatch({ timeline });
  const receipt = await attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch });
  assert.deepEqual(receipt, { kind: "resume", basename: BASENAME, sha256: HASH, sizeBytes: SIZE_BYTES, count: 1, verified: true });
  assert.equal(JSON.stringify(receipt).includes(REALPATH), false);
  assert.equal(JSON.stringify(receipt).includes(NODE_TOKEN), false);
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
  assert.deepEqual(commandCalls(fake, "DOM.setFileInputFiles")[0][3], { files: [REALPATH], backendNodeId: 73 });
  assert.equal(commandCalls(fake, "Page.getFrameTree").length, 5);
  assert.equal(commandCalls(fake, "DOM.resolveNode").length, 5);
  assert.equal(commandCalls(fake, "Runtime.callFunctionOn").filter(call => /waitForAttachmentSettle/.test(call[3].functionDeclaration)).length, 3);
  assert.equal(commandCalls(fake, "Runtime.callFunctionOn").filter(call => /readBoundFileControl/.test(call[3].functionDeclaration)).length, 5);
  assert.ok(timeline.indexOf("latch.markAttempted") < timeline.indexOf("DOM.setFileInputFiles"));
  assert.deepEqual(latch.calls.at(-1)[2], { status: "verified", receipt });
  assert.equal(fake.calls.at(-1)[0], "detach");
  assert.equal(fake.attached(), false);
  const read = commandCalls(fake, "Runtime.callFunctionOn").find(call => /readBoundFileControl/.test(call[3].functionDeclaration));
  assert.match(read[3].functionDeclaration, /crypto\.subtle\.digest/);
  assert.match(read[3].functionDeclaration, /isConnected/);
  const wait = commandCalls(fake, "Runtime.callFunctionOn").find(call => /waitForAttachmentSettle/.test(call[3].functionDeclaration));
  assert.match(wait[3].functionDeclaration, /requestAnimationFrame/);
  assert.match(wait[3].functionDeclaration, /setTimeout/);
  assert.deepEqual(FILE_BINDING_ATTRIBUTES, {
    documentEpoch: "data-internship-apply-document-epoch",
    nodeToken: "data-internship-apply-node-binding"
  });
  assert.deepEqual(FILE_BINDING_CONTRACT, {
    version: 1,
    task10PartialBinding: ["documentEpoch", "nodeToken"],
    task12Enrichment: ["tabId", "backendNodeId", "frameKind", "frameId", "sessionId"],
    requiredDescriptorFields: ["semanticKey", "controlType", "binding"],
    supportedFrameKinds: ["top"]
  });
});

test("uses the same atomic contract for an explicitly matched transcript", async () => {
  const transcriptBasename = "Current Transcript.pdf";
  const transcriptPath = `/private/application-files/${transcriptBasename}`;
  const descriptor = {
    semanticKey: "attachments.transcript",
    label: "Attach current transcript",
    question: "Attach current transcript",
    name: "academic_transcript",
    id: "transcript-upload"
  };
  const transcriptNode = observedNode({
    label: descriptor.label,
    question: descriptor.question,
    name: descriptor.name,
    id: descriptor.id,
    files: [{ name: transcriptBasename, sizeBytes: SIZE_BYTES, sha256: HASH }]
  });
  const fake = fakeChrome({
    preObserved: { ...transcriptNode, count: 0, files: [] },
    postObserved: [transcriptNode, transcriptNode, transcriptNode]
  });
  const request = validRequest({
    descriptor,
    expected: { kind: "transcript", basename: transcriptBasename, canonicalRealpath: transcriptPath }
  });

  const receipt = await attachApplicationFile(request, { chromeApi: fake.chrome, operationLatch: fakeLatch() });
  assert.deepEqual(receipt, {
    kind: "transcript",
    basename: transcriptBasename,
    sha256: HASH,
    sizeBytes: SIZE_BYTES,
    count: 1,
    verified: true
  });
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
});

test("revalidates current semantic binding immediately before set", async () => {
  const fake = fakeChrome({ preObserved: observedNode({ label: "Upload cover letter", question: "Upload cover letter", count: 0, files: [] }) });
  const latch = fakeLatch();
  await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), "FILE_BINDING_SEMANTIC_MISMATCH", { uncertain: false });
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 0);
  assert.equal(latch.calls.some(call => call[0] === "markAttempted"), false);
  assert.equal(latch.calls.at(-1)[2].status, "failed_before_set");
  assert.equal(fake.calls.at(-1)[0], "detach");
});

test("rejects a stale document epoch or node token before set", async () => {
  for (const preObserved of [
    observedNode({ documentEpoch: "x".repeat(32), count: 0, files: [] }),
    observedNode({ nodeToken: "x".repeat(32), count: 0, files: [] }),
    observedNode({ connected: false, count: 0, files: [] }),
    observedNode({ actionable: false, count: 0, files: [] })
  ]) {
    const fake = fakeChrome({ preObserved });
    const latch = fakeLatch();
    await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), "FILE_BINDING_STALE", { uncertain: false });
    assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 0);
  }
});

test("validates the top-frame identity before resolving or setting a file", async () => {
  const fake = fakeChrome({ frameId: "different-top-frame" });
  const latch = fakeLatch();
  await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), "FILE_BINDING_FRAME_MISMATCH", { uncertain: false });
  assert.equal(commandCalls(fake, "DOM.resolveNode").length, 0);
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 0);
  assert.equal(latch.calls.at(-1)[2].status, "failed_before_set");
});

test("revalidates the top-frame identity after the one set attempt", async () => {
  const fake = fakeChrome({ frameIds: [FRAME_ID, FRAME_ID, "replacement-frame"] });
  const latch = fakeLatch();
  await rejectionCode(
    attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }),
    "FILE_BINDING_FRAME_MISMATCH",
    { uncertain: true }
  );
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
  assert.equal(latch.calls.at(-1)[2].status, "uncertain");
});

test("post-set binding changes and unstable readbacks fail uncertain after one set", async t => {
  const cases = [
    [[observedNode(), observedNode({ nodeToken: "x".repeat(32) }), observedNode()], "FILE_BINDING_STALE"],
    [[observedNode({ actionable: false }), observedNode(), observedNode()], "FILE_BINDING_STALE"],
    [[observedNode(), observedNode({ label: "Upload cover letter", question: "Upload cover letter" }), observedNode()], "FILE_BINDING_SEMANTIC_MISMATCH"],
    [[observedNode(), observedNode({ files: [{ name: "Other.pdf", sizeBytes: SIZE_BYTES, sha256: HASH }] }), observedNode()], "ATTACHMENT_READBACK_UNSTABLE"],
    [[
      observedNode({ files: [{ name: BASENAME, sizeBytes: SIZE_BYTES, sha256: "b".repeat(64) }] }),
      observedNode({ files: [{ name: BASENAME, sizeBytes: SIZE_BYTES, sha256: "b".repeat(64) }] }),
      observedNode({ files: [{ name: BASENAME, sizeBytes: SIZE_BYTES, sha256: "b".repeat(64) }] })
    ], "FILE_ATTACHMENT_MISMATCH"]
  ];
  for (const [index, [postObserved, code]] of cases.entries()) {
    await t.test(String(index), async () => {
      const fake = fakeChrome({ postObserved });
      const latch = fakeLatch();
      await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), code, { uncertain: true });
      assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
      assert.equal(latch.calls.at(-1)[2].status, "uncertain");
      assert.equal(fake.calls.at(-1)[0], "detach");
    });
  }
});

test("durable latch blocks every replay of an operation, including uncertain set outcomes", async () => {
  const fake = fakeChrome({ commandError: method => method === "DOM.setFileInputFiles" });
  const latch = fakeLatch();
  const request = validRequest();
  await rejectionCode(attachApplicationFile(request, { chromeApi: fake.chrome, operationLatch: latch }), "FILE_ATTACHMENT_OUTCOME_UNKNOWN", { uncertain: true });
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
  assert.equal(latch.calls.at(-1)[2].status, "uncertain");
  await rejectionCode(attachApplicationFile(request, { chromeApi: fake.chrome, operationLatch: latch }), "ATTACHMENT_OPERATION_ALREADY_CLAIMED", { uncertain: false });
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
  assert.equal(fake.calls.filter(call => call[0] === "attach").length, 1);
});

test("attach and pre-set CDP failures are typed, redacted, and never set a file", async t => {
  const cases = [
    [{ attachError: new Error("Another debugger is already attached: private") }, "DEBUGGER_ALREADY_ATTACHED"],
    [{ attachError: new Error(`private attach diagnostic ${REALPATH}`) }, "DEBUGGER_ATTACH_FAILED"],
    [{ commandError: "DOM.enable" }, "DEBUGGER_COMMAND_FAILED"],
    [{ commandError: "Page.getFrameTree" }, "FILE_BINDING_FRAME_UNAVAILABLE"],
    [{ commandError: "DOM.resolveNode" }, "FILE_INPUT_UNAVAILABLE"],
    [{ commandError: "Runtime.callFunctionOn" }, "FILE_BINDING_READBACK_FAILED"]
  ];
  for (const [index, [options, code]] of cases.entries()) {
    await t.test(String(index), async () => {
      const fake = fakeChrome(options);
      const latch = fakeLatch();
      await rejectionCode(
        attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }),
        code,
        { uncertain: false }
      );
      assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 0);
      assert.equal(latch.calls.at(-1)[2].status, "failed_before_set");
    });
  }
});

test("unknown post-set readbacks fail uncertain after exactly one set", async () => {
  for (const postObserved of [
    [null, null, null],
    [observedNode({ files: [{ name: BASENAME, sizeBytes: SIZE_BYTES, sha256: null }] })]
  ]) {
    const fake = fakeChrome({ postObserved });
    const latch = fakeLatch();
    await rejectionCode(
      attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }),
      "FILE_ATTACHMENT_OUTCOME_UNKNOWN",
      { uncertain: true }
    );
    assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
    assert.equal(latch.calls.at(-1)[2].status, "uncertain");
    assert.equal(fake.calls.at(-1)[0], "detach");
  }
});

test("duplicate run/operation keys are rejected before debugger attachment", async () => {
  const fake = fakeChrome();
  const latch = fakeLatch({ claimResult: false });
  await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), "ATTACHMENT_OPERATION_ALREADY_CLAIMED", { uncertain: false });
  assert.deepEqual(fake.calls, []);
});

test("latch must durably mark attempted before the file-set command", async () => {
  const fake = fakeChrome();
  const latch = fakeLatch({ failMethod: "markAttempted" });
  await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), "ATTACHMENT_LATCH_FAILED", { uncertain: false });
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 0);
  assert.equal(fake.calls.at(-1)[0], "detach");
});

test("detach and durable-settle failures remain uncertain and redact diagnostics", async t => {
  await t.test("detach", async () => {
    const fake = fakeChrome({ detachError: new Error(`private detach ${REALPATH}`) });
    const latch = fakeLatch();
    await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), "DEBUGGER_DETACH_FAILED", { uncertain: true });
    assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
    assert.equal(latch.calls.at(-1)[2].status, "uncertain");
  });
  await t.test("settle", async () => {
    const fake = fakeChrome();
    const latch = fakeLatch({ failMethod: "settle" });
    await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome, operationLatch: latch }), "ATTACHMENT_LATCH_OUTCOME_UNKNOWN", { uncertain: true });
    assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);
  });
});

test("malformed operation and binding inputs fail before side effects", async () => {
  const requests = [
    validRequest({ runId: "bad\nrun" }),
    validRequest({ operationId: "" }),
    validRequest({ tabId: 0 }),
    validRequest({ descriptor: { binding: { tabId: 99 } } }),
    validRequest({ descriptor: { binding: { backendNodeId: -1 } } }),
    validRequest({ descriptor: { binding: { documentEpoch: "short" } } }),
    validRequest({ descriptor: { binding: { nodeToken: "bad/token" } } })
  ];
  for (const request of requests) {
    const fake = fakeChrome();
    const latch = fakeLatch();
    await assert.rejects(attachApplicationFile(request, { chromeApi: fake.chrome, operationLatch: latch }), error => /^INVALID_/.test(error.code));
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(latch.calls, []);
  }
});

test("requires an explicit durable latch dependency", async () => {
  const fake = fakeChrome();
  await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: fake.chrome }), "INVALID_ATTACHMENT_LATCH", { uncertain: false });
  assert.deepEqual(fake.calls, []);
});

// Execute the production CDP functions, including their real asynchronous hashing,
// against a small synthetic DOM. The transport alone is substituted.
function executingChrome({
  childFrame = false,
  foreignDocument = false,
  associatedLabel = "Upload resume",
  ariaLabelledByText = null,
  ancestorOpacity = "1",
  duplicateBinding = false,
  onMark,
  onDigest
} = {}) {
  const bytes = new TextEncoder().encode("Synthetic fixture file bytes");
  const file = new File([bytes], BASENAME, { type: "application/pdf" });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const request = validRequest({ expected: { sha256, sizeBytes: bytes.length } });
  const calls = [];
  const documentAttributes = new Map([[FILE_BINDING_ATTRIBUTES.documentEpoch, DOCUMENT_EPOCH]]);
  const attributes = new Map([[FILE_BINDING_ATTRIBUTES.nodeToken, NODE_TOKEN]]);
  const labelledNode = ariaLabelledByText === null
    ? null
    : { id: "current-file-label", textContent: ariaLabelledByText };
  const boundNodes = [];
  const identifiedNodes = labelledNode ? [labelledNode] : [];
  const document = {
    documentElement: { getAttribute: name => documentAttributes.get(name) ?? null },
    getElementById: id => identifiedNodes.find(candidate => candidate.id === id) ?? null,
    querySelectorAll(selector) {
      if (selector === `[${FILE_BINDING_ATTRIBUTES.nodeToken}]`) return boundNodes;
      if (selector === "[id]") return identifiedNodes;
      return [];
    }
  };
  const ancestor = { nodeType: 1, parentElement: null, opacity: ancestorOpacity };
  const context = vm.createContext({
    document,
    crypto: webcrypto,
    setTimeout,
    requestAnimationFrame: callback => setTimeout(callback, 0),
    getComputedStyle: candidate => ({
      display: "block",
      visibility: "visible",
      opacity: candidate === ancestor ? ancestor.opacity : "1"
    })
  });
  const window = vm.runInContext("globalThis", context);
  window.top = childFrame ? {} : window;
  document.defaultView = window;
  const node = {
    nodeType: 1, tagName: "INPUT", type: "file", isConnected: true,
    disabled: false, hidden: false, readOnly: false,
    ownerDocument: foreignDocument ? { ...document } : document,
    parentElement: ancestor,
    labels: [{ innerText: associatedLabel }], name: "candidate_resume", id: "resume-upload", files: [],
    getAttribute: name => name === "aria-labelledby" && labelledNode
      ? labelledNode.id
      : attributes.get(name) ?? null,
    closest: () => null,
    matches: () => false,
    getClientRects: () => [{ width: 100, height: 30 }]
  };
  const cloneBoundNode = () => ({
    ...node,
    labels: [...node.labels],
    files: [...node.files]
  });
  boundNodes.push(node);
  if (duplicateBinding) boundNodes.push(cloneBoundNode());
  let digestCount = 0;
  const originalRead = file.arrayBuffer.bind(file);
  file.arrayBuffer = async () => {
    const result = await originalRead();
    digestCount += 1;
    await onDigest?.({
      node,
      file,
      count: digestCount,
      documentAttributes,
      attributes,
      window,
      ancestor,
      labelledNode,
      boundNodes,
      cloneBoundNode
    });
    return result;
  };
  let attached = false;
  const chromeApi = { debugger: {
    async attach() { attached = true; },
    async detach() { attached = false; },
    async sendCommand(target, method, params = {}) {
      assert.equal(attached, true);
      calls.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: FRAME_ID } } };
      if (method === "DOM.resolveNode") return { object: { objectId: "synthetic-live-node" } };
      if (method === "DOM.setFileInputFiles") { node.files = [file]; return {}; }
      if (method === "Runtime.callFunctionOn") {
        const callable = vm.runInContext(`(${params.functionDeclaration})`, context);
        return { result: { value: await callable.call(node, params.arguments?.[0]?.value) } };
      }
      return {};
    }
  } };
  const latch = fakeLatch();
  const originalMark = latch.markAttempted.bind(latch);
  latch.markAttempted = async key => {
    const result = await originalMark(key);
    await onMark?.({
      node,
      attributes,
      documentAttributes,
      window,
      ancestor,
      labelledNode,
      boundNodes,
      cloneBoundNode
    });
    return result;
  };
  return {
    request,
    node,
    calls,
    latch,
    chromeApi,
    ancestor,
    labelledNode,
    boundNodes,
    cloneBoundNode,
    attached: () => attached
  };
}

test("executed readback proves the node owns the permitted top-frame document", async () => {
  for (const options of [{ childFrame: true }, { foreignDocument: true }]) {
    const fake = executingChrome(options);
    await assert.rejects(attachApplicationFile(fake.request, { chromeApi: fake.chromeApi, operationLatch: fake.latch }), error => {
      assert.equal(error.uncertain, false);
      return /^FILE_BINDING_/.test(error.code);
    });
    assert.equal(fake.calls.includes("DOM.setFileInputFiles"), false);
    assert.equal(fake.attached(), false);
  }
  const top = executingChrome();
  const receipt = await attachApplicationFile(top.request, { chromeApi: top.chromeApi, operationLatch: top.latch });
  assert.equal(receipt.verified, true);
  assert.equal(receipt.sha256, top.request.expected.sha256);
});

test("executed binding requires one document-wide node-token owner", async () => {
  const duplicated = executingChrome({ duplicateBinding: true });
  await rejectionCode(
    attachApplicationFile(duplicated.request, { chromeApi: duplicated.chromeApi, operationLatch: duplicated.latch }),
    "FILE_BINDING_STALE",
    { uncertain: false }
  );
  assert.equal(duplicated.calls.includes("DOM.setFileInputFiles"), false);

  const copiedDuringPersistence = executingChrome({
    onMark: ({ boundNodes, cloneBoundNode }) => { boundNodes.push(cloneBoundNode()); }
  });
  await rejectionCode(
    attachApplicationFile(copiedDuringPersistence.request, {
      chromeApi: copiedDuringPersistence.chromeApi,
      operationLatch: copiedDuringPersistence.latch
    }),
    "FILE_BINDING_STALE",
    { uncertain: true }
  );
  assert.equal(copiedDuringPersistence.calls.includes("DOM.setFileInputFiles"), false);
});

test("aria-labelledby is the authoritative current accessible name", async () => {
  const conflicting = executingChrome({
    associatedLabel: "Upload resume",
    ariaLabelledByText: "Upload cover letter"
  });
  await rejectionCode(
    attachApplicationFile(conflicting.request, { chromeApi: conflicting.chromeApi, operationLatch: conflicting.latch }),
    "FILE_BINDING_SEMANTIC_MISMATCH",
    { uncertain: false }
  );
  assert.equal(conflicting.calls.includes("DOM.setFileInputFiles"), false);

  const authoritative = executingChrome({
    associatedLabel: "Upload cover letter",
    ariaLabelledByText: "Upload resume"
  });
  const receipt = await attachApplicationFile(authoritative.request, {
    chromeApi: authoritative.chromeApi,
    operationLatch: authoritative.latch
  });
  assert.equal(receipt.verified, true);
});

test("ancestor opacity is part of live attachment actionability", async () => {
  const hidden = executingChrome({ ancestorOpacity: "0" });
  await rejectionCode(
    attachApplicationFile(hidden.request, { chromeApi: hidden.chromeApi, operationLatch: hidden.latch }),
    "FILE_BINDING_STALE",
    { uncertain: false }
  );
  assert.equal(hidden.calls.includes("DOM.setFileInputFiles"), false);
});

test("current primary file intent cannot be supplied by stale identifiers or another stale label", async () => {
  for (const overrides of [
    { label: "Upload tax records", question: "Upload tax records" },
    { label: "Upload tax records", question: "Upload resume", ariaLabel: "Upload resume" },
    { label: "Resume already uploaded. Upload tax records", question: "Resume already uploaded. Upload tax records" },
    { label: "Upload resume and tax records", question: "Upload resume and tax records" },
    { label: "Resume", question: "Resume" }
  ]) assert.equal(classifyFileRequest(validDescriptor(overrides)), null);
  const fake = executingChrome();
  fake.node.labels = [{ innerText: "Upload tax records" }];
  await rejectionCode(attachApplicationFile(fake.request, { chromeApi: fake.chromeApi, operationLatch: fake.latch }), "FILE_BINDING_SEMANTIC_MISMATCH", { uncertain: false });
  assert.equal(fake.calls.includes("DOM.setFileInputFiles"), false);
});

test("executed live binding is revalidated after durable persistence and before set", async () => {
  const fake = executingChrome({ onMark: async ({ node }) => { node.labels = [{ innerText: "Upload cover letter" }]; } });
  await rejectionCode(attachApplicationFile(fake.request, { chromeApi: fake.chromeApi, operationLatch: fake.latch }), "FILE_BINDING_SEMANTIC_MISMATCH", { uncertain: true });
  assert.equal(fake.calls.includes("DOM.setFileInputFiles"), false);
  assert.equal(fake.latch.calls.at(-1)[2].status, "uncertain");
  assert.equal(fake.attached(), false);
});

test("executed final digest rejects live file replacement, disablement, and binding mutation", async t => {
  const mutations = {
    replacement: ({ node, file }) => { node.files = [new File([new Uint8Array(file.size)], file.name)]; },
    disablement: ({ node }) => { node.disabled = true; },
    label: ({ node }) => { node.labels = [{ innerText: "Upload tax records" }]; },
    labelledBy: ({ labelledNode }) => { if (labelledNode) labelledNode.textContent = "Upload tax records"; },
    duplicate: ({ boundNodes, cloneBoundNode }) => { boundNodes.push(cloneBoundNode()); },
    ancestorOpacity: ({ ancestor }) => { ancestor.opacity = "0"; },
    token: ({ attributes }) => { attributes.set(FILE_BINDING_ATTRIBUTES.nodeToken, "x".repeat(32)); },
    document: ({ documentAttributes }) => { documentAttributes.set(FILE_BINDING_ATTRIBUTES.documentEpoch, "x".repeat(32)); }
  };
  for (const [name, mutate] of Object.entries(mutations)) await t.test(name, async () => {
    const fake = executingChrome({
      ariaLabelledByText: name === "labelledBy" ? "Upload resume" : null,
      onDigest: state => {
        if (state.count === 3) mutate(state);
      }
    });
    await assert.rejects(attachApplicationFile(fake.request, { chromeApi: fake.chromeApi, operationLatch: fake.latch }), error => {
      assert.equal(error.uncertain, true);
      assert.equal(error.message, error.code);
      return true;
    });
    assert.equal(fake.calls.filter(method => method === "DOM.setFileInputFiles").length, 1);
    assert.equal(fake.latch.calls.at(-1)[2].status, "uncertain");
    assert.equal(fake.attached(), false);
  });
});

test("a hidden upload input behind the site's Select-file button attaches on operability, not visibility", async () => {
  const hiddenObserved = overrides => observedNode({
    visualTree: false, actionable: false, accessibleNameValid: false, hiddenUploadOperable: true,
    label: "", question: "", name: "", id: "", ...overrides
  });
  const descriptor = { hiddenUpload: true, label: "Upload resume", question: "Upload resume", name: "", id: "" };
  const fake = fakeChrome({
    preObserved: hiddenObserved({ count: 0, files: [] }),
    postObserved: [hiddenObserved(), hiddenObserved(), hiddenObserved()]
  });
  const receipt = await attachApplicationFile(validRequest({ descriptor }), { chromeApi: fake.chrome, operationLatch: fakeLatch() });
  assert.equal(receipt.verified, true);
  assert.equal(commandCalls(fake, "DOM.setFileInputFiles").length, 1);

  // Without the upload area around it (no "Select file" / "Drop file"), a hidden input is refused.
  const refused = fakeChrome({ preObserved: hiddenObserved({ count: 0, files: [], hiddenUploadOperable: false }) });
  await rejectionCode(attachApplicationFile(validRequest({ descriptor }), { chromeApi: refused.chrome, operationLatch: fakeLatch() }), "FILE_BINDING_STALE");
  assert.equal(commandCalls(refused, "DOM.setFileInputFiles").length, 0);

  // A visible-input request never accepts an invisible node.
  const invisible = fakeChrome({ preObserved: hiddenObserved({ count: 0, files: [] }) });
  await rejectionCode(attachApplicationFile(validRequest(), { chromeApi: invisible.chrome, operationLatch: fakeLatch() }), "FILE_BINDING_STALE");
});

test("a hidden upload the site consumed is verified by its own upload summary, and a site error is reported", async () => {
  const hiddenObserved = overrides => observedNode({
    visualTree: false, actionable: false, accessibleNameValid: false, hiddenUploadOperable: true,
    label: "", question: "", name: "", id: "", ...overrides
  });
  const descriptor = { hiddenUpload: true, label: "Upload resume", question: "Upload resume", name: "", id: "" };
  const ok = fakeChrome({
    preObserved: hiddenObserved({ count: 0, files: [] }),
    summaries: [{ named: 0, success: false, error: false }, { named: 1, success: true, error: false }]
  });
  const receipt = await attachApplicationFile(validRequest({ descriptor }), { chromeApi: ok.chrome, operationLatch: fakeLatch() });
  assert.deepEqual(receipt, { kind: "resume", basename: BASENAME, sha256: HASH, sizeBytes: SIZE_BYTES, count: 1, verified: true });
  assert.equal(commandCalls(ok, "DOM.setFileInputFiles").length, 1);
  const read = commandCalls(ok, "Runtime.evaluate")[0][3].expression;
  assert.match(read, /"PM\.pdf"/);

  const rejected = fakeChrome({
    preObserved: hiddenObserved({ count: 0, files: [] }),
    summaries: [{ named: 0, success: false, error: true }]
  });
  await rejectionCode(attachApplicationFile(validRequest({ descriptor }), { chromeApi: rejected.chrome, operationLatch: fakeLatch() }), "FILE_ATTACHMENT_REJECTED_BY_SITE", { uncertain: true });
});
