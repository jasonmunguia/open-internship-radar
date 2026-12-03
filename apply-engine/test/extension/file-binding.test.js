import assert from "node:assert/strict";
import test from "node:test";

import { enrichTopFrameFileBinding } from "../../extension/file-binding.js";

function fixture({ nodeIds = [2], localName = "input", type = "file" } = {}) {
  const calls = [];
  const token = "n".repeat(32);
  const epoch = "d".repeat(32);
  const chrome = {
    debugger: {
      async attach(target, version) { calls.push(["attach", target, version]); },
      async detach(target) { calls.push(["detach", target]); },
      async sendCommand(_target, method, params) {
        calls.push([method, structuredClone(params)]);
        if (method === "DOM.enable") return {};
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelectorAll") {
          return { nodeIds: params.selector.includes("document-epoch") ? [9] : nodeIds };
        }
        if (method === "DOM.describeNode") return {
          node: {
            backendNodeId: 73,
            localName,
            attributes: [
              "type", type,
              "data-internship-apply-node-binding", token
            ]
          }
        };
        throw new Error(`unexpected command ${method}`);
      }
    }
  };
  const descriptor = {
    semanticKey: "resume",
    controlType: "file",
    label: "Upload resume",
    binding: { documentEpoch: epoch, nodeToken: token }
  };
  return { chrome, descriptor, calls };
}

test("enrichment resolves one top-frame file node and preserves its content binding", async () => {
  const { chrome, descriptor, calls } = fixture();
  const enriched = await enrichTopFrameFileBinding(chrome, 42, descriptor);
  assert.deepEqual(enriched, {
    ...descriptor,
    binding: {
      documentEpoch: "d".repeat(32),
      nodeToken: "n".repeat(32),
      tabId: 42,
      backendNodeId: 73,
      frameKind: "top",
      frameId: "frame-1",
      sessionId: null
    }
  });
  assert.equal(calls.filter(([name]) => name === "DOM.querySelectorAll").length, 2);
  assert.equal(calls.at(-1)[0], "detach");
});

test("enrichment refuses duplicate, missing, or changed file controls", async () => {
  for (const options of [
    { nodeIds: [] },
    { nodeIds: [2, 3] },
    { localName: "button" },
    { type: "text" }
  ]) {
    const { chrome, descriptor } = fixture(options);
    await assert.rejects(enrichTopFrameFileBinding(chrome, 42, descriptor), error => {
      assert.match(error.code, /^FILE_BINDING_/);
      return true;
    });
  }
});
