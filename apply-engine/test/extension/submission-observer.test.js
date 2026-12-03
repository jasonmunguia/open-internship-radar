import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const binding = Object.freeze({
  runId: "run-fixture",
  track: "edu",
  employerHost: "jobs.example",
  token: "a".repeat(64),
  documentEpoch: "d".repeat(32),
  label: "Submit application"
});

test("submission observer remains passive until armed and reports only its exact trusted click", async () => {
  const messages = [];
  const listeners = new Map();
  const submit = {
    tagName: "BUTTON",
    innerText: "Submit application",
    textContent: "Submit application",
    disabled: false,
    getAttribute() { return null; },
    closest() { return this; }
  };
  const document = {
    documentElement: { getAttribute: () => "d".repeat(32) },
    addEventListener(type, listener, options) { listeners.set(type, { listener, options }); },
    removeEventListener() {}
  };
  const context = vm.createContext({
    chrome: { runtime: { sendMessage: async value => { messages.push(value); } } },
    document,
    InternshipApply: {
      classifyAction: () => ({ kind: "final-submit", signals: ["Submit application"] })
    }
  });
  const source = readFileSync(new URL("../../extension/submission-observer.js", import.meta.url), "utf8");
  new vm.Script(source).runInContext(context);
  assert.equal(listeners.get("click").options.capture, true);
  listeners.get("click").listener({ target: submit, isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, []);
  assert.deepEqual(structuredClone(context.InternshipApply.armSubmissionObserver(binding)), { armed: true });
  context.InternshipApply.classifyAction = () => ({ kind: "final-submit", signals: ["Finish"] });
  listeners.get("click").listener({ target: submit, isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, []);
  context.InternshipApply.classifyAction = () => ({ kind: "final-submit", signals: ["Submit application"] });
  document.documentElement.getAttribute = () => "x".repeat(32);
  listeners.get("click").listener({ target: submit, isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages, []);
  document.documentElement.getAttribute = () => "d".repeat(32);
  listeners.get("click").listener({ target: submit, isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(structuredClone(messages), [{
    type: "SUBMISSION_CLICK_OBSERVED",
    runId: binding.runId,
    track: binding.track,
    employerHost: binding.employerHost,
    token: binding.token,
    documentEpoch: "d".repeat(32),
    label: "Submit application"
  }]);
  assert.equal(Object.hasOwn(submit, "clicks"), false);
});

test("submission observer retries a failed notification without replaying the click", async () => {
  let attempts = 0;
  const listeners = new Map();
  const document = {
    documentElement: { getAttribute: () => "d".repeat(32) },
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener() {}
  };
  const context = vm.createContext({
    chrome: { runtime: { sendMessage: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transport unavailable");
      return { accepted: true };
    } } },
    document,
    InternshipApply: { classifyAction: () => ({ kind: "final-submit", signals: ["Submit application"] }) }
  });
  new vm.Script(readFileSync(new URL("../../extension/submission-observer.js", import.meta.url), "utf8")).runInContext(context);
  context.InternshipApply.armSubmissionObserver(binding);
  listeners.get("click")({
    isTrusted: true,
    target: {
      disabled: false,
      getAttribute() { return null; },
      closest() { return this; }
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
});
