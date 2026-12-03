import {
  FILE_BINDING_ATTRIBUTES
} from "./attachments.js";
import {
  assertPositiveId,
  attachmentFailure,
  createDebuggerClient
} from "./debugger-client.js";

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

function validDescriptor(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || value.controlType !== "file"
      || !["resume", "attachments.transcript"].includes(value.semanticKey)
      || !TOKEN.test(value.binding?.documentEpoch ?? "")
      || !TOKEN.test(value.binding?.nodeToken ?? "")) {
    throw attachmentFailure("FILE_BINDING_UNRESOLVED");
  }
  return value;
}

function attributes(node) {
  if (!Array.isArray(node?.attributes) || node.attributes.length % 2 !== 0) {
    throw attachmentFailure("FILE_BINDING_UNRESOLVED");
  }
  const output = new Map();
  for (let index = 0; index < node.attributes.length; index += 2) {
    output.set(node.attributes[index], node.attributes[index + 1]);
  }
  return output;
}

export async function enrichTopFrameFileBinding(chromeApi, tabId, inputDescriptor) {
  const descriptor = validDescriptor(inputDescriptor);
  assertPositiveId(tabId, "INVALID_TAB_ID");
  const client = createDebuggerClient(chromeApi);
  return client.withSession(tabId, async session => {
    await session.sendCommand("DOM.enable", {}, { code: "FILE_BINDING_UNAVAILABLE" });
    const frameTree = await session.sendCommand("Page.getFrameTree", {}, { code: "FILE_BINDING_FRAME_UNAVAILABLE" });
    const frameId = frameTree?.frameTree?.frame?.id;
    if (typeof frameId !== "string" || !frameId) {
      throw attachmentFailure("FILE_BINDING_FRAME_UNAVAILABLE");
    }
    const documentResponse = await session.sendCommand("DOM.getDocument", { depth: 1, pierce: false }, { code: "FILE_BINDING_UNAVAILABLE" });
    const documentNodeId = documentResponse?.root?.nodeId;
    assertPositiveId(documentNodeId, "FILE_BINDING_UNAVAILABLE");
    const documentQuery = await session.sendCommand("DOM.querySelectorAll", {
      nodeId: documentNodeId,
      selector: `[${FILE_BINDING_ATTRIBUTES.documentEpoch}="${descriptor.binding.documentEpoch}"]`
    }, { code: "FILE_BINDING_UNAVAILABLE" });
    if (!Array.isArray(documentQuery?.nodeIds) || documentQuery.nodeIds.length !== 1) {
      throw attachmentFailure("FILE_BINDING_CHANGED");
    }
    const selector = `[${FILE_BINDING_ATTRIBUTES.nodeToken}="${descriptor.binding.nodeToken}"]`;
    const query = await session.sendCommand("DOM.querySelectorAll", {
      nodeId: documentNodeId,
      selector
    }, { code: "FILE_BINDING_UNAVAILABLE" });
    if (!Array.isArray(query?.nodeIds) || query.nodeIds.length !== 1) {
      throw attachmentFailure("FILE_BINDING_UNRESOLVED");
    }
    const nodeId = assertPositiveId(query.nodeIds[0], "FILE_BINDING_UNRESOLVED");
    const response = await session.sendCommand("DOM.describeNode", { nodeId, depth: 0, pierce: false }, { code: "FILE_BINDING_UNAVAILABLE" });
    const node = response?.node;
    const attrs = attributes(node);
    if (String(node?.localName ?? "").toLowerCase() !== "input"
        || String(attrs.get("type") ?? "").toLowerCase() !== "file"
        || attrs.get(FILE_BINDING_ATTRIBUTES.nodeToken) !== descriptor.binding.nodeToken) {
      throw attachmentFailure("FILE_BINDING_CHANGED");
    }
    const backendNodeId = assertPositiveId(node?.backendNodeId, "FILE_BINDING_UNRESOLVED");
    return Object.freeze({
      ...descriptor,
      binding: Object.freeze({
        ...descriptor.binding,
        tabId,
        backendNodeId,
        frameKind: "top",
        frameId,
        sessionId: null
      })
    });
  });
}
