import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import test from "node:test";

import { createConfiguredModel } from "../../src/controller/model-provider.js";

const schema = {
  type: "object",
  additionalProperties: false,
  required: ["variant"],
  properties: { variant: { type: "string" } }
};

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "model-provider-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("missing configuration defaults to deterministic-only mode without a model call", async t => {
  const root = await workspace(t);
  let calls = 0;
  const client = await createConfiguredModel({
    environment: { HOME: "/synthetic/home", PATH: "/usr/bin:/bin" },
    configPath: join(root, "missing.json"),
    commandRunner: async () => { calls += 1; throw new Error("must not run"); }
  });
  assert.equal(client, undefined);
  assert.equal(calls, 0);
});

test("Claude routing is tool-free and accepts structured-output envelopes", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "claude" }));
  const calls = [];
  const client = await createConfiguredModel({
    environment: {}, configPath,
    makeTemp: prefix => mkdtemp(join(root, prefix)),
    commandRunner: async call => {
      calls.push(call);
      return { code: 0, stdout: JSON.stringify({ structured_output: { variant: "GTM" } }), stderr: "" };
    }
  });
  assert.deepEqual(await client.completeJson({ task: "resume_selection", context: {}, responseSchema: schema }), { variant: "GTM" });
  assert.equal(calls[0].executable, join(homedir(), ".local", "bin", "claude"));
  assert.ok(calls[0].arguments.includes("haiku"));
  assert.ok(calls[0].arguments.includes("--restricted"));
  assert.equal(calls[0].arguments[calls[0].arguments.indexOf("--tools") + 1], "");
});

test("Opus tailoring gets a longer command budget than selection", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "claude", tailoringModel: "claude-opus-5-5", tailoringEffort: "xhigh" }));
  const calls = [];
  const client = await createConfiguredModel({
    environment: {}, configPath,
    makeTemp: prefix => mkdtemp(join(root, prefix)),
    commandRunner: async call => {
      calls.push(call);
      return { code: 0, stdout: JSON.stringify({ structured_output: { variant: "GTM" } }), stderr: "" };
    }
  });
  await client.completeJson({ task: "resume_selection", context: {}, responseSchema: schema });
  await client.completeJson({ task: "resume_tailoring", context: {}, responseSchema: schema });
  assert.equal(calls[0].timeoutMs, Infinity);
  assert.ok(calls[1].arguments.includes("claude-opus-5-5"));
  assert.ok(calls[1].arguments.includes("xhigh"));
  assert.equal(calls[1].timeoutMs, Infinity);
  await client.completeJson({ task: "question_resolution", context: {}, responseSchema: schema });
  assert.equal(calls[2].timeoutMs, 180_000);
});

test("provider configuration may disable model calls and rejects malformed files", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "none" }));
  assert.equal(await createConfiguredModel({ environment: {}, configPath }), undefined);
  await writeFile(configPath, JSON.stringify({ provider: "codex" }));
  await assert.rejects(createConfiguredModel({ environment: {}, configPath }), /provider/i);
  await writeFile(configPath, JSON.stringify({ provider: "claude", unexpected: true }));
  await assert.rejects(createConfiguredModel({ environment: {}, configPath }), /configuration/i);
  assert.equal((await readFile(configPath, "utf8")).includes("unexpected"), true);
});

test("provider command failures are redacted before reaching the bounded client", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "claude" }));
  const secret = "synthetic-employer-secret";
  const client = await createConfiguredModel({
    environment: {}, configPath,
    makeTemp: prefix => mkdtemp(join(root, prefix)),
    commandRunner: async () => ({ code: 1, stdout: secret, stderr: secret })
  });
  await assert.rejects(
    client.completeJson({ task: "resume_selection", context: { secret }, responseSchema: schema }),
    error => error.code === "MODEL_REQUEST_FAILED" && !error.message.includes(secret)
  );
});

function apiResponse(value, { status = 200 } = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("OpenAI API routing uses separately billed schema-bound requests", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "openai" }));
  const calls = [];
  let keyReads = 0;
  const client = await createConfiguredModel({
    environment: {},
    configPath,
    readApiKey: async () => { keyReads += 1; return "synthetic-openai-key"; },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return apiResponse({
        status: "completed",
        error: null,
        incomplete_details: null,
        output: [{
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: JSON.stringify({ variant: "BA" }), annotations: [] }]
        }]
      });
    }
  });

  assert.deepEqual(await client.completeJson({
    task: "resume_selection",
    context: { title: "untrusted employer text" },
    responseSchema: schema
  }), { variant: "BA" });
  assert.deepEqual(await client.completeJson({
    task: "resume_tailoring",
    context: { title: "untrusted employer text" },
    responseSchema: schema
  }), { variant: "BA" });

  assert.equal(keyReads, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://api.openai.com/v1/responses");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.authorization, "Bearer synthetic-openai-key");
  const selection = JSON.parse(calls[0].options.body);
  const tailoring = JSON.parse(calls[1].options.body);
  assert.equal(selection.model, "gpt-5.6-luna");
  assert.equal(selection.reasoning.effort, "low");
  assert.equal(tailoring.model, "gpt-5.6-sol");
  assert.equal(tailoring.reasoning.effort, "medium");
  assert.deepEqual(selection.text.format, {
    type: "json_schema",
    name: "resume_selection",
    schema,
    strict: true
  });
  assert.equal(selection.store, false);
  assert.deepEqual(selection.tools, []);
  assert.match(selection.input, /untrusted applicant or employer data/);
  assert.equal(selection.input.includes("synthetic-openai-key"), false);
});

test("OpenAI API key comes from the environment before Keychain", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "openai" }));
  let keyReads = 0;
  let authorization;
  const client = await createConfiguredModel({
    environment: { OPENAI_API_KEY: "environment-only-key" },
    configPath,
    readApiKey: async () => { keyReads += 1; return "unused-key"; },
    fetchImpl: async (_url, options) => {
      authorization = options.headers.authorization;
      return apiResponse({
        status: "completed",
        error: null,
        incomplete_details: null,
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: '{"variant":"BA"}' }] }]
      });
    }
  });
  await client.completeJson({ task: "resume_selection", context: {}, responseSchema: schema });
  assert.equal(keyReads, 0);
  assert.equal(authorization, "Bearer environment-only-key");
});

test("OpenAI API setup requires a valid secret without exposing it", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "openai" }));
  for (const secret of ["", "bad\nkey", "x".repeat(4097)]) {
    await assert.rejects(
      createConfiguredModel({ environment: {}, configPath, readApiKey: async () => secret }),
      error => /credential unavailable/i.test(error.message) && !error.message.includes(secret || "never-match")
    );
  }
});

test("OpenAI API rejects refusal, incomplete, HTTP, and oversized responses with redacted errors", async t => {
  const root = await workspace(t);
  const configPath = join(root, "model.json");
  await writeFile(configPath, JSON.stringify({ provider: "openai" }));
  const secret = "synthetic-openai-key";
  const cases = [
    apiResponse({ error: { message: secret } }, { status: 401 }),
    apiResponse({ status: "incomplete", incomplete_details: { reason: secret }, output: [] }),
    apiResponse({
      status: "completed", error: null, incomplete_details: null,
      output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: secret }] }]
    }),
    new Response("x".repeat(1024 * 1024 + 1), { status: 200 })
  ];
  for (const response of cases) {
    const client = await createConfiguredModel({
      environment: {}, configPath,
      readApiKey: async () => secret,
      fetchImpl: async () => response
    });
    await assert.rejects(
      client.completeJson({ task: "resume_selection", context: { secret }, responseSchema: schema }),
      error => error.code === "MODEL_REQUEST_FAILED" && !error.message.includes(secret)
    );
  }
});

test("pre-fetched question drafts run on the tailoring model at medium effort", async () => {
  const { routeTask } = await import("../../src/controller/model-provider.js");
  const configuration = { selectionModel: "luna", selectionEffort: "low", tailoringModel: "sol", tailoringEffort: "high" };
  assert.deepEqual(routeTask("question_drafting", configuration), { selectedModel: "sol", selectedEffort: "medium" });
  assert.deepEqual(routeTask("question_resolution", configuration), { selectedModel: "luna", selectedEffort: "low" });
});
