import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { deriveExtensionId } from "../../scripts/install-native-host.mjs";
import { buildStartApplyMessage, canStartApply, pageHost, statusView } from "../../extension/shared.js";
import { stopMessage } from "../../extension/stop-reasons.js";

const popupSource = readFileSync("extension/popup.js", "utf8").replace(
  'import { buildStartApplyMessage, canStartApply, pageHost, statusView } from "./shared.js";',
  "const { buildStartApplyMessage, canStartApply, pageHost, statusView } = popupDependencies;"
).replace('import { stopMessage } from "./stop-reasons.js";', "const { stopMessage } = popupDependencies;");

function deferred() {
  let resolve;
  const promise = new Promise(value => { resolve = value; });
  return { promise, resolve };
}

async function settle() {
  for (let index = 0; index < 6; index++) await Promise.resolve();
}

function createPopupHarness({ statuses, start, tabs = [{ id: 1, windowId: 4, url: "https://jobs.example.test/opening" }], record }) {
  const recordButton = record && { dataset: {}, textContent: "", disabled: false, addEventListener() {} };
  const buttons = ["edu", "personal"].map(track => ({
    dataset: { track }, disabled: true, listeners: new Map(),
    addEventListener(type, listener) { this.listeners.set(type, listener); },
    click() { return this.listeners.get("click")(); }
  }));
  const fields = new Map(["host", "track", "state", "resume", "verified-fields", "exception", "stage"].map(id => [id, { textContent: "" }]));
  const availability = { textContent: "" };
  const progress = { dataset: {} };
  const timers = [];
  const lifecycle = new Map();
  const calls = [];
  const document = {
    querySelectorAll(selector) { assert.equal(selector, "[data-track]"); return buttons; },
    getElementById(id) {
      if (id === "availability") return availability;
      if (id === "progress") return progress;
      if (id === "record") return recordButton;
      return fields.get(id);
    }
  };
  const context = {
    URL, document, console,
    popupDependencies: { buildStartApplyMessage, canStartApply, pageHost, statusView, stopMessage },
    chrome: {
      tabs: { query: async () => [structuredClone(tabs.length > 1 ? tabs.shift() : tabs[0])] },
      runtime: { sendMessage(message) {
        calls.push(message);
        if (message.type.startsWith("RECORD_")) return Promise.resolve(record);
        return message.type === "GET_STATUS" ? statuses.shift() : start;
      } }
    },
    setTimeout(callback, delay) { const timer = { callback, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { timer.cleared = true; },
    addEventListener(type, listener) { lifecycle.set(type, listener); }
  };
  vm.runInNewContext(popupSource, context, { filename: "popup.js" });
  return { availability, buttons, calls, fields, lifecycle, progress, recordButton, timers };
}

test("popup exposes exactly the two explicit apply actions", () => {
  const html = readFileSync("extension/popup.html", "utf8");
  assert.equal((html.match(/data-track=/g) || []).length, 2);
  assert.match(html, />EDU APPLY</);
  assert.match(html, />PERSONAL APPLY</);
});

test("popup launch messages preserve the chosen explicit track", () => {
  const tab = { id: 23, windowId: 7, url: "https://boards.greenhouse.io/spacex/jobs/123" };
  assert.deepEqual(buildStartApplyMessage("edu", tab), { type: "START_APPLY", track: "edu", tabId: 23, windowId: 7 });
  assert.deepEqual(buildStartApplyMessage("personal", tab), { type: "START_APPLY", track: "personal", tabId: 23, windowId: 7 });
  assert.throws(() => buildStartApplyMessage("both", tab), /track/i);
  assert.throws(() => buildStartApplyMessage("edu", { id: 23 }), /tab/i);
});

test("popup re-reads and binds the selected tab at click time", async () => {
  const popup = createPopupHarness({
    statuses: [Promise.resolve({ state: "idle" })],
    start: Promise.resolve({ state: "queued", track: "edu" }),
    tabs: [
      { id: 1, windowId: 4, url: "https://jobs.gem.com/the-boring-company/old" },
      { id: 9, windowId: 8, url: "https://boards.greenhouse.io/spacex/jobs/123" }
    ]
  });
  await settle();
  await popup.buttons[0].click();
  assert.deepEqual(popup.calls.filter(call => call.type === "START_APPLY"), [
    { type: "START_APPLY", track: "edu", tabId: 9, windowId: 8 }
  ]);
  assert.equal(popup.fields.get("host").textContent, "boards.greenhouse.io");
});

test("apply controls are unavailable without an HTTP(S) active tab or while a run is active", () => {
  assert.equal(canStartApply(undefined, { state: "idle" }), false);
  assert.equal(canStartApply({ url: "chrome://extensions" }, { state: "idle" }), false);
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { state: "idle" }), true);
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { state: "filling" }), false);
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { busy: true }), false);
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { activeRun: { state: "queued" } }), false);
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { state: "exception", exception: "RESTART_ARC_REQUIRED" }), true);
  // A stopped run can be continued by tapping again on the same tab; a run whose submit
  // click was observed never can.
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { state: "exception", exception: "APPLICATION_LAUNCH_UNRESOLVED", runId: "r1" }), true);
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { state: "exception", exception: "SUBMISSION_RECONCILIATION_REQUIRED", runId: "r1", clickObserved: true }), false);
  assert.equal(canStartApply({ url: "https://jobs.example.test/opening" }, { state: "exception", runId: "r1", busy: true }), false);
});

test("status view exposes only rapid-review fields and safely defaults absent values", () => {
  assert.deepEqual(statusView(undefined, undefined), {
    host: "No active application page",
    track: "Not selected",
    state: "idle",
    stage: "Ready",
    active: false,
    tone: "idle",
    resume: "Not prepared",
    verifiedFields: "0",
    exception: "None"
  });
  assert.deepEqual(statusView(
    { url: "https://jobs.example.test/opening" },
    { track: "edu", state: "filling", resume: { filename: "Alex_Applicant_Acme_Analyst_Resume.pdf", sha256: "abcdef123456" }, verifiedFieldCount: 7, exception: "Review required" }
  ), {
    host: "jobs.example.test",
    track: "EDU",
    state: "filling",
    stage: "Filling Form",
    active: true,
    tone: "working",
    resume: "Alex_Applicant_Acme_Analyst_Resume.pdf (abcdef12)",
    verifiedFields: "7",
    exception: "Review required"
  });
});

test("every run state has a concise activity presentation", () => {
  const cases = {
    queued: ["Starting", true, "working"],
    preflighted: ["Checking", true, "working"],
    account_ready: ["Account Ready", true, "working"],
    resume_ready: ["Resume Ready", true, "working"],
    filling: ["Filling Form", true, "working"],
    verifying: ["Verifying", true, "working"],
    ready_for_user_submit: ["Review Ready", false, "review"],
    user_submitting: ["Awaiting Submit", true, "working"],
    submitted: ["Checking Receipt", true, "working"],
    receipt_confirmed: ["Completed", false, "complete"],
    exception: ["Stopped", false, "stopped"],
    reconciliation_required: ["Stopped", false, "stopped"]
  };
  for (const [state, [stage, active, tone]] of Object.entries(cases)) {
    const view = statusView({ url: "https://jobs.example.test/opening" }, { state });
    assert.deepEqual([view.stage, view.active, view.tone], [stage, active, tone]);
    assert.ok(stage.split(/\s+/).length <= 2);
  }
  const restart = statusView({ url: "https://jobs.example.test/opening" }, { state: "exception", exception: "RESTART_ARC_REQUIRED" });
  assert.deepEqual([restart.stage, restart.active, restart.tone], ["Restart Arc", false, "stopped"]);
  const unsupported = statusView({ url: "https://jobs.gem.com/company/job" }, { state: "exception", exception: "UNSUPPORTED_ATS_OR_FRAME" });
  assert.deepEqual([unsupported.stage, unsupported.active, unsupported.tone], ["Site Unsupported", false, "stopped"]);
  const identity = statusView({ url: "https://jobs.gem.com/company/job" }, { state: "exception", exception: "ACCOUNT_NOT_VERIFIED" });
  assert.deepEqual([identity.stage, identity.active, identity.tone], ["Identity Blocked", false, "stopped"]);
  const missing = statusView({ url: "https://jobs.gem.com/company/job" }, { state: "exception" });
  assert.equal(missing.exception, "STOP_REASON_UNAVAILABLE");
});

test("popup exposes an animated activity indicator and plain stage label", () => {
  const html = readFileSync("extension/popup.html", "utf8");
  const css = readFileSync("extension/popup.css", "utf8");
  assert.match(html, /id="progress"/);
  assert.match(html, /id="activity-indicator"/);
  assert.match(html, /id="stage"/);
  assert.match(css, /@keyframes\s+spin/);
  assert.match(css, /data-active="true"/);
});

test("popup gives a direct restart instruction while keeping the explicit retry actions available", async () => {
  const popup = createPopupHarness({
    statuses: [Promise.resolve({ state: "exception", exception: "RESTART_ARC_REQUIRED" })],
    start: Promise.resolve({ state: "queued", track: "edu" })
  });
  await settle();
  assert.equal(popup.fields.get("stage").textContent, "Restart Arc");
  assert.match(popup.availability.textContent, /Quit and reopen Arc, then tap again/);
  assert.deepEqual(popup.buttons.map(button => button.disabled), [false, false]);
});

test("popup explains an unsupported-site stop without implying that work is continuing", async () => {
  const popup = createPopupHarness({
    statuses: [Promise.resolve({ state: "exception", exception: "UNSUPPORTED_ATS_OR_FRAME" })],
    start: Promise.resolve({})
  });
  await settle();
  assert.equal(popup.fields.get("stage").textContent, "Site Unsupported");
  assert.match(popup.availability.textContent, /isn't supported yet/);
  assert.deepEqual(popup.progress.dataset, { active: "false", tone: "stopped" });
});

test("popup explains an identity-proof stop before resume preparation", async () => {
  const popup = createPopupHarness({
    statuses: [Promise.resolve({ state: "exception", exception: "ACCOUNT_NOT_VERIFIED" })],
    start: Promise.resolve({})
  });
  await settle();
  assert.equal(popup.fields.get("stage").textContent, "Identity Blocked");
  assert.match(popup.availability.textContent, /Stopped before the resume step: the selected email couldn't be confirmed/);
});

test("manifest has the stable public key and only V1 extension capabilities", () => {
  const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(typeof manifest.key, "string");
  assert.match(manifest.key, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.match(deriveExtensionId(manifest.key), /^[a-p]{32}$/);
  assert.deepEqual(manifest.permissions, ["activeTab", "tabs", "windows", "storage", "scripting", "nativeMessaging", "debugger", "notifications"]);
  assert.deepEqual(manifest.host_permissions, ["https://*/*"]);
  assert.equal(manifest.background.service_worker, "background.js");
});

test("popup has no hidden launch action or password content", () => {
  const html = readFileSync("extension/popup.html", "utf8");
  const source = [html, readFileSync("extension/popup.css", "utf8"), readFileSync("extension/popup.js", "utf8"), readFileSync("extension/shared.js", "utf8")].join("\n");
  assert.equal((html.match(/<button\b/g) || []).length, 3);
  assert.equal((html.match(/data-track=/g) || []).length, 2);
  assert.doesNotMatch(source, /password/i);
});

test("popup starts disabled and synchronously locks both launch controls for one rapid choice", async () => {
  const initialStatus = deferred();
  const start = deferred();
  const html = readFileSync("extension/popup.html", "utf8");
  assert.match(html, /data-track="edu" disabled/);
  assert.match(html, /data-track="personal" disabled/);
  const popup = createPopupHarness({ statuses: [initialStatus.promise], start: start.promise });
  assert.deepEqual(popup.buttons.map(button => button.disabled), [true, true]);

  initialStatus.resolve({ state: "idle" });
  await settle();
  assert.deepEqual(popup.buttons.map(button => button.disabled), [false, false]);

  popup.buttons[0].click();
  assert.deepEqual(popup.buttons.map(button => button.disabled), [true, true]);
  popup.buttons[1].click();
  await settle();
  assert.deepEqual(popup.calls.filter(call => call.type === "START_APPLY"), [{ type: "START_APPLY", track: "edu", tabId: 1, windowId: 4 }]);

  start.resolve({ state: "queued", track: "edu" });
  await settle();
});

test("popup polls status without overlap, renders later progress, and stops after teardown", async () => {
  const laterStatus = deferred();
  const popup = createPopupHarness({
    statuses: [
      Promise.resolve({ state: "filling", resume: { filename: "Initial.pdf", sha256: "123456789" }, verifiedFieldCount: 1 }),
      laterStatus.promise
    ],
    start: Promise.resolve({})
  });
  await settle();
  assert.equal(popup.fields.get("stage").textContent, "Filling Form");
  assert.deepEqual(popup.progress.dataset, { active: "true", tone: "working" });
  assert.equal(popup.fields.get("resume").textContent, "Initial.pdf (12345678)");
  assert.equal(popup.timers.filter(timer => !timer.cleared).length, 1);

  const poll = popup.timers.find(timer => !timer.cleared);
  const firstPoll = poll.callback();
  const secondPoll = poll.callback();
  await settle();
  assert.equal(popup.calls.filter(call => call.type === "GET_STATUS").length, 2);

  laterStatus.resolve({ state: "verifying", resume: { filename: "Later.pdf", sha256: "abcdef123" }, verifiedFieldCount: 9, exception: "Review required" });
  await Promise.all([firstPoll, secondPoll]);
  await settle();
  assert.equal(popup.fields.get("stage").textContent, "Verifying");
  assert.equal(popup.fields.get("resume").textContent, "Later.pdf (abcdef12)");
  assert.equal(popup.fields.get("verified-fields").textContent, "9");
  assert.equal(popup.fields.get("exception").textContent, "Review required");

  popup.lifecycle.get("pagehide")();
  const afterTeardown = popup.timers.find(timer => !timer.cleared);
  await afterTeardown.callback();
  assert.equal(popup.calls.filter(call => call.type === "GET_STATUS").length, 2);
});

test("a stale status reply cannot overwrite a committed launch status", async () => {
  const staleStatus = deferred();
  const launch = deferred();
  const popup = createPopupHarness({
    statuses: [Promise.resolve({ state: "idle" }), staleStatus.promise],
    start: launch.promise
  });
  await settle();

  const poll = popup.timers.find(timer => !timer.cleared);
  const pollPromise = poll.callback();
  await settle();
  popup.buttons[0].click();
  launch.resolve({ state: "queued", track: "edu" });
  await settle();
  assert.equal(popup.fields.get("state").textContent, "queued");
  assert.deepEqual(popup.buttons.map(button => button.disabled), [true, true]);

  staleStatus.resolve({ state: "idle" });
  await pollPromise;
  await settle();
  assert.equal(popup.fields.get("state").textContent, "queued");
  assert.deepEqual(popup.buttons.map(button => button.disabled), [true, true]);
  popup.buttons[1].click();
  assert.deepEqual(popup.calls.filter(call => call.type === "START_APPLY"), [{ type: "START_APPLY", track: "edu", tabId: 1, windowId: 4 }]);
});

test("record button says so when the background worker rejects recording", async () => {
  const popup = createPopupHarness({ statuses: [{ state: "idle" }], record: { error: "INVALID_MESSAGE" } });
  await settle();
  assert.match(popup.recordButton.textContent, /reload the extension/i);
  const live = createPopupHarness({ statuses: [{ state: "idle" }], record: { recording: true, pages: 2 } });
  await settle();
  assert.equal(live.recordButton.textContent, "STOP RECORDING (2 pages saved)");
});
