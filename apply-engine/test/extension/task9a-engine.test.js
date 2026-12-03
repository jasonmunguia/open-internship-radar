import assert from "node:assert/strict";
import test from "node:test";

import { scanAndFill } from "../../extension/content-api.js";

class FakeEvent {
  constructor(type) {
    this.type = type;
  }
}

class DateControl {
  #value = "";

  constructor() {
    this.attributes = new Map();
    this.disabled = false;
    this.hidden = false;
    this.id = "graduationDate";
    this.isConnected = true;
    this.labels = [{ textContent: "Expected graduation date" }];
    this.name = "graduationDate";
    this.ownerDocument = null;
    this.readOnly = false;
    this.required = true;
    this.tagName = "INPUT";
    this.type = "date";
    this.validity = { valid: true };
  }

  get value() { return this.#value; }
  set value(value) { this.#value = String(value); }
  closest() { return null; }
  dispatchEvent() { return true; }
  getAttribute(name) {
    if (this.attributes.has(name)) return this.attributes.get(name);
    return name === "required" ? "" : null;
  }
  getClientRects() { return [{ height: 20, width: 100 }]; }
  matches() { return false; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
}

function documentFor(control) {
  const documentAttributes = new Map();
  const document = {
    contains(candidate) { return candidate === control; },
    defaultView: {
      Event: FakeEvent,
      getComputedStyle: () => ({ display: "block", opacity: "1", visibility: "visible" }),
      setTimeout
    },
    documentElement: {
      getAttribute(name) { return documentAttributes.get(name) ?? null; },
      setAttribute(name, value) { documentAttributes.set(name, String(value)); }
    },
    location: { hostname: "jobs.fixture.example", pathname: "/application" },
    title: "Fixture application",
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      const binding = selector.match(/^\[data-internship-apply-node-binding="([A-Za-z0-9_-]+)"\]$/);
      if (binding) {
        return control.getAttribute("data-internship-apply-node-binding") === binding[1] ? [control] : [];
      }
      if (selector.includes("textarea") || selector.includes("[role='combobox']")) return [control];
      return [];
    }
  };
  control.ownerDocument = document;
  return document;
}

const endDateAnswers = Object.freeze({
  education: Object.freeze({ endDate: Object.freeze({ value: "2028-06-12" }) })
});
const sha256 = "a".repeat(64);
const sizeBytes = 1024;

test("graduation fill accepts only the canonical prepared resume year", async () => {
  const canonical = new DateControl();
  const canonicalResult = await scanAndFill({
    answers: endDateAnswers,
    resume: { graduationYear: 2028, sha256, sizeBytes, pageCount: 1 }
  }, documentFor(canonical));
  assert.equal(canonical.value, "2028-06-12");
  assert.equal(canonicalResult.counts.verified, 1);
  assert.equal(JSON.stringify(canonicalResult).includes("2028-06-12"), false);

  for (const resume of [
    { year: 2028, sha256, sizeBytes, pageCount: 1 },
    { graduationYear: 2028, year: 2027, sha256, sizeBytes, pageCount: 1 },
    { graduationYear: 2028, sha256, pageCount: 1 },
    { graduationYear: 2028, sha256: "A".repeat(64), sizeBytes, pageCount: 1 },
    { graduationYear: 2027, sha256, sizeBytes, pageCount: 1 }
  ]) {
    const residual = new DateControl();
    const result = await scanAndFill({ answers: endDateAnswers, resume }, documentFor(residual));
    assert.equal(residual.value, "");
    assert.deepEqual(result.residualRequired.map(item => item.reason), ["unresolved-answer"]);
  }
});
