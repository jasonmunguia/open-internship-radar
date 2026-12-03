import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import {
  compileMailboxTarget,
  createMailbox,
  MailboxLookupError,
  selectReceipt,
  selectVerification
} from "../../src/controller/mailbox.js";

const RUN_START = Date.parse("2026-09-13T08:00:00.000Z");
const SUBMISSION_ATTEMPT = RUN_START + 30_000;
const AFTER_RUN = RUN_START + 60_000;
const EDU_ADDRESS = "applicant@school.example";
const PERSONAL_ADDRESS = "applicant@personal.example";
const REQUISITION = "REQ-123";
const WORKDAY_HOST = "tenant-a.wd5.myworkdayjobs.com";
const WORKDAY_TARGET = compileMailboxTarget({
  adapter: "workday",
  url: `https://${WORKDAY_HOST}/en-US/jobs/job/${REQUISITION}`,
  requisition: REQUISITION
});
const IDENTITIES = Object.freeze({
  edu: Object.freeze({ track: "edu", email: EDU_ADDRESS }),
  personal: Object.freeze({ track: "personal", email: PERSONAL_ADDRESS })
});

function encoded(value) {
  return Buffer.from(value).toString("base64url");
}

function hydrated({
  id,
  at = AFTER_RUN,
  from = `Jobs <noreply@${WORKDAY_HOST}>`,
  to = EDU_ADDRESS,
  subject = "Verify your account",
  body,
  requisition = REQUISITION
}) {
  const content = `${body}${requisition === null ? "" : `\nRequisition: ${requisition}`}`;
  return {
    messageId: id,
    internalDate: String(at),
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "From", value: from },
        { name: "To", value: to },
        { name: "Subject", value: subject }
      ],
      parts: [{ mimeType: "text/plain", body: { data: encoded(content), size: Buffer.byteLength(content) } }]
    }
  };
}

function createTestMailbox(provider, identityCalls = []) {
  return createMailbox({
    provider,
    accounts: { edu: "gmail-edu", personal: "gmail-personal" },
    identityForTrack(track) {
      identityCalls.push(track);
      return IDENTITIES[track];
    }
  });
}

const selectionContext = (recipient = EDU_ADDRESS) => ({
  after: RUN_START,
  submissionAttemptAt: SUBMISSION_ATTEMPT,
  target: WORKDAY_TARGET,
  recipient
});

test("compiles immutable host and path tenant targets from verified job facts", () => {
  assert.deepEqual(
    compileMailboxTarget({
      adapter: "workday",
      url: `https://${WORKDAY_HOST}/en-US/jobs/job/${REQUISITION}`,
      requisition: REQUISITION
    }),
    {
      adapter: "workday",
      pageHost: WORKDAY_HOST,
      requisition: REQUISITION,
      tenant: { kind: "host", key: "tenant-a", pathPrefix: null }
    }
  );
  assert.deepEqual(
    compileMailboxTarget({
      adapter: "greenhouse",
      url: "https://job-boards.greenhouse.io/acme/jobs/123456",
      requisition: "123456"
    }),
    {
      adapter: "greenhouse",
      pageHost: "job-boards.greenhouse.io",
      requisition: "123456",
      tenant: { kind: "path", key: "acme", pathPrefix: "/acme/" }
    }
  );
  assert.throws(
    () => compileMailboxTarget({ adapter: "greenhouse", url: "https://job-boards.greenhouse.io/jobs/123456", requisition: "123456" }),
    /mailbox target/i
  );
  assert.throws(
    () => compileMailboxTarget({
      adapter: "greenhouse",
      url: "https://job-boards.greenhouse.io/acme/jobs/123456",
      requisition: "654321"
    }),
    /mailbox target/i
  );

  for (const [adapter, url, tenant] of [
    ["greenhouse", "https://boards.greenhouse.io/acme/jobs/123456", "acme"],
    ["lever", "https://jobs.lever.co/acme/123456", "acme"],
    ["ashby", "https://jobs.ashbyhq.com/acme/123456", "acme"],
    ["smartrecruiters", "https://jobs.smartrecruiters.com/Acme/123456-role", "Acme"]
  ]) {
    const target = compileMailboxTarget({ adapter, url, requisition: "123456" });
    assert.deepEqual(target.tenant, { kind: "path", key: tenant, pathPrefix: `/${tenant}/` });
  }
});

function fakeProvider({ pages, messages }) {
  const calls = [];
  return {
    calls,
    async list(account, request) {
      calls.push({ operation: "list", account, request });
      const index = request.page_token ? Number(request.page_token) : 0;
      return pages[index] ?? { messages: [] };
    },
    async get(account, messageId) {
      calls.push({ operation: "get", account, messageId });
      return messages[messageId];
    }
  };
}

const listMessage = (id, subject = "Verify your account", at = AFTER_RUN) => ({
  messageId: id,
  subject,
  sender: `noreply@${WORKDAY_HOST}`,
  internalDate: String(at)
});

test("selectVerification rejects mail older than the run", () => {
  const message = hydrated({ id: "old", at: RUN_START - 1, body: "Verification code: 123456" });
  assert.equal(selectVerification([message], selectionContext()), null);
});

test("findVerification searches and hydrates only the selected Gmail account", async () => {
  const provider = fakeProvider({
    pages: [{ messages: [listMessage("m1")] }],
    messages: { m1: hydrated({ id: "m1", body: "Your verification code is 482913." }) }
  });
  const identityCalls = [];
  const mailbox = createTestMailbox(provider, identityCalls);

  const result = await mailbox.findVerification({ track: "edu", target: WORKDAY_TARGET, after: RUN_START });
  assert.deepEqual(result, { type: "code", code: "482913", messageId: "m1", receivedAt: AFTER_RUN });
  assert.deepEqual(provider.calls.map(call => call.account), ["gmail-edu", "gmail-edu"]);
  assert.deepEqual(identityCalls, ["edu"]);
  const search = provider.calls.find(call => call.operation === "list").request.query;
  assert.match(search, /after:1789286400\b/);
  assert.match(search, /to:applicant@school\.example\b/);
  assert.match(search, /tenant-a\.wd5\.myworkdayjobs\.com/);
  assert.doesNotMatch(search, /after:2026\/09\/13/);
  assert.equal(JSON.stringify(result).includes("verification code is"), false);
});

test("uses the PERSONAL account without touching EDU", async () => {
  const provider = fakeProvider({
    pages: [{ messages: [listMessage("m1")] }],
    messages: { m1: hydrated({ id: "m1", to: PERSONAL_ADDRESS, body: "Security code: 735194" }) }
  });
  const mailbox = createTestMailbox(provider);
  await mailbox.findVerification({ track: "personal", target: WORKDAY_TARGET, after: RUN_START });
  assert.deepEqual([...new Set(provider.calls.map(call => call.account))], ["gmail-personal"]);
  assert.match(provider.calls[0].request.query, /to:applicant@personal\.example\b/);
  assert.doesNotMatch(provider.calls[0].request.query, /school\.example/);
});

test("filters by timestamp and intent before hydrating candidates", async () => {
  const provider = fakeProvider({
    pages: [{ messages: [
      listMessage("old", "Verify", RUN_START - 1),
      listMessage("irrelevant", "Weekly newsletter"),
      listMessage("valid", "Confirm your application account")
    ] }],
    messages: { valid: hydrated({ id: "valid", body: "Confirmation code: 983201" }) }
  });
  const mailbox = createTestMailbox(provider);
  const result = await mailbox.findVerification({ track: "edu", target: WORKDAY_TARGET, after: RUN_START });
  assert.equal(result.messageId, "valid");
  assert.deepEqual(provider.calls.filter(call => call.operation === "get").map(call => call.messageId), ["valid"]);
});

test("accepts exactly one related HTTPS verification link and rejects HTTP", () => {
  const message = hydrated({
    id: "link",
    body: `Activate: http://${WORKDAY_HOST}/insecure Verify: https://${WORKDAY_HOST}/account/verify?token=fixture`
  });
  assert.deepEqual(selectVerification([message], selectionContext()), {
    type: "link",
    link: `https://${WORKDAY_HOST}/account/verify?token=fixture`,
    messageId: "link",
    receivedAt: AFTER_RUN
  });
});

test("rejects code-only messages without matching sender or employer-host evidence", () => {
  const message = hydrated({
    id: "wrong-sender",
    from: "Unrelated <noreply@unrelated.example>",
    body: "Verification code: 123456"
  });
  assert.equal(selectVerification([message], selectionContext()), null);
});

test("uses only the actual From mailbox and rejects malformed or multiple From values", () => {
  const misleadingDisplay = hydrated({
    id: "display",
    from: `"noreply@${WORKDAY_HOST}" <noreply@unrelated.example>`,
    body: "Verification code: 123456"
  });
  assert.equal(selectVerification([misleadingDisplay], selectionContext()), null);

  const actualMailbox = hydrated({
    id: "actual",
    from: `"noreply@unrelated.example" <noreply@${WORKDAY_HOST}>`,
    body: "Verification code: 654321"
  });
  assert.equal(selectVerification([actualMailbox], selectionContext()).code, "654321");

  for (const from of [
    `Jobs <one@${WORKDAY_HOST}>, Support <two@${WORKDAY_HOST}>`,
    `one@${WORKDAY_HOST}, two@${WORKDAY_HOST}`,
    `Jobs <noreply@${WORKDAY_HOST}`,
    `"Jobs <noreply@${WORKDAY_HOST}>"`,
    `Jobs <noreply@${WORKDAY_HOST}> extra@unrelated.example`
  ]) {
    assert.equal(selectVerification([
      hydrated({ id: "bad-from", from, body: "Verification code: 456789" })
    ], selectionContext()), null);
  }
});

test("requires exact selected-identity recipient evidence", () => {
  const displayOnly = hydrated({
    id: "display-recipient",
    to: '"applicant@school.example" <different@school.example>',
    body: "Verification code: 123456"
  });
  assert.equal(selectVerification([displayOnly], selectionContext()), null);

  const wrongTrack = hydrated({
    id: "wrong-track",
    to: PERSONAL_ADDRESS,
    body: "Verification code: 654321"
  });
  assert.equal(selectVerification([wrongTrack], selectionContext()), null);
  assert.equal(selectVerification([wrongTrack], selectionContext(PERSONAL_ADDRESS)).code, "654321");

  const conflictingEnvelope = hydrated({
    id: "wrong-envelope",
    body: "Verification code: 741852"
  });
  conflictingEnvelope.payload.headers.push({ name: "Delivered-To", value: PERSONAL_ADDRESS });
  assert.equal(selectVerification([conflictingEnvelope], selectionContext()), null);
});

test("returns typed ambiguity for multiple artifacts or multiple matching messages", () => {
  const codeAndLink = hydrated({
    id: "mixed",
    body: `Verification code: 123456 https://${WORKDAY_HOST}/verify?token=fixture`
  });
  assert.throws(
    () => selectVerification([codeAndLink], selectionContext()),
    error => error instanceof MailboxLookupError && error.code === "email_verification_ambiguous"
  );

  const messages = [
    hydrated({ id: "one", body: "Verification code: 123456" }),
    hydrated({ id: "two", body: "Verification code: 654321" })
  ];
  assert.throws(
    () => selectVerification(messages, selectionContext()),
    error => error instanceof MailboxLookupError && error.code === "email_verification_ambiguous"
  );
});

test("findVerification returns a typed not-found result without message content", async () => {
  const provider = fakeProvider({ pages: [{ messages: [] }], messages: {} });
  const mailbox = createTestMailbox(provider);
  await assert.rejects(
    mailbox.findVerification({ track: "edu", target: WORKDAY_TARGET, after: RUN_START }),
    error => error instanceof MailboxLookupError && error.code === "email_verification_not_found" && !error.message.includes(WORKDAY_HOST)
  );
});

test("findReceipt returns only bounded receipt evidence and never the body", async () => {
  const body = `Thank you for applying. We received your application. https://${WORKDAY_HOST}/application/status`;
  const message = hydrated({ id: "receipt", subject: "Application received", body });
  const provider = fakeProvider({
    pages: [{ messages: [listMessage("receipt", "Application received")] }],
    messages: { receipt: message }
  });
  const mailbox = createTestMailbox(provider);
  const result = await mailbox.findReceipt({
    track: "edu",
    target: WORKDAY_TARGET,
    after: RUN_START,
    submissionAttemptAt: SUBMISSION_ATTEMPT
  });
  assert.deepEqual(result, { type: "receipt", messageId: "receipt", receivedAt: AFTER_RUN });
  assert.equal(JSON.stringify(result).includes(body), false);
  assert.deepEqual(selectReceipt([message], selectionContext()), result);
});

test("receipt selection requires affirmative success and rejects pending or conflicting text", () => {
  const fixtures = [
    hydrated({ id: "pending", subject: "Application received", body: "Your application is still pending." }),
    hydrated({ id: "failed", subject: "Application confirmation", body: "We could not submit your application." }),
    hydrated({ id: "conflict", subject: "Application submitted", body: "Thank you for applying. Your application was not received." }),
    hydrated({ id: "could-not", subject: "Application confirmation", body: "Thank you for applying, but your application could not be submitted." }),
    hydrated({ id: "contraction", subject: "Application confirmation", body: "Thank you for applying. We haven't received your application." }),
    hydrated({ id: "unconfirmed", subject: "Application confirmation", body: "Thank you for applying. We are unable to confirm receipt of your application." })
  ];
  for (const message of fixtures) assert.equal(selectReceipt([message], selectionContext()), null);

  const confirmed = hydrated({
    id: "confirmed",
    subject: "Application confirmation",
    body: "Your application was successfully submitted."
  });
  assert.equal(selectReceipt([confirmed], selectionContext()).messageId, "confirmed");

  const commonConfirmation = hydrated({
    id: "common-confirmation",
    subject: "Application confirmation",
    body: "We have successfully received your application."
  });
  assert.equal(selectReceipt([commonConfirmation], selectionContext()).messageId, "common-confirmation");
});

test("truncated bodies return typed incomplete results instead of unique artifacts", () => {
  const oversizedCode = hydrated({
    id: "oversized-code",
    body: `Verification code: 123456\n${"x".repeat(512 * 1024)}\nVerification code: 654321`
  });
  assert.throws(
    () => selectVerification([oversizedCode], selectionContext()),
    error => error instanceof MailboxLookupError && error.code === "email_verification_incomplete"
  );

  const oversizedReceipt = hydrated({
    id: "oversized-receipt",
    subject: "Application submitted",
    body: `Your application was successfully submitted.\n${"x".repeat(512 * 1024)}\nSubmission status: pending.`
  });
  assert.throws(
    () => selectReceipt([oversizedReceipt], selectionContext()),
    error => error instanceof MailboxLookupError && error.code === "email_receipt_incomplete"
  );

  const snippetOnly = hydrated({ id: "snippet", body: "", requisition: null });
  snippetOnly.snippet = "Verification code: 951753";
  assert.throws(
    () => selectVerification([snippetOnly], selectionContext()),
    error => error instanceof MailboxLookupError && error.code === "email_verification_incomplete"
  );
});

test("paginates with the opaque token while preserving one selected account", async () => {
  const provider = fakeProvider({
    pages: [
      { messages: [], nextPageToken: "1" },
      { messages: [listMessage("m2")], nextPageToken: "" }
    ],
    messages: { m2: hydrated({ id: "m2", body: "One-time code: 246810" }) }
  });
  const mailbox = createTestMailbox(provider);
  assert.equal((await mailbox.findVerification({ track: "edu", target: WORKDAY_TARGET, after: RUN_START })).code, "246810");
  assert.deepEqual(provider.calls.filter(call => call.operation === "list").map(call => call.request.page_token ?? null), [null, "1"]);
  assert.deepEqual([...new Set(provider.calls.map(call => call.account))], ["gmail-edu"]);
});

test("polite acknowledgements and conditional instructions are not completed receipts", () => {
  const bodies = [
    "Thank you for applying.",
    "Thank you for applying. We are unable to submit your application.",
    "Thank you for applying. Please finish submitting your application.",
    "Thank you for applying. Your application has not been successfully submitted.",
    "Once your application has been submitted, we will send confirmation.",
    "Your application was submitted if you completed the final step.",
    "Your application was submitted? Please check your status.",
    "We received your application. We are unable to submit your application.",
    "Your application was successfully submitted. Please finish submitting your application.",
    "We received your application. Your submission is still pending.",
    "Your application has been successfully submitted. Your application hasn’t been received."
  ];
  for (const body of bodies) {
    assert.equal(selectReceipt([hydrated({ id: "not-completed", subject: "Application confirmation", body })], selectionContext()), null, body);
  }
  for (const body of [
    "Thank you for applying. We have received your application for the internship.",
    "Your application has been successfully submitted. We will review it shortly."
  ]) {
    assert.equal(selectReceipt([hydrated({ id: "completed", subject: "Application confirmation", body })], selectionContext()).type, "receipt");
  }
});

test("delivery to EDU cannot override a conflicting addressed or original recipient", () => {
  for (const recipientHeader of ["To", "X-Original-To"]) {
    const message = hydrated({ id: "forwarded", to: recipientHeader === "To" ? PERSONAL_ADDRESS : EDU_ADDRESS, body: "Verification code: 123456" });
    message.payload.headers.push({ name: "Delivered-To", value: EDU_ADDRESS });
    if (recipientHeader !== "To") message.payload.headers.push({ name: recipientHeader, value: PERSONAL_ADDRESS });
    assert.equal(selectVerification([message], selectionContext()), null);
    message.subject = "Application confirmation";
    message.messageText = "We received your application.";
    assert.equal(selectReceipt([message], selectionContext()), null);
  }
  const consistent = hydrated({ id: "consistent", body: "Verification code: 654321" });
  consistent.payload.headers.push({ name: "Delivered-To", value: EDU_ADDRESS }, { name: "X-Original-To", value: EDU_ADDRESS });
  assert.equal(selectVerification([consistent], selectionContext()).code, "654321");
});

test("external or partial eligible MIME text never yields a unique artifact", () => {
  for (const mimeType of ["text/plain", "text/html"]) {
    for (const body of [{ attachmentId: "external-text", size: 300 }, { size: 300 }, { size: 300, data: encoded("partial") }]) {
      const verification = hydrated({ id: "external", body: "Verification code: 123456" });
      verification.payload.parts.push({ mimeType, body });
      assert.throws(() => selectVerification([verification], selectionContext()), { code: "email_verification_incomplete" });
      const receipt = hydrated({ id: "external-receipt", subject: "Application confirmation", body: "We received your application." });
      receipt.payload.parts.push({ mimeType, body });
      assert.throws(() => selectReceipt([receipt], selectionContext()), { code: "email_receipt_incomplete" });
    }
  }
  const withImage = hydrated({ id: "image", body: "Verification code: 123456" });
  withImage.payload.parts.push({ mimeType: "image/png", body: { attachmentId: "logo", size: 300 } });
  assert.equal(selectVerification([withImage], selectionContext()).code, "123456");
});

test("discovery and selection stay inside the compiled Workday tenant host", async () => {
  for (const sender of [
    "noreply@wd5.myworkdayjobs.com",
    `noreply@mail.${WORKDAY_HOST}`,
    "noreply@tenant-b.wd5.myworkdayjobs.com"
  ]) {
    const message = hydrated({ id: "related-sender", from: sender, body: "Verification code: 123456" });
    const provider = {
      async list(account, request) {
        assert.equal(account, "gmail-edu");
        const included = request.query.includes(WORKDAY_HOST);
        return { messages: included ? [listMessage(message.messageId)] : [] };
      },
      async get(account, id) { assert.equal(account, "gmail-edu"); assert.equal(id, message.messageId); return message; }
    };
    const lookup = createTestMailbox(provider).findVerification({ track: "edu", target: WORKDAY_TARGET, after: RUN_START });
    if (sender === `noreply@mail.${WORKDAY_HOST}`) assert.equal((await lookup).code, "123456");
    else await assert.rejects(lookup, { code: "email_verification_not_found" });
  }
});

test("compiled targets reject shared roots and bind path-tenanted ATS evidence", () => {
  for (const input of [
    { adapter: "workday", url: "https://myworkdayjobs.com/job/REQ-123", requisition: REQUISITION },
    { adapter: "workday", url: "https://wd5.myworkdayjobs.com/job/REQ-123", requisition: REQUISITION },
    { adapter: "greenhouse", url: "https://job-boards.greenhouse.io/jobs/123456", requisition: "123456" },
    { adapter: "lever", url: "https://jobs.lever.co/jobs/123456", requisition: "123456" },
    { adapter: "generic", url: "https://jobs.example.com/jobs/123456", requisition: "123456" }
  ]) assert.throws(() => compileMailboxTarget(input), /Mailbox target is invalid/);

  const target = compileMailboxTarget({
    adapter: "greenhouse",
    url: "https://job-boards.greenhouse.io/acme/jobs/123456",
    requisition: "123456"
  });
  const context = { ...selectionContext(), target };
  const tenantLink = hydrated({
    id: "tenant-link",
    from: "noreply@job-boards.greenhouse.io",
    body: "Verify Acme: https://job-boards.greenhouse.io/acme/verify?token=fixture",
    requisition: "123456"
  });
  assert.equal(selectVerification([tenantLink], context).messageId, "tenant-link");
  const siblingLink = hydrated({
    id: "sibling-link",
    from: "noreply@job-boards.greenhouse.io",
    body: "Verify Other: https://job-boards.greenhouse.io/other/verify?token=fixture",
    requisition: "123456"
  });
  assert.equal(selectVerification([siblingLink], context), null);

  const tenantCode = hydrated({
    id: "tenant-code",
    from: "noreply@job-boards.greenhouse.io",
    body: "Acme security code: 123456",
    requisition: "123456"
  });
  assert.equal(selectVerification([tenantCode], context).code, "123456");
  const unboundCode = hydrated({
    id: "unbound-code",
    from: "noreply@job-boards.greenhouse.io",
    body: "Security code: 654321",
    requisition: "123456"
  });
  assert.equal(selectVerification([unboundCode], context), null);

  const tenantReceipt = hydrated({
    id: "tenant-receipt",
    from: "noreply@job-boards.greenhouse.io",
    subject: "Application confirmation",
    body: "We received your application for Acme.\nRequisition: 123456",
    requisition: null
  });
  assert.equal(selectReceipt([tenantReceipt], context).messageId, "tenant-receipt");
  const siblingReceipt = hydrated({
    id: "sibling-receipt",
    from: "noreply@job-boards.greenhouse.io",
    subject: "Application confirmation",
    body: "We received your application for Other.\nRequisition: 123456",
    requisition: null
  });
  assert.equal(selectReceipt([siblingReceipt], context), null);
});

test("receipt completion requires the job application itself and lets failure dominate", () => {
  for (const body of [
    "We received your application fee.",
    "We received your application request, but no application is on file.",
    "We received your application. No application is on file."
  ]) {
    assert.equal(
      selectReceipt([hydrated({ id: "false-receipt", subject: "Application confirmation", body })], selectionContext()),
      null,
      body
    );
  }

  const completed = hydrated({
    id: "job-application",
    subject: "Application confirmation",
    body: "We received your application for the Product Operations Internship."
  });
  assert.equal(selectReceipt([completed], selectionContext()).messageId, "job-application");
});

test("a selected delivery mailbox cannot override another account in To", () => {
  const verification = hydrated({
    id: "two-account-to",
    to: `${EDU_ADDRESS}, ${PERSONAL_ADDRESS}`,
    body: "Verification code: 123456"
  });
  verification.payload.headers.push({ name: "Delivered-To", value: EDU_ADDRESS });
  assert.equal(selectVerification([verification], selectionContext()), null);

  const receipt = hydrated({
    id: "two-account-receipt",
    to: `${EDU_ADDRESS}, ${PERSONAL_ADDRESS}`,
    subject: "Application confirmation",
    body: "We received your application for the internship."
  });
  receipt.payload.headers.push({ name: "Delivered-To", value: EDU_ADDRESS });
  assert.equal(selectReceipt([receipt], selectionContext()), null);

  const selectedOnly = hydrated({ id: "selected-only", body: "Verification code: 654321" });
  selectedOnly.payload.headers.push({ name: "Delivered-To", value: EDU_ADDRESS });
  assert.equal(selectVerification([selectedOnly], selectionContext()).code, "654321");

  const conflictingProviderField = hydrated({ id: "provider-conflict", body: "Verification code: 741852" });
  conflictingProviderField.to = PERSONAL_ADDRESS;
  conflictingProviderField.payload.headers.push({ name: "Delivered-To", value: EDU_ADDRESS });
  assert.equal(selectVerification([conflictingProviderField], selectionContext()), null);
});

test("the runtime contains no copied Public Suffix List asset", () => {
  assert.equal(existsSync(new URL("../../src/controller/data/public_suffix_list.dat", import.meta.url)), false);
  assert.equal(existsSync(new URL("../../src/controller/public-suffix.js", import.meta.url)), false);
});

test("remaining submission work and unresolved status dominate affirmative receipt sentences", () => {
  const unresolved = [
    "Your application still needs to be submitted.", "Your application requires submission.",
    "Your application awaits submission.", "It is still pending.", "It is not yet complete.",
    "Your application is unsubmitted.", "You have yet to submit it.", "Submission is required.",
    "It still needs submitting.", "Your application requires additional information before submission.",
    "Your application needs your attention before it can be submitted.", "Submission must be completed.",
    "It is in progress.", "Your application has been saved as a draft.", "It is still processing.",
    "There is no record of it in our system.", "This confirmation was sent in error."
  ];
  for (const status of unresolved) {
    for (const body of [`We received your application. ${status}`, `${status}\nWe received your application.`]) {
      assert.equal(selectReceipt([hydrated({ id: "unfinished", subject: "Application confirmation", body })], selectionContext()), null, body);
    }
  }
  const sample = hydrated({ id: "sample", subject: "Application confirmation", body: "This is a sample confirmation:\nWe received your application." });
  assert.equal(selectReceipt([sample], selectionContext()), null);
  const completed = hydrated({ id: "completed", subject: "Application confirmation", body: "We received your application for the internship. No further action is required." });
  assert.equal(selectReceipt([completed], selectionContext()).messageId, "completed");
});

test("requires canonical complete MIME before using any artifact", () => {
  const missingSize = hydrated({ id: "missing-size", body: "Verification code: 123456" });
  delete missingSize.payload.parts[0].body.size;
  assert.throws(() => selectVerification([missingSize], selectionContext()), { code: "email_verification_incomplete" });

  const mismatchedSize = hydrated({ id: "mismatched-size", body: "Verification code: 123456" });
  mismatchedSize.payload.parts[0].body.size = 0;
  assert.throws(() => selectVerification([mismatchedSize], selectionContext()), { code: "email_verification_incomplete" });

  const invalidUtf8 = hydrated({ id: "invalid-utf8", body: "Verification code: 123456" });
  const bytes = Buffer.concat([Buffer.from(`Verification code: 123456\nRequisition: ${REQUISITION}`), Buffer.from([0xff])]);
  invalidUtf8.payload.parts[0].body = { data: bytes.toString("base64url"), size: bytes.length };
  assert.throws(() => selectVerification([invalidUtf8], selectionContext()), { code: "email_verification_incomplete" });

  const flattenedOnly = hydrated({ id: "flattened", body: "" , requisition: null });
  flattenedOnly.messageText = "Verification code: 123456";
  flattenedOnly.payload.parts = [];
  assert.throws(() => selectVerification([flattenedOnly], selectionContext()), { code: "email_verification_incomplete" });

  const subjectOnly = hydrated({ id: "subject-only", subject: "Verification code: 123456", body: "", requisition: null });
  assert.equal(selectVerification([subjectOnly], selectionContext()), null);

  const missingMimeType = hydrated({ id: "missing-mime", body: "Verification code: 123456" });
  delete missingMimeType.payload.parts[0].mimeType;
  assert.throws(() => selectVerification([missingMimeType], selectionContext()), { code: "email_verification_incomplete" });
});

test("never treats an attached RFC822 message as current receipt evidence", () => {
  const message = hydrated({ id: "attached-old", subject: "Application confirmation", body: "", requisition: null });
  const attached = `We received your application for another role.\nRequisition: ${REQUISITION}`;
  message.payload.parts.push({
    mimeType: "message/rfc822",
    parts: [{ mimeType: "text/plain", body: { data: encoded(attached), size: Buffer.byteLength(attached) } }]
  });
  assert.equal(selectReceipt([message], selectionContext()), null);
});

test("receipt evidence must name this exact requisition", () => {
  const other = hydrated({
    id: "other-role",
    subject: "Application confirmation",
    body: "We received your application for the Finance Internship.",
    requisition: "REQ-999"
  });
  assert.equal(selectReceipt([other], selectionContext()), null);

  const exact = hydrated({
    id: "this-role",
    subject: "Application confirmation",
    body: "We received your application for the Product Internship."
  });
  assert.equal(selectReceipt([exact], selectionContext()).messageId, "this-role");

  const unrelatedMention = hydrated({
    id: "unrelated-mention",
    subject: "Application confirmation",
    body: `We received your application for the Finance Internship.\nRequisition: REQ-999\nOther openings: ${REQUISITION}`,
    requisition: null
  });
  assert.equal(selectReceipt([unrelatedMention], selectionContext()), null);

  const conflictingIdentifiers = hydrated({
    id: "conflicting-identifiers",
    subject: `Application confirmation ${REQUISITION}`,
    body: "We received your application.\nRequisition: REQ-999",
    requisition: null
  });
  assert.equal(selectReceipt([conflictingIdentifiers], selectionContext()), null);
});

test("every recipient-bearing header and provider field must select one account", () => {
  for (const name of [
    "Cc", "Bcc", "Envelope-To", "X-Envelope-To", "X-Delivered-To", "X-Rcpt-To",
    "Original-Recipient", "Final-Recipient",
    "Apparently-To", "Resent-To", "Resent-Cc", "Resent-Bcc", "X-Forwarded-To"
  ]) {
    const message = hydrated({ id: `header-${name}`, body: "Verification code: 123456" });
    message.payload.headers.push({ name, value: PERSONAL_ADDRESS });
    assert.equal(selectVerification([message], selectionContext()), null, name);
  }
  for (const property of [
    "cc", "bcc", "envelopeTo", "xEnvelopeTo", "xDeliveredTo", "xRcptTo",
    "originalRecipient", "finalRecipient",
    "apparentlyTo", "resentTo", "resentCc", "resentBcc", "forwardedTo"
  ]) {
    const message = hydrated({ id: `field-${property}`, body: "Verification code: 123456" });
    message[property] = PERSONAL_ADDRESS;
    assert.equal(selectVerification([message], selectionContext()), null, property);
  }
});

test("mailbox account selectors must be distinct before any provider call", () => {
  let calls = 0;
  const provider = {
    async list() { calls += 1; return { messages: [] }; },
    async get() { calls += 1; return null; }
  };
  assert.throws(
    () => createMailbox({
      provider,
      accounts: { edu: "same-account", personal: "same-account" },
      identityForTrack: track => IDENTITIES[track]
    }),
    /distinct/i
  );
  assert.equal(calls, 0);

  assert.throws(
    () => createMailbox({
      provider,
      accounts: { edu: "Same-Account", personal: "same-account" },
      identityForTrack: track => IDENTITIES[track]
    }),
    /distinct/i
  );
  assert.equal(calls, 0);
});

test("hydration must return the exact shortlisted message", async () => {
  const provider = {
    async list() { return { messages: [listMessage("listed")] }; },
    async get() { return hydrated({ id: "different", body: "Verification code: 123456" }); }
  };
  await assert.rejects(
    createTestMailbox(provider).findVerification({ track: "edu", target: WORKDAY_TARGET, after: RUN_START }),
    error => error instanceof MailboxLookupError && error.code === "email_verification_incomplete"
  );

  const conflictingProvider = {
    async list() { return { messages: [listMessage("listed")] }; },
    async get() {
      const message = hydrated({ id: "listed", body: "Verification code: 123456" });
      message.id = "different";
      return message;
    }
  };
  await assert.rejects(
    createTestMailbox(conflictingProvider).findVerification({ track: "edu", target: WORKDAY_TARGET, after: RUN_START }),
    error => error instanceof MailboxLookupError && error.code === "email_verification_incomplete"
  );
});

test("explicit pronoun-only failure dominates receipt success", () => {
  for (const failure of ["It didn't go through.", "It did not go through.", "It wasn't sent.", "It failed."]) {
    const message = hydrated({
      id: "failed-after-success",
      subject: "Application confirmation",
      body: `We received your application. ${failure}`
    });
    assert.equal(selectReceipt([message], selectionContext()), null, failure);
  }
});

test("requires positive persisted run and submission-attempt timestamps", () => {
  assert.throws(
    () => selectVerification([hydrated({ id: "zero", body: "Verification code: 123456" })], { ...selectionContext(), after: 0 }),
    /timestamp/i
  );
  assert.throws(
    () => selectReceipt([], { ...selectionContext(), submissionAttemptAt: undefined }),
    /submission attempt/i
  );
  assert.throws(
    () => selectReceipt([], { ...selectionContext(), submissionAttemptAt: RUN_START - 1 }),
    /submission attempt/i
  );
});

test("receipt discovery searches from the durable submission attempt", async () => {
  const queries = [];
  const provider = {
    async list(account, request) { queries.push(request.query); return { messages: [] }; },
    async get() { throw new Error("must not hydrate"); }
  };
  await assert.rejects(
    createTestMailbox(provider).findReceipt({
      track: "edu",
      target: WORKDAY_TARGET,
      after: RUN_START,
      submissionAttemptAt: SUBMISSION_ATTEMPT
    }),
    { code: "email_receipt_not_found" }
  );
  assert.match(queries[0], new RegExp(`after:${Math.floor(SUBMISSION_ATTEMPT / 1000)}\\b`));
  assert.doesNotMatch(queries[0], new RegExp(`after:${Math.floor(RUN_START / 1000)}\\b`));
});

test("serialized or caller-forged mailbox targets are refused", () => {
  assert.throws(
    () => selectVerification([], { ...selectionContext(), target: structuredClone(WORKDAY_TARGET) }),
    /Mailbox target is invalid/
  );
});
