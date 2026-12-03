import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createHash } from "node:crypto";

function element({
  tagName = "DIV",
  type = "",
  role = "",
  text = "",
  label = "",
  value = "",
  required = false,
  dataAutomationId = "",
  children = []
} = {}) {
  const attributes = new Map();
  if (role) attributes.set("role", role);
  if (dataAutomationId) attributes.set("data-automation-id", dataAutomationId);
  const item = {
    tagName,
    type,
    role,
    value,
    required,
    disabled: false,
    hidden: false,
    readOnly: false,
    isConnected: true,
    textContent: text,
    innerText: text,
    labels: label ? [{ textContent: label, innerText: label }] : [],
    events: [],
    clicks: 0,
    children,
    getAttribute(name) { return attributes.get(name) ?? null; },
    setAttribute(name, next) { attributes.set(name, String(next)); },
    dispatchEvent(event) { this.events.push(event.type); },
    click() { this.clicks += 1; },
    closest() { return null; },
    contains(candidate) { return candidate === this || children.some(child => child.contains?.(candidate)); },
    querySelectorAll(selector) {
      if (selector !== "*") return [];
      return children.flatMap(child => [child, ...child.querySelectorAll("*")]);
    },
    matches() { return false; },
    getClientRects() { return [{ width: 100, height: 24 }]; }
  };
  return item;
}

function fixtureDocument({ controls = [], actions = [], headings = [], options = [], evidence = [], text = "", iframes = [], tokens = [] } = {}) {
  const attributes = new Map();
  const roots = [...controls, ...actions, ...headings, ...options, ...evidence, ...iframes, ...tokens];
  const all = roots.flatMap(item => [item, ...item.querySelectorAll("*")]);
  const root = {
    title: "Synthetic application",
    location: { href: "https://tenant.wd5.myworkdayjobs.com/apply", hostname: "tenant.wd5.myworkdayjobs.com", pathname: "/apply" },
    body: { innerText: text, textContent: text },
    documentElement: {
      getAttribute(name) { return attributes.get(name) ?? null; },
      setAttribute(name, value) { attributes.set(name, String(value)); }
    },
    defaultView: {
      Event: class Event { constructor(type) { this.type = type; } },
      getComputedStyle() { return { display: "block", visibility: "visible", opacity: "1", contentVisibility: "visible" }; },
      setTimeout
    },
    contains(candidate) { return all.includes(candidate); },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      const binding = selector.match(/^\[data-internship-apply-node-binding="([A-Za-z0-9_-]+)"\]$/);
      if (binding) return all.filter(item => item.getAttribute?.("data-internship-apply-node-binding") === binding[1]);
      if (selector === "iframe") return iframes;
      if (selector.includes("-response")) return tokens;
      if (selector.includes("aria-invalid")) return [];
      if (selector.includes("textarea") && selector.includes("select")) return controls;
      if (selector.includes("button") || selector.includes("input[type='submit']") || selector.includes("input[type=\"submit\"]")) return actions;
      if (selector.includes("input") || selector.includes("textarea") || selector.includes("select") || selector.includes("radiogroup")) return controls;
      if (selector.includes("role='option'") || selector.includes("role=\"option\"")) return options;
      if (selector.includes("h1") || selector.includes("h2") || selector.includes("legend")) return headings;
      if (selector.includes("data-automation-id")) return all.filter(item => item.getAttribute?.("data-automation-id"));
      return [];
    }
  };
  for (const item of all) item.ownerDocument = root;
  return root;
}

function loadRuntime(document, crypto = globalThis.crypto) {
  const context = vm.createContext({
    console,
    crypto,
    document,
    location: document.location,
    setTimeout,
    TextEncoder,
    URL
  });
  context.globalThis = context;
  for (const file of ["field-model.js", "matcher.js", "dom.js", "widgets.js", "no-submit.js", "engine.js", "sections.js", "runtime.js"]) {
    const source = readFileSync(new URL(`../../extension/content/${file}`, import.meta.url), "utf8");
    new vm.Script(source, { filename: file }).runInContext(context);
  }
  return context.InternshipApply;
}

test("runtime snapshots one bound document without exposing current field values", async () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email", value: "private@example.test" });
  const heading = element({ tagName: "H1", text: "My Information" });
  const document = fixtureDocument({ controls: [email], headings: [heading] });
  const api = loadRuntime(document);

  const first = await api.snapshotDocument(document);
  const second = await api.snapshotDocument(document);
  assert.equal(first.documentEpoch, second.documentEpoch);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.signals.heading, "My Information");
  assert.match(first.fingerprint, /^[a-f\d]{64}$/);
  assert.equal(JSON.stringify(first).includes("private@example.test"), false);
});

test("identity proof distinguishes guest, selected, and conflicting accounts", async () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email" });
  const document = fixtureDocument({ controls: [email] });
  const api = loadRuntime(document);
  const selected = "selected@school.example";

  assert.deepEqual(structuredClone(await api.verifySelectedIdentity({ email: selected }, document)), {
    verified: true,
    mode: "guest"
  });
  document.body.innerText = `Signed in as ${selected}`;
  assert.deepEqual(structuredClone(await api.verifySelectedIdentity({ email: selected }, document)), {
    verified: true,
    mode: "authenticated"
  });
  document.body.innerText = "Signed in as other@personal.example";
  assert.deepEqual(structuredClone(await api.verifySelectedIdentity({ email: selected }, document)), {
    verified: false,
    mode: "conflict"
  });
  document.body.innerText = "Signed in. Welcome, Other Applicant";
  assert.deepEqual(structuredClone(await api.verifySelectedIdentity({ email: selected }, document)), {
    verified: false,
    mode: "unknown"
  });
});

test("Workday custom choices search Economics first and commit one exact major", async () => {
  const major = element({
    tagName: "INPUT",
    role: "combobox",
    label: "Major / field of study",
    required: true,
    dataAutomationId: "major-field"
  });
  const business = element({ role: "option", text: "Business Economics" });
  const economics = element({ role: "option", text: "Economics" });
  const document = fixtureDocument({ controls: [major], options: [business, economics] });
  const api = loadRuntime(document);
  major.click = () => { major.clicks += 1; };
  business.click = () => { business.clicks += 1; major.value = "Business Economics"; };

  const binding = await api.snapshotDocument(document);
  const result = await api.scanApplicationPage({
    answers: {
      identity: { track: "edu" },
      major: { searchTerm: "Economics", options: ["Business Economics", "Economics"] }
    }
  }, binding, document);
  assert.equal(major.value, "Economics");
  assert.equal(result.customControls.length, 1);
  assert.equal(result.customControls[0].verified, false);
  assert.equal(Object.hasOwn(result.customControls[0], "receipt"), false);
  assert.deepEqual([...result.customControls[0].options], ["Business Economics", "Economics"]);

  const request = {
    semanticKey: "major",
    role: "combobox",
    locator: { accessibleName: "Major / field of study", dataAutomationId: "major-field" },
    optionPath: ["Business Economics"]
  };
  const receipt = await api.commitWorkdayCustom(request, document);
  assert.equal(business.clicks, 1);
  assert.equal(receipt.verified, true);
  assert.deepEqual([...receipt.optionPath], ["Business Economics"]);
});

test("a scan rejects a replacement document before its first field mutation", async () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email" });
  const document = fixtureDocument({ controls: [email] });
  const api = loadRuntime(document);
  const approved = await api.snapshotDocument(document);
  document.location.href = "https://foreign.example/apply";
  document.location.hostname = "foreign.example";
  document.location.pathname = "/apply";

  await assert.rejects(
    api.scanApplicationPage({ answers: { "identity.email": "selected@school.example" } }, approved, document),
    error => error?.code === "PAGE_BINDING_LOST"
  );
  assert.equal(email.value, "");
  assert.deepEqual(email.events, []);
});

test("a scan rejects same-document navigation that happens while its fingerprint is hashing", async () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email" });
  const document = fixtureDocument({ controls: [email] });
  let digestCalls = 0;
  let markDigestStarted;
  let releaseDigest;
  const digestStarted = new Promise(resolve => { markDigestStarted = resolve; });
  const crypto = {
    randomUUID: () => globalThis.crypto.randomUUID(),
    subtle: {
      async digest(algorithm, bytes) {
        digestCalls += 1;
        if (digestCalls !== 2) return globalThis.crypto.subtle.digest(algorithm, bytes);
        markDigestStarted();
        await new Promise(resolve => { releaseDigest = resolve; });
        return globalThis.crypto.subtle.digest(algorithm, bytes);
      }
    }
  };
  const api = loadRuntime(document, crypto);
  const approved = await api.snapshotDocument(document);
  const scan = api.scanApplicationPage({
    answers: { "identity.email": "selected@school.example" }
  }, approved, document);
  await digestStarted;
  document.location.href = "https://tenant.wd5.myworkdayjobs.com/other-application";
  document.location.pathname = "/other-application";
  releaseDigest();

  await assert.rejects(scan, error => error?.code === "PAGE_BINDING_LOST");
  assert.equal(email.value, "");
  assert.deepEqual(email.events, []);
});

test("a scan rejects a selected account change that happens while its fingerprint is hashing", async () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email" });
  const document = fixtureDocument({
    controls: [email],
    text: "Signed in as selected@school.example"
  });
  let digestCalls = 0;
  let markDigestStarted;
  let releaseDigest;
  const digestStarted = new Promise(resolve => { markDigestStarted = resolve; });
  const crypto = {
    randomUUID: () => globalThis.crypto.randomUUID(),
    subtle: {
      async digest(algorithm, bytes) {
        digestCalls += 1;
        if (digestCalls !== 2) return globalThis.crypto.subtle.digest(algorithm, bytes);
        markDigestStarted();
        await new Promise(resolve => { releaseDigest = resolve; });
        return globalThis.crypto.subtle.digest(algorithm, bytes);
      }
    }
  };
  const api = loadRuntime(document, crypto);
  assert.deepEqual(structuredClone(await api.verifySelectedIdentity({
    email: "selected@school.example"
  }, document)), { verified: true, mode: "authenticated" });
  const approved = await api.snapshotDocument(document);
  const scan = api.scanApplicationPage({
    answers: { "identity.email": "selected@school.example" }
  }, approved, document);
  await digestStarted;
  document.body.innerText = "Signed in as other@school.example";
  document.body.textContent = document.body.innerText;
  releaseDigest();

  await assert.rejects(scan, error => error?.code === "PAGE_BINDING_LOST");
  assert.equal(email.value, "");
  assert.deepEqual(email.events, []);
});

test("a scan rejects a conflicting guest email that appears while its fingerprint is hashing", async () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email" });
  const document = fixtureDocument({ controls: [email] });
  let digestCalls = 0;
  let markDigestStarted;
  let releaseDigest;
  const digestStarted = new Promise(resolve => { markDigestStarted = resolve; });
  const crypto = {
    randomUUID: () => globalThis.crypto.randomUUID(),
    subtle: {
      async digest(algorithm, bytes) {
        digestCalls += 1;
        if (digestCalls !== 2) return globalThis.crypto.subtle.digest(algorithm, bytes);
        markDigestStarted();
        await new Promise(resolve => { releaseDigest = resolve; });
        return globalThis.crypto.subtle.digest(algorithm, bytes);
      }
    }
  };
  const api = loadRuntime(document, crypto);
  const approved = await api.snapshotDocument(document);
  const scan = api.scanApplicationPage({
    answers: { "identity.email": "selected@school.example" }
  }, approved, document);
  await digestStarted;
  email.value = "other@school.example";
  releaseDigest();

  await assert.rejects(scan, error => error?.code === "PAGE_BINDING_LOST");
  assert.equal(email.value, "other@school.example");
  assert.deepEqual(email.events, []);
});

test("a scan stops before later fields when an earlier event introduces an identity conflict", async () => {
  const first = element({ tagName: "INPUT", type: "text", label: "Legal first name" });
  const email = element({ tagName: "INPUT", type: "email", label: "Email" });
  const last = element({ tagName: "INPUT", type: "text", label: "Legal last name" });
  first.dispatchEvent = event => {
    first.events.push(event.type);
    email.value = "other@school.example";
  };
  const document = fixtureDocument({ controls: [first, email, last] });
  const api = loadRuntime(document);
  const approved = await api.snapshotDocument(document);

  await assert.rejects(api.scanApplicationPage({
    answers: {
      identity: {
        track: "edu",
        firstName: "Selected",
        lastName: "Applicant",
        email: "selected@school.example"
      }
    }
  }, approved, document), error => error?.code === "PAGE_BINDING_LOST");
  assert.equal(first.value, "Selected");
  assert.equal(email.value, "other@school.example");
  assert.equal(last.value, "");
  assert.deepEqual(last.events, []);
});

test("attachment summary and parsed resume checks require exact visible evidence", async () => {
  const text = [
    "PM.pdf",
    "Example State University (ESU)",
    "Business Economics",
    "Globex",
    "Head of Commercialization & Strategy"
  ].join("\n");
  const summary = element({ text: "PM.pdf", dataAutomationId: "resumeAttachment-file" });
  const education = element({
    text: "Example State University (ESU)\nBusiness Economics",
    dataAutomationId: "education-row-1",
    children: [
      element({ text: "Example State University (ESU)" }),
      element({ text: "Business Economics" })
    ]
  });
  const experience = element({
    text: "Globex\nHead of Commercialization & Strategy",
    dataAutomationId: "workExperience-row-1",
    children: [
      element({ text: "Globex" }),
      element({ text: "Head of Commercialization & Strategy" })
    ]
  });
  const document = fixtureDocument({ text, evidence: [summary, education, experience] });
  const api = loadRuntime(document);
  assert.equal(api.verifyAttachmentSummary({ basename: "PM.pdf", kind: "resume" }, document).verified, true);
  const receipt = api.compareResumeProfile({
    residuals: [],
    education: [{ institution: "Example State University (ESU)", major: "Business Economics" }],
    experience: [{ organization: "Globex", title: "Head of Commercialization & Strategy" }]
  }, document);
  assert.deepEqual(structuredClone(receipt.diff), { missing: 0, conflicting: 0, extra: 0 });
  assert.equal(receipt.verified, true);

  const unrelated = fixtureDocument({ text });
  const unrelatedReceipt = api.compareResumeProfile({
    residuals: [],
    education: [{ institution: "Example State University (ESU)", major: "Business Economics" }],
    experience: [{ organization: "Globex", title: "Head of Commercialization & Strategy" }]
  }, unrelated);
  assert.equal(unrelatedReceipt.verified, false);
  assert.equal(api.verifyAttachmentSummary({ basename: "PM.pdf", kind: "resume" }, unrelated).verified, false);
});

test("parsed resume proof rejects employer and title substrings inside different fields", () => {
  const experience = element({
    text: "Example Holdings\nSenior Operations Intern",
    dataAutomationId: "workExperience-row-1",
    children: [
      element({ text: "Example Holdings" }),
      element({ text: "Senior Operations Intern" })
    ]
  });
  const document = fixtureDocument({ evidence: [experience] });
  const api = loadRuntime(document);
  const receipt = api.compareResumeProfile({
    residuals: [],
    education: [],
    experience: [{ organization: "Example", title: "Operations Intern" }]
  }, document);
  assert.equal(receipt.verified, false);
  assert.deepEqual(structuredClone(receipt.diff), { missing: 1, conflicting: 0, extra: 1 });
});

test("parsed resume proof ignores exact substrings introduced only by nested markup", () => {
  const employerMark = element({ tagName: "MARK", text: "Example" });
  const titleSpan = element({ tagName: "SPAN", text: "Operations Intern" });
  const experience = element({
    text: "Example Holdings\nSenior Operations Intern",
    dataAutomationId: "workExperience-row-1",
    children: [employerMark, titleSpan]
  });
  const document = fixtureDocument({ evidence: [experience] });
  const api = loadRuntime(document);
  const receipt = api.compareResumeProfile({
    residuals: [],
    education: [],
    experience: [{ organization: "Example", title: "Operations Intern" }]
  }, document);
  assert.equal(receipt.verified, false);
  assert.deepEqual(structuredClone(receipt.diff), { missing: 1, conflicting: 0, extra: 1 });
});

test("file readback verifies the bound FileList by name, size, and SHA-256", async () => {
  const bytes = Buffer.from("one immutable resume");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const upload = element({ tagName: "INPUT", type: "file", label: "Upload resume", required: true });
  const file = { name: "PM.pdf", size: bytes.length, async arrayBuffer() { return bytes; } };
  upload.files = [file];
  const document = fixtureDocument({ controls: [upload], text: "PM.pdf" });
  const api = loadRuntime(document);
  const binding = await api.snapshotDocument(document);
  const scan = await api.scanApplicationPage({
    answers: { resume: { available: true } },
    resume: { sha256, sizeBytes: bytes.length, pageCount: 1 }
  }, binding, document);
  const descriptor = scan.attachments[0];
  const receipt = await api.verifyFileControl(descriptor, {
    kind: "resume", basename: "PM.pdf", sha256, sizeBytes: bytes.length
  }, document);
  assert.equal(receipt.verified, true);
  upload.files = [{ ...file, name: "Wrong.pdf" }];
  assert.equal((await api.verifyFileControl(descriptor, {
    kind: "resume", basename: "PM.pdf", sha256, sizeBytes: bytes.length
  }, document)).verified, false);
});

test("verification codes are written once and only an exact verification action is activated", async () => {
  const code = element({ tagName: "INPUT", type: "text", label: "Verification code" });
  const verify = element({ tagName: "BUTTON", text: "Verify" });
  const document = fixtureDocument({ controls: [code], actions: [verify], text: "Check your email for a verification code" });
  const api = loadRuntime(document);
  const inventory = api.accountInventory(document);
  const result = await api.applyVerificationCode({ code: "123456", binding: inventory.binding }, document);
  assert.equal(result.activated, true);
  assert.equal(code.value, "123456");
  assert.equal(verify.clicks, 1);
});

test("submission confirmation requires a direct complete assertion and lets failure dominate", () => {
  const complete = fixtureDocument({ text: "Your application has been submitted." });
  const api = loadRuntime(complete);
  assert.equal(api.inspectSubmissionConfirmation(complete).confirmed, true);
  for (const text of [
    "Your application has not been submitted. Thank you for applying.",
    "Application received, but incomplete.",
    "Thank you for applying."
  ]) {
    const document = fixtureDocument({ text });
    assert.equal(api.inspectSubmissionConfirmation(document).confirmed, false, text);
  }
});

test("Workday's progress bar active step is read without its step counter", async () => {
  const active = element({
    tagName: "LI",
    text: "current step 1 of 7\nCreate Account/Sign In",
    dataAutomationId: "progressBarActiveStep"
  });
  const heading = element({ tagName: "H2", text: "Intern - Human Resources - Strategy & Operations" });
  const document = fixtureDocument({ headings: [heading], evidence: [active] });
  const api = loadRuntime(document);
  assert.equal((await api.snapshotDocument(document)).signals.activeStep, "Create Account/Sign In");
});

test("an unsolved visible CAPTCHA challenge is flagged; invisible badges and solved tokens are not", async () => {
  const frame = src => { const item = element({ tagName: "IFRAME" }); item.setAttribute("src", src); return item; };
  const checkbox = "https://www.google.com/recaptcha/api2/anchor?k=site&size=normal";
  const signals = async options => {
    const document = fixtureDocument(options);
    return (await loadRuntime(document).snapshotDocument(document)).signals;
  };
  assert.equal((await signals({ iframes: [frame(checkbox)] })).captcha, true);
  assert.equal((await signals({ iframes: [frame("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile")] })).captcha, true);
  assert.equal((await signals({ iframes: [frame("https://www.google.com/recaptcha/api2/anchor?k=site&size=invisible")] })).captcha, undefined);
  assert.equal((await signals({ iframes: [frame(checkbox)], tokens: [element({ tagName: "TEXTAREA", value: "solved-token" })] })).captcha, undefined);
  assert.equal((await signals({ iframes: [frame("https://www.youtube.com/embed/x")] })).captcha, undefined);
});

test("account creation picks Create Account over a Sign In button and ticks the consent box", async () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email Address" });
  const password = element({ tagName: "INPUT", type: "password", label: "Password" });
  const verify = element({ tagName: "INPUT", type: "password", label: "Verify New Password" });
  const consent = element({ tagName: "INPUT", type: "checkbox", label: "Yes, I have read and consent to the terms and conditions" });
  consent.checked = false;
  consent.click = function () { this.clicks += 1; this.checked = !this.checked; };
  const create = element({ tagName: "BUTTON", text: "Create Account" });
  const signIn = element({ tagName: "BUTTON", text: "Sign In" });
  const document = fixtureDocument({ controls: [email, password, verify, consent], actions: [signIn, create], text: "Create Account Password Requirements Already have an account? Sign In" });
  const api = loadRuntime(document);
  const inventory = api.accountInventory(document);
  assert.equal(inventory.mode, "create");
  assert.ok(inventory.binding.accountAction, "the Create Account button is the single account action");
  assert.equal(inventory.binding.consent.length, 1);
  const result = await api.prepareAccountStep({ email: "x@university.edu", password: "Str0ng!Pass", binding: inventory.binding }, document);
  assert.equal(result.activated, true);
  assert.equal(consent.checked, true);
  assert.equal(create.clicks, 1);
  assert.equal(signIn.clicks, 0);
});

test("password constraints are read from the page's written rules, not only input attributes", () => {
  const password = element({ tagName: "INPUT", type: "password", label: "Password" });
  const document = fixtureDocument({ controls: [password], text: "Create Account Password Requirements: A minimum of 8 characters A lowercase character A numeric character An uppercase character A special character" });
  const api = loadRuntime(document);
  const inventory = api.accountInventory(document);
  assert.equal(inventory.constraints.minLength, 8);
  assert.deepEqual([...inventory.constraints.requiredCharacterClasses].sort(), ["digit", "lowercase", "special", "uppercase"]);
});

test("account inventory keeps the form's Sign In over the header's and exposes the Create Account switch", () => {
  const email = element({ tagName: "INPUT", type: "email", label: "Email Address" });
  const password = element({ tagName: "INPUT", type: "password", label: "Password" });
  const form = element({ tagName: "FORM", children: [email, password] });
  const headerSignIn = element({ tagName: "BUTTON", text: "Sign In" });
  const formSignIn = element({ tagName: "BUTTON", text: "Sign In" });
  const createLink = element({ tagName: "BUTTON", text: "Create Account" });
  form.children.push(formSignIn, createLink);
  for (const node of [email, password, formSignIn, createLink]) node.closest = selector => selector.includes("form") ? form : null;
  const document = fixtureDocument({ controls: [email, password], actions: [headerSignIn, formSignIn, createLink], text: "Sign In Email Address Password Don't have an account yet? Create Account" });
  const api = loadRuntime(document);
  const inventory = api.accountInventory(document);
  assert.equal(inventory.mode, "login");
  assert.ok(inventory.binding.accountAction, "the form's Sign In is the single account action");
  assert.ok(inventory.binding.accountSwitch, "Create Account is offered as the switch");
});

test("a Workday apply-flow step page with no credential form proves the signed-in identity", async () => {
  const marker = element({ tagName: "DIV", dataAutomationId: "applyFlowAutoFillPage" });
  const document = fixtureDocument({ evidence: [marker], text: "Autofill with Resume Drop file here or Select file" });
  document.querySelector = selector => selector.includes("applyFlow") && !selector.includes("password") ? marker : null;
  const api = loadRuntime(document);
  const proof = await api.verifySelectedIdentity({ email: "x@university.edu" }, document);
  assert.equal(proof.verified, true);
  assert.equal(proof.mode, "authenticated");
});

test("the selected email in the Workday header with the sign-in form still showing is a sign-in in progress, not a guest", async () => {
  const header = element({ tagName: "BUTTON", text: "x@university.edu" });
  const password = element({ tagName: "INPUT", type: "password" });
  const document = fixtureDocument({ text: "Sign In Email Address Password Sign In" });
  document.querySelector = selector => selector.includes("utilityButtonAccountTasksMenu") ? header
    : selector.includes("password") ? password : null;
  const api = loadRuntime(document);
  const proof = await api.verifySelectedIdentity({ email: "x@university.edu" }, document);
  assert.equal(proof.verified, false);
  assert.equal(proof.mode, "signing_in");
});

test("an upload shown in nested Workday file containers still verifies as one attachment", () => {
  const inner = element({ text: "GTM.pdf", dataAutomationId: "file-upload-item" });
  const outer = element({ text: "GTM.pdf Successfully Uploaded", dataAutomationId: "file-upload-successful", children: [inner] });
  const document = fixtureDocument({ text: "GTM.pdf Successfully Uploaded", evidence: [outer] });
  const api = loadRuntime(document);
  assert.equal(api.verifyAttachmentSummary({ basename: "GTM.pdf", kind: "resume" }, document).verified, true);
  assert.equal(api.verifyAttachmentSummary({ basename: "PM.pdf", kind: "resume" }, document).verified, false);
});

test("a cookie-consent banner hiding the form is declined before the page is read", async () => {
  const heading = element({ tagName: "H1", text: "Autofill with Resume" });
  const decline = element({ tagName: "BUTTON", text: "Decline", dataAutomationId: "legalNoticeDeclineButton" });
  let banner = true;
  decline.click = function click() { this.clicks += 1; banner = false; };
  const document = fixtureDocument({ headings: [heading] });
  document.querySelector = selector => (banner && selector.includes("legalNoticeDeclineButton") ? decline : null);
  decline.ownerDocument = document;
  const contains = document.contains;
  document.contains = candidate => candidate === decline || contains(candidate);
  const api = loadRuntime(document);
  await api.snapshotDocument(document);
  assert.equal(decline.clicks, 1, "Decline was pressed (never Accept)");
  await api.snapshotDocument(document);
  assert.equal(decline.clicks, 1, "no banner, no click");
});
