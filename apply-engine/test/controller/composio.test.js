import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { createComposioMailboxProvider, executeComposio, runComposioCommand } from "../../src/controller/composio.js";

test("executes Composio with stdin JSON, an explicit account, and no shell", async () => {
  const calls = [];
  const result = await executeComposio(
    "GMAIL_FETCH_EMAILS",
    "gmail-edu",
    { query: "after:2026/09/13", max_results: 25 },
    async call => {
      calls.push(call);
      return { code: 0, stdout: JSON.stringify({ data: { messages: [] } }), stderr: "" };
    },
    { environment: {}, homeDirectory: "/synthetic/home" }
  );

  assert.deepEqual(result, { data: { messages: [] } });
  assert.deepEqual(calls, [{
    executable: "/synthetic/home/.composio/composio",
    arguments: ["execute", "GMAIL_FETCH_EMAILS", "--account", "gmail-edu", "--data", "-"],
    input: JSON.stringify({ query: "after:2026/09/13", max_results: 25 }),
    timeoutMs: 30_000,
    maxOutputBytes: 2 * 1024 * 1024
  }]);
});

test("uses an absolute configured Composio executable under a minimal PATH", async () => {
  const calls = [];
  await executeComposio(
    "GMAIL_FETCH_EMAILS",
    "gmail-edu",
    {},
    async call => {
      calls.push(call);
      return { code: 0, stdout: "{}", stderr: "" };
    },
    {
      environment: {
        PATH: "/usr/bin:/bin",
        APPLICATION_COMPOSIO_EXECUTABLE: "/opt/application-tools/composio"
      },
      homeDirectory: "/synthetic/home"
    }
  );
  assert.equal(calls[0].executable, "/opt/application-tools/composio");

  let invalidCalls = 0;
  await assert.rejects(
    executeComposio(
      "GMAIL_FETCH_EMAILS",
      "gmail-edu",
      {},
      async () => { invalidCalls += 1; return { code: 0, stdout: "{}", stderr: "" }; },
      { environment: { APPLICATION_COMPOSIO_EXECUTABLE: "relative/composio" }, homeDirectory: "/synthetic/home" }
    ),
    error => error.message === "Composio command failed."
  );
  assert.equal(invalidCalls, 0);
});

async function waitForExit(pid) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try { process.kill(pid, 0); }
    catch (error) { if (error?.code === "ESRCH") return true; throw error; }
    await delay(25);
  }
  return false;
}

test("timeout settles promptly and terminates descendants holding output pipes", async () => {
  const script = [
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: ["ignore", "inherit", "inherit"] });',
    'process.stdout.write(`descendant:${child.pid}\\n`);',
    'setTimeout(() => {}, 3000);'
  ].join("\n");
  const started = Date.now();
  const result = await runComposioCommand({
    executable: process.execPath,
    arguments: ["-e", script],
    input: "",
    timeoutMs: 75,
    maxOutputBytes: 4096
  });
  const elapsed = Date.now() - started;
  const descendant = Number(result.stdout.match(/descendant:(\d+)/)?.[1]);
  try {
    assert.equal(result.timedOut, true);
    assert.equal(result.overflow, false);
    assert.ok(elapsed < 1000, `timeout took ${elapsed}ms`);
    assert.ok(Number.isSafeInteger(descendant) && descendant > 0);
    assert.equal(await waitForExit(descendant), true);
  } finally {
    if (Number.isSafeInteger(descendant) && descendant > 0) {
      try { process.kill(descendant, "SIGKILL"); } catch { /* Already terminated. */ }
    }
  }
});

test("overflow settles promptly instead of waiting for a process close event", async () => {
  const started = Date.now();
  const result = await runComposioCommand({
    executable: process.execPath,
    arguments: ["-e", 'process.stdout.write("x".repeat(8192)); setTimeout(() => {}, 3000);'],
    input: "",
    timeoutMs: 5000,
    maxOutputBytes: 64
  });
  assert.equal(result.overflow, true);
  assert.equal(result.timedOut, false);
  assert.ok(Date.now() - started < 1000);
});

test("redacts CLI output, malformed JSON, overflow, and runner failures", async () => {
  const secret = "synthetic-email-body-secret";
  for (const runner of [
    async () => ({ code: 1, stdout: secret, stderr: secret }),
    async () => ({ code: 0, stdout: `{${secret}`, stderr: "" }),
    async () => ({ code: 0, stdout: JSON.stringify([secret]), stderr: "" }),
    async () => ({ code: 0, stdout: "{}", stderr: "", overflow: true }),
    async () => ({ code: 0, stdout: "{}", stderr: "", timedOut: true }),
    async () => { throw new Error(secret); }
  ]) {
    await assert.rejects(
      executeComposio("GMAIL_FETCH_EMAILS", "gmail-edu", {}, runner),
      error => error.message === "Composio command failed." && !error.message.includes(secret)
    );
  }
});

test("rejects invalid tool, account, and input before invoking the runner", async () => {
  let calls = 0;
  const runner = async () => { calls += 1; return { code: 0, stdout: "{}" }; };
  await assert.rejects(executeComposio("gmail fetch", "gmail-edu", {}, runner), /tool/i);
  await assert.rejects(executeComposio("GMAIL_FETCH_EMAILS", "", {}, runner), /account/i);
  await assert.rejects(executeComposio("GMAIL_FETCH_EMAILS", "gmail-edu", [], runner), /data/i);
  assert.equal(calls, 0);
});

test("Composio mailbox provider unwraps list and hydration results", async () => {
  const calls = [];
  const provider = createComposioMailboxProvider(async (tool, account, data) => {
    calls.push({ tool, account, data });
    if (tool === "GMAIL_FETCH_EMAILS") return { data: { messages: [{ messageId: "m1" }], nextPageToken: "next" } };
    return { data: { messageId: data.message_id } };
  });

  assert.deepEqual(await provider.list("gmail-personal", { query: "subject:verify" }), {
    messages: [{ messageId: "m1" }], nextPageToken: "next"
  });
  assert.deepEqual(await provider.get("gmail-personal", "m1"), { messageId: "m1" });
  assert.deepEqual(calls.map(call => [call.tool, call.account]), [
    ["GMAIL_FETCH_EMAILS", "gmail-personal"],
    ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "gmail-personal"]
  ]);
});
