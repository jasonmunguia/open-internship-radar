import assert from "node:assert/strict";
import test from "node:test";

import { createAttachmentOperationLatch } from "../../extension/operation-latch.js";

function storage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    async get(key) { return { [key]: structuredClone(data[key]) }; },
    async set(values) { Object.assign(data, structuredClone(values)); }
  };
}

const key = Object.freeze({ runId: "run-fixture", operationId: "attachment:resume:fixture" });

test("attachment operation claims are durable and exactly once", async () => {
  const local = storage();
  const latch = createAttachmentOperationLatch(local, { clock: () => 1_700_000_000_000 });

  assert.equal(await latch.claim(key), true);
  assert.equal(await latch.claim(key), false);
  assert.equal(await latch.markAttempted(key), true);
  assert.equal(await latch.settle(key, {
    status: "verified",
    receipt: {
      kind: "resume",
      basename: "Resume.pdf",
      sha256: "a".repeat(64),
      sizeBytes: 1234,
      count: 1,
      verified: true
    }
  }), true);

  const serialized = JSON.stringify(local.data);
  assert.doesNotMatch(serialized, /Users|password|canonicalRealpath|sourcePath/);
  assert.equal(local.data.attachmentOperationLatch[0].status, "verified");

  const restarted = createAttachmentOperationLatch(local);
  assert.equal(await restarted.claim(key), false);
});

test("an attempted operation survives restart as uncertain and cannot be replayed", async () => {
  const local = storage();
  let latch = createAttachmentOperationLatch(local);
  assert.equal(await latch.claim(key), true);
  assert.equal(await latch.markAttempted(key), true);

  latch = createAttachmentOperationLatch(local);
  assert.equal(await latch.claim(key), false);
  assert.deepEqual(await latch.lookup(key), { status: "attempted" });
  assert.equal(await latch.settle(key, { status: "uncertain", code: "FILE_ATTACHMENT_OUTCOME_UNKNOWN" }), true);
  assert.deepEqual(await latch.lookup(key), {
    status: "uncertain",
    code: "FILE_ATTACHMENT_OUTCOME_UNKNOWN"
  });
});

test("attachment latch rejects illegal transitions and malformed records", async () => {
  const local = storage();
  const latch = createAttachmentOperationLatch(local);
  await assert.rejects(latch.markAttempted(key), /ATTACHMENT_LATCH_FAILED/);
  assert.equal(await latch.claim(key), true);
  await assert.rejects(
    latch.settle(key, { status: "verified", receipt: { basename: "secret/path.pdf" } }),
    /ATTACHMENT_LATCH_FAILED/
  );
  await assert.rejects(
    createAttachmentOperationLatch(storage({ attachmentOperationLatch: "bad" })).lookup(key),
    /ATTACHMENT_LATCH_FAILED/
  );
});
