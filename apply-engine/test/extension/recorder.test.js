import assert from "node:assert/strict";
import test from "node:test";

import { createRecorder, RECORDER_FILES } from "../../extension/recorder.js";

function fakes() {
  const store = {}, calls = [];
  const chrome = {
    runtime: { id: "ext" },
    storage: { local: {
      async get(key) { return { [key]: store[key] }; },
      async set(value) { Object.assign(store, structuredClone(value)); },
      async remove(key) { delete store[key]; }
    } },
    scripting: { async executeScript(request) { calls.push(["inject", request.target.tabId, request.files]); return []; } }
  };
  const sendNative = async (type, payload) => { calls.push(["native", type, payload.sequence, payload.session]); return { saved: true }; };
  return { chrome, sendNative, calls, store };
}

const page = { url: "https://tenant.wd5.myworkdayjobs.com/apply", fields: [] };
const from = tabId => ({ id: "ext", frameId: 0, tab: { id: tabId } });

test("recording binds one tab, injects the recorder, and numbers captures", async () => {
  const { chrome, sendNative, calls } = fakes();
  const recorder = createRecorder(chrome, { sendNative, clock: () => Date.parse("2026-09-24T06:00:00Z") });
  assert.deepEqual(await recorder.start(42), { recording: true, tabId: 42, pages: 0 });
  assert.deepEqual(calls[0], ["inject", 42, RECORDER_FILES]);
  assert.equal((await recorder.capture(page, from(42))).saved, true);
  await recorder.capture(page, from(42));
  assert.deepEqual(calls.filter(call => call[0] === "native").map(call => call.slice(1)),
    [["RECORD_PAGE", 1, "2026-09-24T06-00-00Z"], ["RECORD_PAGE", 2, "2026-09-24T06-00-00Z"]]);
  assert.equal((await recorder.status()).pages, 2);
});

test("captures from other tabs, frames, or senders are refused", async () => {
  const { chrome, sendNative, calls } = fakes();
  const recorder = createRecorder(chrome, { sendNative });
  assert.equal((await recorder.capture(page, from(42))).error, "NOT_RECORDING");
  await recorder.start(42);
  assert.equal((await recorder.capture(page, from(43))).error, "UNAUTHORIZED_SENDER");
  assert.equal((await recorder.capture(page, { ...from(42), frameId: 2 })).error, "UNAUTHORIZED_SENDER");
  assert.equal((await recorder.capture(page, { ...from(42), id: "other" })).error, "UNAUTHORIZED_SENDER");
  assert.equal(calls.some(call => call[0] === "native"), false);
});

test("recording survives a worker restart, re-injects after navigation, and stops cleanly", async () => {
  const { chrome, sendNative, calls } = fakes();
  await createRecorder(chrome, { sendNative }).start(42);
  const restarted = createRecorder(chrome, { sendNative });
  assert.equal((await restarted.status()).recording, true);
  await restarted.tabUpdated(42, { status: "complete" });
  await restarted.tabUpdated(43, { status: "complete" });
  assert.deepEqual(calls.filter(call => call[0] === "inject").map(call => call[1]), [42, 42]);
  await restarted.resume();
  assert.deepEqual(calls.filter(call => call[0] === "inject").map(call => call[1]), [42, 42, 42]);
  assert.deepEqual(await restarted.stop(), { recording: false, pages: 0 });
  assert.equal((await restarted.capture(page, from(42))).error, "NOT_RECORDING");
});
