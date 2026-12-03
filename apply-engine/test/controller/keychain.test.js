import test from "node:test";
import assert from "node:assert/strict";

import { credentialAccount, readSecret, writeSecret } from "../../src/controller/keychain.js";

test("creates a stable account scoped to normalized employer host and selected track", () => {
  assert.equal(
    credentialAccount("CAREERS.Example.TEST:443", "edu"),
    "workday-autofill:edu:careers.example.test"
  );
  assert.notEqual(
    credentialAccount("careers.example.test", "edu"),
    credentialAccount("careers.example.test", "personal")
  );
});

test("reads a secret through an injected security runner", async () => {
  const calls = [];
  const value = await readSecret("workday-autofill", "workday-autofill:edu:careers.example.test", async call => {
    calls.push(call);
    return { stdout: "synthetic-value\n", stderr: "", code: 0 };
  });

  assert.equal(value, "synthetic-value");
  assert.deepEqual(calls, [{
    executable: "/usr/bin/security",
    arguments: [
      "find-generic-password",
      "-s", "workday-autofill",
      "-a", "workday-autofill:edu:careers.example.test",
      "-w"
    ]
  }]);
});

test("preserves a terminal carriage return while removing the command output LF", async () => {
  const value = await readSecret(
    "workday-autofill",
    "workday-autofill:edu:careers.example.test",
    async () => ({ stdout: "synthetic-value\r\n", stderr: "", code: 0 })
  );

  assert.equal(value, "synthetic-value\r");
});

test("writes a secret without logging its value", async () => {
  const logs = [];
  const syntheticSecret = "synthetic-secret-only";
  await writeSecret("workday-autofill", "workday-autofill:personal:jobs.example.test", syntheticSecret, async call => {
    logs.push(JSON.stringify({ executable: call.executable, arguments: call.arguments }));
    assert.equal(call.input, syntheticSecret);
    return { stdout: "", stderr: "", code: 0 };
  });

  assert.equal(logs.join("\\n").includes(syntheticSecret), false);
});

test("redacts command output when a security operation fails", async () => {
  await assert.rejects(
    writeSecret("workday-autofill", "workday-autofill:edu:jobs.example.test", "synthetic-secret-only", async () => ({
      stdout: "synthetic-secret-only",
      stderr: "synthetic-secret-only",
      code: 1
    })),
    error => {
      assert.match(error.message, /keychain command failed/i);
      assert.equal(error.message.includes("synthetic-secret-only"), false);
      return true;
    }
  );
});

test("redacts a command runner rejection", async () => {
  await assert.rejects(
    readSecret("workday-autofill", "workday-autofill:edu:jobs.example.test", async () => {
      throw new Error("synthetic-secret-only");
    }),
    error => {
      assert.match(error.message, /keychain command failed/i);
      assert.equal(error.message.includes("synthetic-secret-only"), false);
      return true;
    }
  );
});

test('native credential lookup distinguishes only exit 44 as missing', async () => {
  const { SecretNotFoundError } = await import('../../src/controller/keychain.js');
  await assert.rejects(readSecret('fake', 'fake', async () => ({ code: 44, stderr: 'sensitive' })), SecretNotFoundError);
  for (const code of [1, 36, 128]) {
    await assert.rejects(readSecret('fake', 'fake', async () => ({ code, stderr: 'sensitive' })), error => !(error instanceof SecretNotFoundError) && !error.message.includes('sensitive'));
  }
  await assert.rejects(writeSecret('fake', 'fake', 'secret', async () => ({ code: 44 })), error => !(error instanceof SecretNotFoundError));
});
