import test from "node:test";
import assert from "node:assert/strict";

import { assertEmailTrack, assertMessage, makeReply } from "../../src/shared/protocol.js";

test("accepts only explicit EDU and PERSONAL runs", () => {
  assert.equal(assertEmailTrack("edu"), "edu");
  assert.equal(assertEmailTrack("personal"), "personal");
  assert.throws(() => assertEmailTrack("both"), /email track/i);
});

test("rejects malformed native messages", () => {
  assert.throws(() => assertMessage({ type: "START_RUN" }), /id/i);
  assert.throws(
    () => assertMessage({ id: "run-1", type: "START_RUN", payload: null }),
    /payload/i
  );
});

test("mailbox operations are explicit protocol messages", () => {
  assert.doesNotThrow(() => assertMessage({ id: "1", type: "GET_VERIFICATION", payload: {} }));
  assert.doesNotThrow(() => assertMessage({ id: "2", type: "GET_RECEIPT", payload: {} }));
});

test("preserves a reply correlation id and outcome", () => {
  const result = { state: "queued" };
  assert.deepEqual(makeReply("run-1", result, null), {
    id: "run-1",
    result,
    error: null
  });
});

test('native controller request types are recognized and envelope remains strict', () => {
  for (const type of ['PING', 'START_RUN', 'PREPARE_PAGE', 'SAVE_PAGE_RESULT', 'GET_PASSWORD', 'READY_FOR_REVIEW', 'OBSERVE_SUBMISSION', 'GET_RUN_STATUS']) {
    assert.equal(assertMessage({ id: '1', type, payload: {} }).type, type);
  }
  for (const message of [
    { id: '1', type: 'MADE_UP', payload: {} },
    { id: '1', type: 'PING', payload: [] },
    { id: '1', type: 'PING', payload: {}, password: 'unexpected' },
    { id: 'x'.repeat(257), type: 'PING', payload: {} }
  ]) assert.throws(() => assertMessage(message));
});
