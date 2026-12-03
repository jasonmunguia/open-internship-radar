import assert from "node:assert/strict";
import test from "node:test";

import {
  activateApplicationLaunch,
  classifyAdvanceLabel,
  findApplicationLaunch,
  findSafeAdvance,
  inspectFinalSubmit
} from "../../extension/content-api.js";
import { existsSync } from "node:fs";

// Captured live pages are private and absent from the public copy: those tests skip there.
const missingLive = (...names) => names.some(name => !existsSync(new URL(`../fixtures/live/${name}`, import.meta.url))) && "captured live page not present";

class FakeAction {
  constructor(label, { disabled = false, hidden = false, tagName = "BUTTON", type = "button" } = {}) {
    this.attributes = new Map();
    this.ariaLabel = "";
    this.disabled = disabled;
    this.hidden = hidden;
    this.innerText = label;
    this.isConnected = true;
    this.readOnly = false;
    this.tagName = tagName;
    this.textContent = label;
    this.title = "";
    this.type = type;
    this.value = tagName === "INPUT" ? label : "";
  }

  closest(selector) {
    if (selector === "[hidden], [inert], [aria-hidden='true']" && this.hidden) return this;
    return null;
  }

  getAttribute(name) {
    if (this.attributes.has(name)) return this.attributes.get(name);
    const values = {
      "aria-hidden": this.hidden ? "true" : null,
      "aria-label": this.ariaLabel || null,
      role: this.tagName === "DIV" ? "button" : null,
      title: this.title || null
    };
    return values[name] ?? null;
  }

  getClientRects() {
    return this.hidden ? [] : [{}];
  }

  matches(selector) {
    return selector === ":disabled" && this.disabled;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
}

function root(actions) {
  const attributes = new Map();
  const document = {
    contains: action => actions.includes(action),
    defaultView: { getComputedStyle: () => ({ display: "block", visibility: "visible" }) },
    documentElement: {
      getAttribute: name => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, String(value))
    },
    querySelectorAll(selector) {
      const binding = selector.match(/^\[data-internship-apply-node-binding="([A-Za-z0-9_-]+)"\]$/);
      return binding
        ? actions.filter(action => action.getAttribute("data-internship-apply-node-binding") === binding[1])
        : actions;
    }
  };
  for (const action of actions) action.ownerDocument = document;
  return document;
}

for (const label of [
  "Submit",
  "Submit application",
  "Finish",
  "Send Application",
  "Apply",
  "Complete Application"
]) {
  test(`blocks ${label}`, () => {
    assert.equal(classifyAdvanceLabel(label), "final-submit");
  });
}

test("treats misleading Continue and Submit as final", () => {
  assert.equal(classifyAdvanceLabel("Continue and Submit"), "final-submit");
  assert.equal(classifyAdvanceLabel("Save and Continue"), "safe-next");
});

test("allows only bounded safe-next labels", () => {
  assert.equal(classifyAdvanceLabel("Next"), "safe-next");
  assert.equal(classifyAdvanceLabel("Continue"), "safe-next");
  assert.equal(classifyAdvanceLabel("Save and Continue"), "safe-next");
  assert.equal(classifyAdvanceLabel("Continue to submit application"), "final-submit");
  assert.equal(classifyAdvanceLabel("Continue with LinkedIn"), "unknown");
});

test("findSafeAdvance returns compact metadata and never invokes an action", () => {
  const next = new FakeAction("Save and Continue");
  let clicks = 0;
  next.click = () => { clicks += 1; };

  const descriptor = findSafeAdvance(root([next]));
  assert.deepEqual({ ...descriptor, binding: undefined }, {
    kind: "safe-next",
    label: "Save and Continue",
    control: "button",
    enabled: true,
    binding: undefined
  });
  assert.match(descriptor.binding.documentEpoch, /^[A-Za-z0-9_-]{32,128}$/);
  assert.match(descriptor.binding.nodeToken, /^[A-Za-z0-9_-]{32,128}$/);
  assert.equal(clicks, 0);
});

test("findSafeAdvance excludes hidden and disabled controls and rejects ambiguity", () => {
  assert.equal(findSafeAdvance(root([
    new FakeAction("Next", { hidden: true }),
    new FakeAction("Continue", { disabled: true })
  ])), null);

  assert.equal(findSafeAdvance(root([
    new FakeAction("Next"),
    new FakeAction("Continue")
  ])), null);
});

test("any final-submit signal defeats a conflicting safe label", () => {
  const misleading = new FakeAction("Submit application");
  misleading.ariaLabel = "Continue";

  assert.equal(findSafeAdvance(root([misleading])), null);
  assert.deepEqual(inspectFinalSubmit(root([misleading])), {
    kind: "final-submit",
    present: true,
    count: 1,
    enabledCount: 1,
    labels: ["Continue | Submit application"]
  });
});

test("inspectFinalSubmit describes final controls without clicking them", () => {
  const submit = new FakeAction("Submit application", { type: "submit" });
  let clicks = 0;
  submit.click = () => { clicks += 1; };

  assert.deepEqual(inspectFinalSubmit(root([submit])), {
    kind: "final-submit",
    present: true,
    count: 1,
    enabledCount: 1,
    labels: ["Submit application"]
  });
  assert.equal(clicks, 0);
});

test("inspectFinalSubmit reports disabled final controls and ignores hidden copies", () => {
  assert.deepEqual(inspectFinalSubmit(root([
    new FakeAction("Apply", { hidden: true }),
    new FakeAction("Finish", { disabled: true })
  ])), {
    kind: "final-submit",
    present: true,
    count: 1,
    enabledCount: 0,
    labels: ["Finish"]
  });
});

function link(label, href) {
  const anchor = new FakeAction(label, { tagName: "A" });
  anchor.setAttribute("href", href);
  return anchor;
}

test("Workday's sticky-header copy of the Apply link is the same action, not a second final control (SF Fed 2026-10-04)", { skip: missingLive("workday-sffed-posting.json") }, async () => {
  const { default: posting } = await import("../fixtures/live/workday-sffed-posting.json", { with: { type: "json" } });
  const anchors = posting.stickyApplyLinks.map(item => link(item.text, item.href));
  assert.equal(anchors.length, 2);
  assert.deepEqual(inspectFinalSubmit(root(anchors)), {
    kind: "final-submit", present: true, count: 1, enabledCount: 1, labels: ["Apply"]
  });
});

test("same-label Apply links to different destinations, and duplicate Apply buttons, stay ambiguous", () => {
  assert.equal(inspectFinalSubmit(root([link("Apply", "/job/a/apply"), link("Apply", "/job/b/apply")])).count, 2);
  assert.equal(inspectFinalSubmit(root([new FakeAction("Apply"), new FakeAction("Apply")])).count, 2);
  assert.equal(inspectFinalSubmit(root([link("Apply", "#"), link("Apply", "#")])).count, 2);
  assert.equal(inspectFinalSubmit(root([link("Apply", "javascript:void(0)"), link("Apply", "javascript:void(0)")])).count, 2);
});

test("application launch is separately bound and allows only exact observed labels", () => {
  const apply = new FakeAction("Apply Now");
  apply.clicks = 0;
  apply.click = () => { apply.clicks += 1; };
  const document = root([apply]);
  const descriptor = findApplicationLaunch(document);
  assert.equal(descriptor.kind, "application-launch");
  assert.equal(descriptor.label, "Apply Now");
  assert.equal(apply.clicks, 0);
  assert.equal(activateApplicationLaunch(descriptor, document).activated, true);
  assert.equal(apply.clicks, 1);

  const submit = new FakeAction("Submit Application");
  submit.click = () => { throw new Error("must not click"); };
  assert.equal(findApplicationLaunch(root([submit])), null);
  assert.equal(findApplicationLaunch(root([new FakeAction("Quick Apply with profile")])), null);
});

test("Workday's start dialog launches only the resume autofill choice", () => {
  const autofill = new FakeAction("Autofill with Resume");
  const descriptor = findApplicationLaunch(root([
    autofill,
    new FakeAction("Apply Manually"),
    new FakeAction("Use My Last Application")
  ]));
  assert.equal(descriptor.label, "Autofill with Resume");
});

test("an open start dialog narrows launch candidates to its own buttons", () => {
  const apply = new FakeAction("Apply");
  const autofill = new FakeAction("Autofill with Resume");
  const dialog = { contains: node => node === autofill };
  const document = root([apply, autofill]);
  document.querySelector = selector => (selector.includes("dialog") || selector.includes("autofillWithResume")) ? { closest: () => dialog } : null;
  assert.equal(findApplicationLaunch(document).label, "Autofill with Resume");
});
