import assert from "node:assert/strict";
import test from "node:test";

import { createNotifier, focusNotifiedTab, runNotice } from "../../extension/notifier.js";

function fakeChrome() {
  const calls = [];
  return {
    calls,
    runtime: { getURL: path => `chrome-extension://id/${path}` },
    notifications: { async create(id, options) { calls.push(["create", id, options]); return id; } },
    tabs: {
      async get(tabId) { return { id: tabId, windowId: 7 }; },
      async update(tabId, value) { calls.push(["tab", tabId, value]); }
    },
    windows: { async update(windowId, value) { calls.push(["window", windowId, value]); } }
  };
}

test("notifications are sticky, tagged with the tab, and never throw", async () => {
  const chrome = fakeChrome();
  assert.equal(await createNotifier(chrome)({ tabId: 42, title: "Paused", message: "Solve it" }), true);
  const [, id, options] = chrome.calls[0];
  assert.match(id, /^internship-apply:42:/);
  assert.equal(options.requireInteraction, true);
  assert.equal(options.iconUrl, "chrome-extension://id/icon-128.png");
  chrome.notifications.create = async () => { throw new Error("denied"); };
  assert.equal(await createNotifier(chrome)({ tabId: 42, title: "x", message: "y" }), false);
  assert.equal(await createNotifier({})({ tabId: 42, title: "x", message: "y" }), false);
});

test("clicking a notification focuses its application tab", async () => {
  const chrome = fakeChrome();
  assert.equal(await focusNotifiedTab(chrome, "internship-apply:42:1"), true);
  assert.deepEqual(chrome.calls, [["window", 7, { focused: true }], ["tab", 42, { active: true }]]);
  assert.equal(await focusNotifiedTab(chrome, "someone-else:42"), false);
});

test("run notices cover stops, review readiness, and reconciliation only", () => {
  const job = { title: "HR Intern" };
  assert.match(runNotice({ state: "exception", exception: "CAPTCHA_REQUIRED", job }).title, /stopped/i);
  assert.match(runNotice({ state: "exception", exception: "CAPTCHA_REQUIRED", job }).message, /CAPTCHA_REQUIRED/);
  assert.match(runNotice({ state: "ready_for_user_submit", job }).title, /submit/i);
  assert.ok(runNotice({ state: "reconciliation_required", job }));
  assert.equal(runNotice({ state: "filling", job }), null);
});
