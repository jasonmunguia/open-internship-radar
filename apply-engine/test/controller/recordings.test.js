import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { createDefaultService } from "../../src/controller/native-host.js";

async function root(t) {
  const directory = await mkdtemp(join(tmpdir(), "recordings-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const capture = { url: "https://tenant.wd5.myworkdayjobs.com/apply", fields: [{ label: "Email", value: "x@y.z" }] };

test("RECORD_PAGE writes one numbered capture per page without loading user policy", async t => {
  const recordingsRoot = await root(t);
  const service = createDefaultService({ recordingsRoot });
  const reply = await service.handle({ id: "1", type: "RECORD_PAGE", payload: { session: "2026-09-24T06-00-00Z", sequence: 3, capture } });
  assert.equal(reply.saved, true);
  const files = await readdir(join(recordingsRoot, "2026-09-24T06-00-00Z"));
  assert.deepEqual(files, ["003-tenant.wd5.myworkdayjobs.com.json"]);
  const saved = JSON.parse(await readFile(join(recordingsRoot, "2026-09-24T06-00-00Z", files[0]), "utf8"));
  assert.deepEqual(saved, capture);
});

test("RECORD_PAGE rejects path tricks, extra keys, and malformed captures", async t => {
  const service = createDefaultService({ recordingsRoot: await root(t) });
  for (const payload of [
    { session: "../escape", sequence: 1, capture },
    { session: "2026-09-24T06-00-00Z", sequence: 0, capture },
    { session: "2026-09-24T06-00-00Z", sequence: 1, capture: [] },
    { session: "2026-09-24T06-00-00Z", sequence: 1, capture: { url: "file:///etc/passwd" } },
    { session: "2026-09-24T06-00-00Z", sequence: 1, capture, extra: true }
  ]) await assert.rejects(service.handle({ id: "1", type: "RECORD_PAGE", payload }));
});

test("recorded account passwords go to the engine's Keychain slot, never the capture file", async t => {
  const recordingsRoot = await root(t);
  const writes = [];
  const service = createDefaultService({ recordingsRoot, writeCredential: async (host, track, value) => { writes.push([host, track, value]); } });
  const page = {
    url: "https://adobe.wd5.myworkdayjobs.com/en-US/external/login",
    fields: [{ label: "Email Address*", type: "text", value: "alex@alt.university.edu" }, { label: "Password*", type: "password", value: "[saved to Keychain]" }],
    credentials: [{ value: "Real-Pass-123!" }]
  };
  const reply = await service.handle({ id: "1", type: "RECORD_PAGE", payload: { session: "2026-09-27T01-00-00Z", sequence: 1, capture: page } });
  assert.deepEqual(writes, [["adobe.wd5.myworkdayjobs.com", "edu", "Real-Pass-123!"]]);
  assert.equal(reply.credentialSaved, true);
  const saved = await readFile(join(recordingsRoot, "2026-09-27T01-00-00Z", "001-adobe.wd5.myworkdayjobs.com.json"), "utf8");
  assert.equal(saved.includes("Real-Pass-123!"), false);
  assert.deepEqual(JSON.parse(saved).credentialSaved, { host: "adobe.wd5.myworkdayjobs.com", track: "edu" });

  const personal = { ...page, fields: [{ label: "Email", type: "email", value: "alex.applicant@example.com" }] };
  await service.handle({ id: "2", type: "RECORD_PAGE", payload: { session: "2026-09-27T01-00-00Z", sequence: 2, capture: personal } });
  assert.deepEqual(writes[1].slice(0, 2), ["adobe.wd5.myworkdayjobs.com", "personal"]);

  const noEmail = { ...page, fields: [] };
  const skipped = await service.handle({ id: "3", type: "RECORD_PAGE", payload: { session: "2026-09-27T01-00-00Z", sequence: 3, capture: noEmail } });
  assert.equal(skipped.credentialSaved, false);
  assert.equal(writes.length, 2);
});

test("RECORD_FAILURE saves a stopped run's page under failures/ with its stop code, and rejects bad input", async t => {
  const recordingsRoot = await root(t);
  const service = createDefaultService({ recordingsRoot });
  const page = { url: "https://rb.wd5.myworkdayjobs.com/en-US/FRS/job/X", buttons: [{ label: "Apply" }], fields: [], credentials: [{ value: "SECRET" }] };
  const reply = await service.handle({ id: "1", type: "RECORD_FAILURE", payload: { runId: "run-1", code: "APPLICATION_LAUNCH_UNRESOLVED", detail: "finalSubmit count 2", capture: page } });
  assert.equal(reply.saved, true);
  const files = await readdir(join(recordingsRoot, "failures"));
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z-rb\.wd5\.myworkdayjobs\.com-APPLICATION_LAUNCH_UNRESOLVED\.json$/);
  const saved = JSON.parse(await readFile(join(recordingsRoot, "failures", files[0]), "utf8"));
  assert.equal(saved.code, "APPLICATION_LAUNCH_UNRESOLVED");
  assert.equal(saved.detail, "finalSubmit count 2");
  assert.equal(JSON.stringify(saved).includes("SECRET"), false);
  for (const payload of [
    { runId: "r", code: "../../x", capture: page },
    { runId: "r", code: "OK_CODE", capture: { url: "file:///etc/passwd" } },
    { runId: "r", code: "OK_CODE", capture: page, extra: true }
  ]) await assert.rejects(service.handle({ id: "2", type: "RECORD_FAILURE", payload }));
});
