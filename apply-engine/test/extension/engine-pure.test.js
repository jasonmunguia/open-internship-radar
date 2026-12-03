import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { APPLICANT } from "../../src/controller/applicant.js";
import { compileKnownAnswers } from "../../src/controller/policy.js";

import {
  activateSafeAdvance,
  controlLabel,
  createNodeBinding,
  resolveNodeBinding,
  fillControl,
  readbackControl,
  scanAndFill,
  scanPage,
  isStaleResumeFile
} from "../../extension/content-api.js";

const FIXTURE_PATH = new URL("../fixtures/forms/generic.html", import.meta.url);

class FakeEvent {
  constructor(type, options = {}) {
    this.bubbles = options.bubbles === true;
    this.type = type;
  }
}

class FakeControl {
  #checked = false;
  #value = "";

  constructor({
    accept = "",
    autocomplete = "",
    disabled = false,
    fieldset = null,
    hidden = false,
    id = "",
    label = "",
    multiple = false,
    name = "",
    opacity = "1",
    options = [],
    readOnly = false,
    required = false,
    role = "",
    tagName = "INPUT",
    type = "text",
    valid = true
  } = {}) {
    this.attributes = new Map();
    this.accept = accept;
    this.autocomplete = autocomplete;
    this.disabled = disabled;
    this.events = [];
    this.fieldset = fieldset;
    this.hidden = hidden;
    this.id = id;
    this.isConnected = true;
    this.labels = label ? [{ textContent: label }] : [];
    this.multiple = multiple;
    this.name = name;
    this.opacity = opacity;
    this.onDispatch = null;
    this.options = options.map(option => typeof option === "string"
      ? { disabled: false, label: option, text: option, textContent: option, value: option }
      : { disabled: false, ...option });
    this.ownerDocument = null;
    this.readOnly = readOnly;
    this.required = required;
    this.role = role;
    this.selectedIndex = -1;
    this.tagName = tagName;
    this.type = type;
    this.validity = { valid };
  }

  get checked() {
    return this.#checked;
  }

  set checked(value) {
    this.#checked = Boolean(value);
  }

  get value() {
    return this.#value;
  }

  set value(value) {
    this.#value = String(value);
    if (this.tagName === "SELECT") {
      this.selectedIndex = this.options.findIndex(option => option.value === this.#value);
    }
  }

  closest(selector) {
    if (selector === "fieldset") return this.fieldset;
    if (selector === "label") return null;
    if (selector.includes("[hidden]") && this.hidden) return this;
    if (selector.includes("[aria-hidden='true']") && this.hidden) return this;
    return null;
  }

  dispatchEvent(event) {
    this.events.push(event.type);
    this.onDispatch?.(event);
    return true;
  }

  getAttribute(name) {
    if (this.attributes.has(name)) return this.attributes.get(name);
    const values = {
      accept: this.accept || null,
      autocomplete: this.autocomplete || null,
      "aria-hidden": this.hidden ? "true" : null,
      "aria-label": null,
      "aria-readonly": this.readOnly ? "true" : null,
      contenteditable: null,
      inert: null,
      multiple: this.multiple ? "" : null,
      required: this.required ? "" : null,
      role: this.role || null
    };
    return values[name] ?? null;
  }

  matches(selector) {
    return selector === ":disabled" && this.disabled;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getClientRects() {
    return this.hidden ? [] : [{ height: 20, width: 100 }];
  }
}

function fieldset(legend) {
  return {
    querySelector(selector) {
      return selector.includes("legend") ? { textContent: legend } : null;
    }
  };
}

function makeDocument(controls, { actions = [], errors = [] } = {}) {
  const documentAttributes = new Map();
  const allItems = [...controls, ...actions, ...errors];
  const view = {
    Event: FakeEvent,
    setTimeout,
    getComputedStyle: element => ({
      display: element.hidden ? "none" : "block",
      opacity: element.opacity ?? "1",
      visibility: element.hidden ? "hidden" : "visible"
    })
  };
  const document = {
    contains(item) { return allItems.includes(item); },
    defaultView: view,
    documentElement: {
      getAttribute(name) { return documentAttributes.get(name) ?? null; },
      setAttribute(name, value) { documentAttributes.set(name, String(value)); }
    },
    location: { hostname: "jobs.fixture.example", pathname: "/applications/fixture" },
    title: "Fixture application",
    getElementById() { return null; },
    querySelectorAll(selector) {
      const binding = selector.match(/^\[data-internship-apply-node-binding="([A-Za-z0-9_-]+)"\]$/);
      if (binding) return allItems.filter(item => item.getAttribute?.("data-internship-apply-node-binding") === binding[1]);
      if (selector.includes("textarea") || selector.includes("[role=\"combobox\"]")) return controls;
      if (selector.includes("button") || selector.includes("input[type=\"submit\"]")) return actions;
      if (selector.includes("[aria-invalid=\"true\"]")) return errors;
      return [];
    }
  };
  for (const item of allItems) item.ownerDocument = document;
  return document;
}

const answers = Object.freeze({
  identity: Object.freeze({ track: "edu", firstName: "Synthetic-First-97531", lastName: "Fixture", email: "synthetic-97531@university.example" }),
  address: Object.freeze({ state: "California" }),
  major: Object.freeze({ searchTerm: "Economics", options: Object.freeze(["Business Economics", "Economics"]) }),
  relocation: Object.freeze({ value: "Yes" })
});

test("graduation fill requires the same selected resume year as the compiled answer", async () => {
  const policy = JSON.parse(readFileSync(new URL("../fixtures/policy.json", import.meta.url)));
  for (const [year, expected] of [[2027, "2027-06-12"], [2028, "2028-06-12"]]) {
    const resume = {
      graduationYear: year,
      sha256: "a".repeat(64),
      sizeBytes: 1024,
      pageCount: 1
    };
    const compiled = compileKnownAnswers(policy, "edu", { resume });
    const graduation = new FakeControl({ label: "Expected graduation date", required: true, type: "date" });
    const result = await scanAndFill({ answers: compiled, resume }, makeDocument([graduation]));
    assert.equal(graduation.value, expected);
    assert.equal(result.counts.verified, 1);
    assert.equal(JSON.stringify(result).includes(expected), false);
  }
  for (const resume of [
    undefined,
    { year: 2028, sha256: "a".repeat(64), sizeBytes: 1024, pageCount: 1 },
    { graduationYear: 2027 }
  ]) {
    const graduation = new FakeControl({ label: "Expected graduation date", required: true, type: "date" });
    const result = await scanAndFill({ answers: { education: { endDate: { value: "2027-06-12" } } }, resume }, makeDocument([graduation]));
    assert.equal(graduation.value, "");
    assert.equal(result.residualRequired.length, 1);
  }
});

test("generic fixture declares stable metadata and contains no real applicant data", () => {
  const fixture = readFileSync(FIXTURE_PATH, "utf8");
  assert.match(fixture, /data-fixture="generic-application"/);
  assert.match(fixture, /data-fixture-version="1"/);
  assert.match(fixture, /data-purpose="deterministic-form-engine"/);
  // No trace of the configured applicant: full name, any track email, or its school domain.
  const identity = [APPLICANT.fileNamePrefix.replace(/_/g, " "), ...Object.values(APPLICANT.tracks).flatMap(track => track.identityEmails)];
  identity.push(...APPLICANT.tracks.edu.identityEmails.map(email => email.split("@")[1]));
  for (const value of identity) assert.equal(fixture.toLowerCase().includes(value.toLowerCase()), false, value);
});

test("scanPage captures real label plus fieldset legend without current values", () => {
  const group = fieldset("Are you willing to relocate?");
  const yes = new FakeControl({ label: "Yes", name: "relocate", type: "radio", fieldset: group, required: true });
  yes.value = "must-never-leak";
  const document = makeDocument([yes]);

  const inventory = scanPage(document);
  assert.equal(inventory.page.host, "jobs.fixture.example");
  assert.equal(inventory.controls[0].label, "Are you willing to relocate? Yes");
  assert.equal(inventory.controls[0].required, true);
  assert.equal(JSON.stringify(inventory).includes("must-never-leak"), false);
});

test("control labels can come from a unique preceding sibling in a compact field wrapper", () => {
  const control = new FakeControl();
  control.value = "must-never-leak";
  const label = { innerText: "Email *", textContent: "Email *", contains: () => false };
  const field = {
    innerText: "", textContent: "", children: [control], parentElement: null,
    contains: candidate => candidate === control,
    querySelectorAll: () => [control]
  };
  const wrapper = {
    tagName: "DIV", innerText: "Email *", textContent: "Email *", children: [label, field], parentElement: null,
    contains: candidate => candidate === control || candidate === field,
    querySelectorAll: () => [control]
  };
  control.parentElement = field;
  field.parentElement = wrapper;
  const document = makeDocument([control]);
  assert.equal(controlLabel(control), "Email *");
  assert.equal(JSON.stringify(controlLabel(control)).includes(control.value), false);
});

test("scanAndFill excludes disabled, hidden, inert, readonly, transparent, and honeypot controls", async () => {
  const visible = new FakeControl({ label: "Legal first name", autocomplete: "given-name", required: true });
  const disabled = new FakeControl({ label: "Legal first name", disabled: true, required: true });
  const hidden = new FakeControl({ label: "Legal first name", hidden: true, required: true });
  const readonly = new FakeControl({ label: "Legal first name", readOnly: true, required: true });
  const transparent = new FakeControl({ label: "Legal first name", opacity: "0", required: true });
  const honeypot = new FakeControl({ label: "Legal first name", name: "candidate_honeypot", required: true });
  const inert = new FakeControl({ label: "Legal first name", required: true });
  inert.closest = selector => selector.includes("[inert]") ? inert : null;

  const result = await scanAndFill({ answers }, makeDocument([
    visible, disabled, hidden, readonly, transparent, honeypot, inert
  ]));
  assert.equal(result.counts.scanned, 1);
  assert.equal(result.counts.verified, 1);
  assert.deepEqual(visible.events, ["focus", "input", "change", "blur", "focusout"]);
  assert.deepEqual(disabled.events, []);
  assert.deepEqual(hidden.events, []);
  assert.deepEqual(readonly.events, []);
  assert.deepEqual(transparent.events, []);
  assert.deepEqual(honeypot.events, []);
  assert.deepEqual(inert.events, []);
});

test("third-party identity ambiguity and exact-readback failures remain residual", async () => {
  const reference = new FakeControl({ label: "Reference first name", required: true });
  const transformed = new FakeControl({ label: "Legal first name", required: true });
  Object.defineProperty(transformed, "value", {
    configurable: true,
    get: () => "FORMATTED-DIFFERENTLY",
    set: () => {}
  });

  const result = await scanAndFill({ answers }, makeDocument([reference, transformed]));
  assert.deepEqual(result.residualRequired.map(item => item.reason).sort(), ["readback-failed", "unmapped-required"]);
  assert.equal(result.counts.verified, 0);
});

test("identity email fill never overwrites a nonempty conflicting identity", async () => {
  const email = new FakeControl({ label: "Email", type: "email", required: true });
  email.value = "other@university.example";
  await assert.rejects(
    scanAndFill({ answers }, makeDocument([email])),
    error => error?.code === "IDENTITY_CONTEXT_CHANGED"
  );
  assert.equal(email.value, "other@university.example");
  assert.deepEqual(email.events, []);
});

test("fills radio groups and selects by one unique exact option with exact readback", async () => {
  const relocation = fieldset("Are you willing to relocate?");
  const no = new FakeControl({ label: "No", fieldset: relocation, name: "relocate", type: "radio", required: true });
  no.value = "n";
  const yes = new FakeControl({ label: "Yes", fieldset: relocation, name: "relocate", type: "radio", required: true });
  yes.value = "y";
  const state = new FakeControl({
    label: "State / Province",
    options: ["Select", "California", "Nevada"],
    required: true,
    tagName: "SELECT",
    type: "select-one"
  });

  const result = await scanAndFill({ answers }, makeDocument([no, yes, state]));
  assert.equal(yes.checked, true);
  assert.equal(no.checked, false);
  assert.equal(state.value, "California");
  assert.equal(result.counts.verified, 2);
  assert.equal((await readbackControl([no, yes], "Yes")).matches, true);
  assert.equal((await readbackControl(state, "California")).matches, true);
});

test("duplicate normalized select options remain residual instead of guessing", async () => {
  const state = new FakeControl({
    label: "State / Province",
    options: ["California", " california "],
    required: true,
    tagName: "SELECT",
    type: "select-one"
  });

  const result = await scanAndFill({ answers }, makeDocument([state]));
  assert.deepEqual(result.residualRequired, [{
    label: "State / Province",
    kind: "select-one",
    reason: "ambiguous-option"
  }]);
});

test("real PREPARE_PAGE resume metadata maps to a bound attachment descriptor", async () => {
  const resume = new FakeControl({
    accept: ".pdf",
    id: "resume-input",
    label: "Upload resume",
    name: "resumeUpload",
    required: true,
    type: "file"
  });

  const result = await scanAndFill({
    answers,
    resume: {
      path: "/private/synthetic-resume-97531.pdf",
      sha256: "a".repeat(64),
      sizeBytes: 1024,
      pageCount: 1
    }
  }, makeDocument([resume]));
  assert.equal(result.attachments.length, 1);
  assert.deepEqual({ ...result.attachments[0], binding: undefined }, {
    semanticKey: "resume",
    controlType: "file",
    label: "Upload resume",
    ariaLabel: "",
    question: "upload resume",
    name: "resume upload",
    id: "resume input",
    accept: ".pdf",
    multiple: false,
    required: true,
    binding: undefined
  });
  assert.match(result.attachments[0].binding.documentEpoch, /^[A-Za-z0-9_-]{32,128}$/);
  assert.match(result.attachments[0].binding.nodeToken, /^[A-Za-z0-9_-]{32,128}$/);
  assert.equal(resume.value, "");
  assert.deepEqual(resume.events, []);
  assert.equal(JSON.stringify(result).includes("/private/"), false);
});

test("required custom widgets remain residual when exact readback is unsafe", async () => {
  const custom = new FakeControl({
    label: "Legal first name",
    required: true,
    role: "combobox",
    tagName: "DIV",
    type: ""
  });

  const result = await scanAndFill({ answers }, makeDocument([custom]));
  assert.equal(result.residualRequired.length, 1);
  assert.equal(result.residualRequired[0].label, "Legal first name");
  assert.equal(result.residualRequired[0].kind, "combobox");
  assert.ok(["unsupported-control", "unmapped-required", "options-unavailable", "write-failed", "stale-control", "readback-failed"].includes(result.residualRequired[0].reason), result.residualRequired[0].reason);
  // The widget driver may open the list, but nothing is committed without a matching option.
  assert.equal(custom.events.includes("change"), false);
});

test("unresolved variant decisions are not silently selected", async () => {
  const major = new FakeControl({
    label: "Major / field of study",
    options: ["Business Economics", "Economics"],
    required: true,
    tagName: "SELECT",
    type: "select-one"
  });
  const graduation = new FakeControl({ label: "Expected graduation date", required: true, type: "date" });
  const withEndDateChoices = structuredClone(answers);
  withEndDateChoices.education = { endDate: { options: ["2027-06-12", "2028-06-12"] } };

  const result = await scanAndFill({ answers: withEndDateChoices }, makeDocument([major, graduation]));
  assert.equal(major.value, "Business Economics");
  assert.equal(graduation.value, "");
  assert.ok(result.residualRequired.some(item => item.reason === "unresolved-answer"));
});

test("preference lists are never serialized into text controls", async () => {
  const major = new FakeControl({ label: "Major / field of study", required: true });
  const result = await scanAndFill({ answers }, makeDocument([major]));

  assert.equal(major.value, "");
  assert.deepEqual(result.residualRequired, [{
    label: "Major / field of study",
    kind: "text",
    reason: "unresolved-answer"
  }]);
});

test("explicitly resolved values fill without leaking answers into summaries", async () => {
  const salary = new FakeControl({ label: "Salary requirements", required: true });
  const salaryAnswers = structuredClone(answers);
  salaryAnswers.compensation = { rule: "Use the published range when available" };
  const secret = "USD-SYNTHETIC-RANGE-97531";

  const result = await scanAndFill({
    answers: salaryAnswers,
    resolved: { "compensation.rule": secret }
  }, makeDocument([salary]));

  assert.equal(result.counts.verified, 1);
  assert.equal(salary.value, secret);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(await fillControl(salary, secret)).includes(secret), false);
});

test("rejects resolved overrides of canonical identity before writing", async () => {
  const firstName = new FakeControl({ label: "Legal first name", required: true });
  const document = makeDocument([firstName]);

  await assert.rejects(
    scanAndFill({ answers, resolved: { "identity.firstName": "" } }, document),
    error => error?.code === "INVALID_RESOLVED_ANSWERS"
  );
  assert.equal(firstName.value, "");
  assert.deepEqual(firstName.events, []);
});

test("waits for framework settle and rejects a reverted write", async () => {
  const firstName = new FakeControl({ label: "Legal first name", required: true });
  let scheduled = false;
  firstName.onDispatch = () => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => { firstName.value = ""; }, 0);
  };

  const result = await scanAndFill({ answers }, makeDocument([firstName]));
  assert.equal(result.counts.verified, 0);
  assert.deepEqual(result.residualRequired, [{
    label: "Legal first name",
    kind: "text",
    reason: "readback-failed"
  }]);
});

test("treats HTML validity failure as an unverified required field", async () => {
  const firstName = new FakeControl({ label: "Legal first name", required: true, valid: false });
  const result = await scanAndFill({ answers }, makeDocument([firstName]));

  assert.equal(result.counts.verified, 0);
  assert.equal(result.residualRequired[0].reason, "readback-failed");
});

test("reports validation presence without forwarding page secrets or paths", async () => {
  const visibleError = new FakeControl({ label: "" });
  visibleError.textContent = "Bad /Users/example/resume.pdf secret@example.test 555-555-5555";
  const hiddenError = new FakeControl({ hidden: true });
  hiddenError.textContent = "password-value-97531";

  const result = await scanAndFill({ answers }, makeDocument([], { errors: [visibleError, hiddenError] }));
  assert.deepEqual(result.validationMessages, [
    { message: "Validation error", hidden: false },
    { message: "Validation error", hidden: true }
  ]);
  assert.equal(JSON.stringify(result).includes("Users/private"), false);
  assert.equal(JSON.stringify(result).includes("password-value"), false);
});

test("DOM, action, and validation query failures stop with typed errors", async () => {
  await assert.rejects(
    scanAndFill({ answers }, { querySelectorAll() { throw new Error("fixture"); } }),
    error => error?.code === "DOM_SCAN_FAILED"
  );

  const actionFailure = makeDocument([]);
  const actionQuery = actionFailure.querySelectorAll;
  actionFailure.querySelectorAll = selector => {
    if (selector.includes("submit")) throw new Error("fixture");
    return actionQuery.call(actionFailure, selector);
  };
  await assert.rejects(scanAndFill({ answers }, actionFailure), error => error?.code === "ACTION_SCAN_FAILED");

  const validationFailure = makeDocument([]);
  const validationQuery = validationFailure.querySelectorAll;
  validationFailure.querySelectorAll = selector => {
    if (selector.includes("aria-invalid")) throw new Error("fixture");
    return validationQuery.call(validationFailure, selector);
  };
  await assert.rejects(scanAndFill({ answers }, validationFailure), error => error?.code === "VALIDATION_SCAN_FAILED");
});

test("scan and fill never clicks safe or final actions", async () => {
  const actions = [];
  for (const label of ["Save and Continue", "Submit application"]) {
    const action = new FakeControl({ label, tagName: "BUTTON", type: "button" });
    action.textContent = label;
    action.innerText = label;
    action.clicks = 0;
    action.click = () => { action.clicks += 1; };
    actions.push(action);
  }

  const result = await scanAndFill({ answers }, makeDocument([], { actions }));
  assert.equal(result.safeAdvance.kind, "safe-next");
  assert.match(result.safeAdvance.binding.documentEpoch, /^[A-Za-z0-9_-]{32,128}$/);
  assert.match(result.safeAdvance.binding.nodeToken, /^[A-Za-z0-9_-]{32,128}$/);
  assert.equal(result.finalSubmit.kind, "final-submit");
  assert.deepEqual(actions.map(action => action.clicks), [0, 0]);

  const receipt = activateSafeAdvance(result.safeAdvance, actions[0].ownerDocument);
  assert.deepEqual(receipt, {
    activated: true,
    kind: "safe-next",
    binding: result.safeAdvance.binding
  });
  assert.deepEqual(actions.map(action => action.clicks), [1, 0]);
});

test("bound safe navigation refuses stale, relabeled, or final-action controls", async () => {
  const action = new FakeControl({ label: "Continue", tagName: "BUTTON", type: "button" });
  action.textContent = "Continue";
  action.innerText = "Continue";
  action.clicks = 0;
  action.click = () => { action.clicks += 1; };
  const document = makeDocument([], { actions: [action] });
  const initial = await scanAndFill({ answers }, document);

  action.labels = [{ textContent: "Submit application" }];
  action.textContent = "Submit application";
  action.innerText = "Submit application";
  assert.throws(
    () => activateSafeAdvance(initial.safeAdvance, document),
    error => error?.code === "SAFE_ACTION_BINDING_CHANGED"
  );
  assert.equal(action.clicks, 0);

  action.labels = [{ textContent: "Continue" }];
  action.textContent = "Continue";
  action.innerText = "Continue";
  action.disabled = true;
  assert.throws(
    () => activateSafeAdvance(initial.safeAdvance, document),
    error => error?.code === "STALE_NODE_BINDING"
  );
  assert.equal(action.clicks, 0);
});

test("engine extends the shared browser namespace", () => {
  for (const name of ["scanAndFill", "scanPage", "fillControl", "readbackControl", "findSafeAdvance", "inspectFinalSubmit", "activateSafeAdvance"]) {
    assert.equal(typeof globalThis.InternshipApply[name], "function", name);
  }
});

test("all content scripts execute as classic Manifest V3 scripts in dependency order", () => {
  const context = vm.createContext({});
  for (const file of ["field-model.js", "matcher.js", "dom.js", "widgets.js", "no-submit.js", "engine.js"]) {
    const source = readFileSync(new URL(`../../extension/content/${file}`, import.meta.url), "utf8");
    new vm.Script(source, { filename: file }).runInContext(context);
  }
  for (const name of ["scanAndFill", "scanPage", "matchSemanticField", "findSafeAdvance"]) {
    assert.equal(typeof context.InternshipApply[name], "function", name);
  }
});


test("checkbox answers require explicit current option polarity", async () => {
  for (const answer of ["Yes", "No"]) {
    for (const option of ["Yes", "No"]) {
      const control = new FakeControl({
        label: option, fieldset: fieldset("Are you at least 18 years old?"), type: "checkbox"
      });
      const result = await scanAndFill({ answers: { identity: { ageAtLeast18: { value: answer } } } }, makeDocument([control]));
      assert.equal(control.checked, option === answer);
      assert.equal(result.counts.verified, 1);
    }
  }
  const ambiguous = new FakeControl({ label: "Are you at least 18 years old?", type: "checkbox", required: true });
  const result = await scanAndFill({ answers: { identity: { ageAtLeast18: { value: "Yes" } } } }, makeDocument([ambiguous]));
  assert.equal(ambiguous.checked, false);
  assert.equal(result.counts.verified, 0);
  assert.equal(result.residualRequired.length, 1);
});

test("later controls are rechecked for live traps and actionability before writing", async () => {
  for (const mutate of [
    control => { control.name = "emailHoneypot"; },
    control => { control.hidden = true; },
    control => { control.disabled = true; },
    control => { control.labels = [{ textContent: "Personal email" }]; }
  ]) {
    const first = new FakeControl({ label: "First name", required: true });
    const email = new FakeControl({ label: "Email", required: true });
    first.onDispatch = () => mutate(email);
    const result = await scanAndFill({ answers }, makeDocument([first, email]));
    assert.equal(email.value, "");
    assert.equal(result.counts.verified, 1);
  }
});

test("post-write semantic ownership, trap and actionability changes cannot verify", async () => {
  for (const mutate of [
    control => { control.name = "personalEmail"; control.labels = [{ textContent: "Personal email" }]; },
    control => { control.name = "emailHoneypot"; },
    control => { control.labels = [{ textContent: "Emergency contact email" }]; },
    control => { control.disabled = true; },
    control => { control.hidden = true; }
  ]) {
    const email = new FakeControl({ label: "Email", required: true });
    email.onDispatch = () => mutate(email);
    const result = await scanAndFill({ answers }, makeDocument([email]));
    assert.equal(result.counts.verified, 0);
    assert.equal(result.residualRequired.length, 1);
    assert.equal(JSON.stringify(result).includes(answers.identity.email), false);
  }
});

test("a radio event cannot relabel another option before its write", async () => {
  const question = fieldset("Are you willing to relocate?");
  const no = new FakeControl({ label: "No", fieldset: question, name: "relocate", type: "radio", required: true });
  const yes = new FakeControl({ label: "Yes", fieldset: question, name: "relocate", type: "radio", required: true });
  no.checked = true;
  no.onDispatch = () => { yes.labels = [{ textContent: "No" }]; };
  const result = await scanAndFill({ answers }, makeDocument([no, yes]));
  assert.equal(yes.checked, false);
  assert.equal(result.counts.verified, 0);
});


test("checkbox conflicting accessible option labels remain unresolved", async () => {
  const control = new FakeControl({ label: "Are you at least 18 years old? No", type: "checkbox", required: true });
  control.setAttribute("aria-label", "Are you at least 18 years old? Yes");
  const result = await scanAndFill({ answers: { identity: { ageAtLeast18: { value: "No" } } } }, makeDocument([control]));
  assert.equal(control.checked, false);
  assert.equal(result.counts.verified, 0);
});


test("node binding is stable only for the original live node and document", () => {
  const control = new FakeControl({ label: "First name" });
  const root = makeDocument([control]);
  const binding = createNodeBinding(control, root);
  assert.deepEqual(createNodeBinding(control, root), binding);
  assert.equal(resolveNodeBinding(root, binding), control);
  control.setAttribute("data-internship-apply-node-binding", "x".repeat(32));
  assert.throws(() => createNodeBinding(control, root), { code: "STALE_NODE_BINDING" });
});

test("a replacement node cannot reuse a copied binding token", () => {
  const control = new FakeControl({ label: "First name" });
  const root = makeDocument([control]);
  const binding = createNodeBinding(control, root);
  const replacement = new FakeControl({ label: "First name" });
  replacement.ownerDocument = root;
  replacement.setAttribute("data-internship-apply-node-binding", binding.nodeToken);
  control.isConnected = false;
  root.contains = node => node === replacement;
  root.querySelectorAll = selector => selector.includes('data-internship-apply-node-binding="')
    ? (selector.includes(replacement.getAttribute("data-internship-apply-node-binding")) ? [replacement] : [])
    : [replacement];
  assert.throws(() => resolveNodeBinding(root, binding), { code: "STALE_NODE_BINDING" });
  const fresh = createNodeBinding(replacement, root);
  assert.notEqual(fresh.nodeToken, binding.nodeToken);
  assert.equal(resolveNodeBinding(root, fresh), replacement);
  assert.throws(() => resolveNodeBinding(root, binding), { code: "STALE_NODE_BINDING" });
});

test("only a file input may be bound while hidden, and only when the caller asks for it", () => {
  const file = new FakeControl({ label: "", type: "file", hidden: true });
  const text = new FakeControl({ label: "Name", hidden: true });
  const root = makeDocument([file, text]);
  assert.throws(() => createNodeBinding(file, root), { code: "NODE_BINDING_FAILED" });
  const binding = createNodeBinding(file, root, { hiddenUpload: true });
  assert.equal(resolveNodeBinding(root, binding), file);
  assert.throws(() => createNodeBinding(text, root, { hiddenUpload: true }), { code: "NODE_BINDING_FAILED" });
});

test("a success announcement in a live region is not a validation error", async () => {
  const uploaded = new FakeControl({ label: "" });
  uploaded.setAttribute("role", "alert");
  uploaded.textContent = "GTM.pdf successfully uploaded";
  uploaded.innerText = "GTM.pdf successfully uploaded";
  const failed = new FakeControl({ label: "" });
  failed.setAttribute("role", "alert");
  failed.textContent = "Upload failed: file is required";
  failed.innerText = "Upload failed: file is required";
  const result = await scanAndFill({ answers }, makeDocument([], { errors: [uploaded, failed] }));
  assert.deepEqual(result.validationMessages, [{ message: "Validation error", hidden: false }]);
});

test("a field that already holds the planned value counts as filled and verified", async () => {
  const firstName = new FakeControl({ label: "Legal first name", required: true });
  firstName.value = "Alex";
  const result = await scanAndFill({ answers: { identity: { firstName: { value: "Alex" } } } }, makeDocument([firstName]));
  assert.ok(result.counts.verified <= result.counts.filled);
  assert.equal(result.counts.verified, 1);
});

test("option picking expands short country names and ignores dial codes", () => {
  const context = vm.createContext({});
  for (const file of ["field-model.js", "matcher.js", "dom.js", "widgets.js"]) {
    new vm.Script(readFileSync(new URL(`../../extension/content/${file}`, import.meta.url), "utf8"), { filename: file }).runInContext(context);
  }
  const { pickOption } = context.InternshipApply;
  const options = ["United States Minor Outlying Islands (+1)", "United States of America (+1)", "United Kingdom (+44)"].map(text => ({ text }));
  assert.equal(pickOption(options, ["United States"]).text, "United States of America (+1)");
  assert.equal(pickOption(options, ["United States of America"]).text, "United States of America (+1)");
  assert.equal(pickOption(options, ["Canada"]), null);
  const greenhouse = ["United States Minor Outlying Islands+1", "United States+1", "Canada+1"].map(text => ({ text }));
  assert.equal(pickOption(greenhouse, ["United States"]).text, "United States+1");
  assert.equal(pickOption(greenhouse, ["United States of America"]).text, "United States+1");
  const terms = ["Spring 2027", "Fall 2027", "Spring 2028", "Fall 2028", "Other"].map(text => ({ text }));
  assert.equal(pickOption(terms, ["2028-06-12"]).text, "Spring 2028");
  assert.equal(pickOption(terms, ["June 2028"]).text, "Spring 2028");
  assert.equal(pickOption(["06/2028", "07/2028"].map(text => ({ text })), ["2028-06"]).text, "06/2028");
  assert.equal(pickOption(["Graduated", "Before July 2027", "December 2027", "2028"].map(text => ({ text })), ["2028-06"]).text, "2028");
  assert.equal(pickOption(["Yes", "No", "Decline To Self Identify"].map(text => ({ text })), ["Hispanic/Latino", "Black", "Yes"]).text, "Yes");
  const doubled = ["Adobe Recruiting Team", "Adobe Recruiting Team", "Job Board", "Job Board", "Through my University", "Through my University"].map(text => ({ text }));
  assert.equal(pickOption(doubled, ["Recruiter", "University"]).text, "Through my University");
});

test("a field already showing its answer without the trailing abbreviation is not re-typed", async () => {
  const school = new FakeControl({ label: "School or University", required: true });
  school.value = "Example State University";
  const result = await fillControl(school, "Example State University (ESU)", {});
  assert.equal(result.written, false);
  assert.equal(result.verified, true);
  assert.equal(school.value, "Example State University");
});

test("resume-section fields rewrite Workday's parsed values that only loosely match (comma, first bullet, line breaks)", async () => {
  const location = new FakeControl({ label: "Location" });
  location.value = "San Carlos CA";
  makeDocument([location]);
  const where = await fillControl(location, "San Carlos, CA", { exact: true });
  assert.equal(where.written, true);
  assert.equal(location.value, "San Carlos, CA");
  const role = new FakeControl({ label: "Role Description", type: "textarea" });
  const bullets = "• Identified MicroFactory's launch, negotiated and procured it at ~1/3 list price\n• Fixed the slow applicant review process";
  role.value = "Identified MicroFactory's launch, negotiated and procured it\nat ~1/3 list price\n• Fixed the slow applicant review process";
  makeDocument([role]);
  const described = await fillControl(role, bullets, { exact: true });
  assert.equal(described.written, true);
  assert.equal(role.value, bullets);
  const already = new FakeControl({ label: "Location" });
  already.value = "San Carlos, CA";
  assert.equal((await fillControl(already, "San Carlos, CA", { exact: true })).written, false);
});

test("a stale resume upload from an earlier run is removable, but never this run's own file", () => {
  const mine = "Alex_Applicant_Intel_Technical_Sales_Intern_Bachelors_Resume.pdf";
  assert.equal(isStaleResumeFile("Alex_Applicant_Federal_Reserve_Bank_of_San_Francisco_Analyst_Resume.pdf", mine), true);
  assert.equal(isStaleResumeFile("Alex_Applicant_Resume.pdf", mine), true);
  assert.equal(isStaleResumeFile("BA_27.pdf", mine), true);
  assert.equal(isStaleResumeFile(mine, mine), false);
  assert.equal(isStaleResumeFile("Transcript.pdf", mine), false);
  assert.equal(isStaleResumeFile("Cover_Letter.pdf", mine), false);
});

test("a date answer is written one segment per Workday date box", async () => {
  const month = new FakeControl({ label: "What is your expected graduation date? MM" });
  month.id = "primaryQuestionnaire--x-dateSectionMonth-input";
  const year = new FakeControl({ label: "What is your expected graduation date? YYYY" });
  year.id = "primaryQuestionnaire--x-dateSectionYear-input";
  const day = new FakeControl({ label: "What is your expected graduation date? DD" });
  day.id = "primaryQuestionnaire--x-dateSectionDay-input";
  const answers = { recorded: { grad: { kind: "value", exact: ["what is your expected graduation date mm", "what is your expected graduation date yyyy", "what is your expected graduation date dd"], patterns: [], guards: [], control: "any", scope: "global", value: "2028-06" } } };
  await scanAndFill({ answers }, makeDocument([month, day, year]));
  assert.equal(month.value, "06");
  assert.equal(year.value, "2028");
  assert.equal(day.value, "01");
});

test("a free-text date question that names its format gets the date in that format", async () => {
  const grad = new FakeControl({ label: "What is your current estimated graduation date (please enter in this format MM/YYYY)?", required: true });
  grad.value = "2028-06-12";
  const answers = { recorded: { grad: { kind: "value", exact: [], patterns: ["\\bgraduation date\\b"], guards: [], control: "any", scope: "global", value: "2028-06" } } };
  await scanAndFill({ answers }, makeDocument([grad]));
  assert.equal(grad.value, "06/2028");
});

test("a checkbox group with its own 'none' option ticks only that box and leaves the rest unticked", async () => {
  const labels = ["Employee", "Intern", "Temporary Agency or Vendor", "Other", "I have not worked for Adobe in the past."];
  const boxes = labels.map(label => new FakeControl({ label, type: "checkbox", required: true }));
  const group = { querySelectorAll: () => boxes };
  for (const box of boxes) {
    const base = box.closest.bind(box);
    box.closest = selector => selector.includes("CheckboxGroup") ? group : base(selector);
  }
  const answers = { recorded: {
    notWorked: { kind: "check", exact: ["i have not worked for adobe in the past"], patterns: [], guards: [], control: "choice", scope: "global", value: true },
    intern: { kind: "value", exact: ["intern"], patterns: [], guards: [], control: "any", scope: "global", value: "Summer 2027" }
  } };
  const result = await scanAndFill({ answers }, makeDocument(boxes));
  assert.deepEqual(boxes.map(box => box.checked), [false, false, false, false, true]);
  assert.deepEqual(result.residualRequired, []);
});

test("a slash-joined preferred answer beats a later fallback that only matches by prefix", () => {
  const context = vm.createContext({});
  for (const file of ["field-model.js", "matcher.js", "dom.js", "widgets.js"]) {
    new vm.Script(readFileSync(new URL(`../../extension/content/${file}`, import.meta.url), "utf8"), { filename: file }).runInContext(context);
  }
  const { pickOption } = context.InternshipApply;
  const samsara = ["Black / of African descent", "East Asian (inclusive of Chinese, Japanese)", "Latinx / Hispanic", "Middle Eastern", "White", "I don't wish to answer"].map(text => ({ text }));
  assert.equal(pickOption(samsara, ["Hispanic/Latino", "Black"]).text, "Latinx / Hispanic");
  const noHispanic = ["Black / of African descent", "White", "I don't wish to answer"].map(text => ({ text }));
  assert.equal(pickOption(noHispanic, ["Hispanic/Latino", "Black"]).text, "Black / of African descent");
  const notion = ["Hispanic or Latino", "White (Not Hispanic or Latino)", "Black or African American (Not Hispanic or Latino)", "Asian (Not Hispanic or Latino)", "Decline to self-identify"].map(text => ({ text }));
  assert.equal(pickOption(notion, ["Hispanic/Latino", "Black"]).text, "Hispanic or Latino");
  const plainBlack = ["Black", "Hispanic or Latino", "White"].map(text => ({ text }));
  assert.equal(pickOption(plainBlack, ["Hispanic/Latino", "Black"]).text, "Hispanic or Latino");
  const gpa = ["Not Applicable", "4.0 out of 4.0", "3.7 out of 4.0", "3.6 out of 4.0", "3.5 out of 4.0", "3.6 out of 5.0"].map(text => ({ text }));
  assert.equal(pickOption(gpa, ["3.58"]).text, "3.6 out of 4.0");
  assert.equal(pickOption(gpa, ["3.65"]).text, "3.6 out of 4.0");
  const coop = ["Monday, January 4, 2027- March 26,2027", "Monday, February 1, 2027- April 23,2027", "Monday, March 1, 2027- May 21,2027"].map(text => ({ text }));
  assert.equal(pickOption(coop, ["2027-01-04", "2027-03-29", "2027-06-12"]).text, "Monday, January 4, 2027- March 26,2027");
  assert.equal(pickOption(coop.slice(1), ["2027-01-04", "2027-03-29", "2027-06-12"]), null);
  const weeks = ["12", "13", "14", "15", "16", "17+"].map(text => ({ text }));
  assert.equal(pickOption(weeks, ["__shortest__"]).text, "12");
  const veteran = ["I am a protected veteran", "I am not a protected veteran", "I prefer to self describe", "I don't wish to answer"].map(text => ({ text }));
  assert.equal(pickOption(veteran, ["No", "__negative__"]).text, "I am not a protected veteran");
});

test("a veteran-status preference list fills the site's own 'not a protected veteran' option", async () => {
  const select = new FakeControl({ label: "Protected veteran status", tagName: "SELECT", type: "select-one", required: true,
    options: ["Select...", "I am a protected veteran", "I am not a protected veteran", "I don't wish to answer"] });
  const answers = { disclosures: { veteranStatus: { options: ["I am not a protected veteran", "I am not a veteran", "No", "__negative__"] } } };
  const result = await scanAndFill({ answers }, makeDocument([select]));
  assert.equal(select.value, "I am not a protected veteran", JSON.stringify({ m: result.mappings, r: result.residualRequired, c: result.counts }));
  assert.deepEqual(result.residualRequired, []);
});

test("an 'If you selected Other' detail box stays empty even when a bank pattern matches it", async () => {
  const detail = new FakeControl({ label: "If you selected 'Other' for where you learned about Samsara, please share additional details." });
  const answers = { recorded: { how_heard: { kind: "options", exact: [], patterns: ["\\b(?:learned|learn) about\\b"], guards: [], control: "any", scope: "global", options: ["Recruiter"] } } };
  await scanAndFill({ answers }, makeDocument([detail]));
  assert.equal(detail.value, "");
});

test("Ashby: a legend-less fieldset's heading label names the group, its class marks it required, and an option answer ticks one box", async () => {
  const heading = { tagName: "LABEL", textContent: "Degree Type", innerText: "Degree Type", querySelector: () => null,
    getAttribute: name => name === "class" ? "_heading_f7cvd_52 _required_f7cvd_91" : null };
  const labels = ["Undergraduate/Bachelors", "Master's", "PhD", "MBA"];
  const boxes = labels.map(label => new FakeControl({ label, type: "checkbox", name: label }));
  const set = {
    children: [heading],
    querySelector: selector => selector.includes("legend") ? null : null,
    querySelectorAll: () => boxes
  };
  for (const box of boxes) {
    box.fieldset = set;
    const base = box.closest.bind(box);
    box.closest = selector => selector.includes("fieldset") ? set : base(selector);
  }
  const answers = { recorded: { degree: { kind: "options", exact: [], patterns: ["^degree type\\b"], guards: [], control: "choice", scope: "global", options: ["Bachelor's", "Undergraduate/Bachelors", "Undergraduate"] } } };
  const result = await scanAndFill({ answers }, makeDocument(boxes));
  assert.deepEqual(boxes.map(box => box.checked), [true, false, false, false], JSON.stringify({ m: result.mappings, r: result.residualRequired }));
  assert.deepEqual(result.residualRequired, []);
});

test("an '__all__' answer to a checkbox group ticks every option", async () => {
  const boxes = ["New York, NY", "San Francisco, CA"].map(label => new FakeControl({ label, type: "checkbox", name: label }));
  const set = { children: [{ tagName: "LABEL", textContent: "Please indicate all of the locations that you would be interested in relocating to", innerText: "Please indicate all of the locations that you would be interested in relocating to", querySelector: () => null, getAttribute: () => null }],
    querySelector: () => null, querySelectorAll: () => boxes };
  for (const box of boxes) { box.fieldset = set; const base = box.closest.bind(box); box.closest = selector => selector.includes("fieldset") ? set : base(selector); }
  const answers = { recorded: { any: { kind: "options", exact: [], patterns: ["\\blocations? that you would be interested in\\b"], guards: [], control: "choice", scope: "global", options: ["__all__"] } } };
  await scanAndFill({ answers }, makeDocument(boxes));
  assert.deepEqual(boxes.map(box => box.checked), [true, true]);
});

test("Lever: a previously-employed checkbox group ticks only 'No' for a No answer", async () => {
  const labels = ["No", "Yes - I was an intern", "Yes - Full time employee"];
  const boxes = labels.map(label => new FakeControl({ label, type: "checkbox", required: true }));
  const question = { querySelectorAll: () => boxes };
  for (const box of boxes) { const base = box.closest.bind(box); box.closest = selector => selector.includes(".application-question") ? question : base(selector); }
  const answers = { recorded: { prev: { kind: "options", exact: ["no", "yes i was an intern", "yes full time employee"], patterns: [], guards: [], control: "choice", scope: "global", options: ["No", "I have never worked at this company", "I have not worked here"] } } };
  const result = await scanAndFill({ answers }, makeDocument(boxes));
  assert.deepEqual(boxes.map(box => box.checked), [true, false, false]);
  assert.deepEqual(result.residualRequired, []);
});

test("a Workday date box already showing its digits is retyped and committed with focusout", async () => {
  const context = vm.createContext({ setTimeout });
  for (const file of ["field-model.js", "matcher.js", "dom.js", "widgets.js"]) {
    new vm.Script(readFileSync(new URL(`../../extension/content/${file}`, import.meta.url), "utf8"), { filename: file }).runInContext(context);
  }
  const month = new FakeControl({ label: "Month" });
  month.id = "workExperience-12--startDate-dateSectionMonth-input";
  month.attributes.set("role", "spinbutton");
  month.value = "6";
  const result = await context.InternshipApply.fillWidget(month, "06", { root: { defaultView: { setTimeout } } });
  assert.equal(result.written, true);
  assert.ok(month.events.includes("focusout"));
  assert.ok(!month.events.includes("keydown"), "whole-value set, not per-character typing");
  assert.equal(Number(month.value), 6);
});

test("an employer-scoped answer applies on that employer's hosted Greenhouse form (?for=coinbase)", async () => {
  const select = new FakeControl({ label: "How did you hear about this job?", tagName: "SELECT", type: "select-one", options: ["Select...", "LinkedIn", "Referral"] });
  const doc = makeDocument([select]);
  doc.location = { hostname: "job-boards.greenhouse.io", href: "https://job-boards.greenhouse.io/embed/job_app?token=1&for=coinbase", pathname: "/embed/job_app" };
  const answers = { recorded: {
    how_heard: { kind: "options", exact: ["how did you hear about this job"], patterns: [], guards: [], control: "choice", scope: "global", options: ["LinkedIn"] },
    how_heard_coinbase: { kind: "options", exact: ["how did you hear about this job"], patterns: [], guards: [], control: "choice", scope: "employer", employer: "coinbase", options: ["Referral"] }
  } };
  await scanAndFill({ answers }, doc);
  assert.equal(select.value, "Referral");
});

test("page waits in a hidden or covered window keep their real duration without throttled timers", async () => {
  const context = vm.createContext({});
  new vm.Script(readFileSync(new URL("../../extension/content/field-model.js", import.meta.url), "utf8")).runInContext(context);
  const { pageDelay } = context.InternshipApply;
  let timerCalls = 0;
  const view = { MessageChannel, performance, setTimeout: (fn, ms) => { timerCalls += 1; return setTimeout(fn, ms); } };
  const hidden = { visibilityState: "hidden", defaultView: view };
  const start = performance.now();
  await pageDelay(hidden, 40);
  assert.ok(performance.now() - start >= 39, "the hidden wait lasted its full duration");
  assert.equal(timerCalls, 0, "a hidden page never waits on a (throttled) timer");
  await pageDelay({ visibilityState: "visible", defaultView: view }, 5);
  assert.equal(timerCalls, 1, "a visible page uses an ordinary timer");
});
