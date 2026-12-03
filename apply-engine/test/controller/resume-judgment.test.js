import test from "node:test";
import assert from "node:assert/strict";

import { createModelClient } from "../../src/controller/model-client.js";
import { decideResume } from "../../src/controller/resume-judgment.js";

const CANDIDATES = Object.freeze([
  Object.freeze({
    variant: "BA",
    role: "ba",
    track: "edu",
    year: 2028,
    framing: "corporate",
    summary: "Business analysis and operations evidence",
    sourcePath: "/private/resumes/BA.tex",
    evidenceIds: Object.freeze(["evidence.ba"])
  }),
  Object.freeze({
    variant: "PM",
    role: "pm",
    track: "edu",
    year: 2028,
    framing: "corporate",
    summary: "Product management evidence",
    sourcePath: "/private/resumes/PM.tex",
    evidenceIds: Object.freeze(["evidence.pm"])
  }),
  Object.freeze({
    variant: "GTM",
    role: "gtm",
    track: "edu",
    year: 2028,
    framing: "corporate",
    summary: "Go-to-market evidence",
    sourcePath: "/private/resumes/GTM.tex",
    evidenceIds: Object.freeze(["evidence.gtm"])
  })
]);

test("standing variant wins without a model when one rule is decisive", async () => {
  let modelCalls = 0;
  const result = await decideResume({
    company: "Example Company",
    title: "Business Analyst Intern",
    description: "Applicants graduating in 2028 may apply.",
    track: "edu"
  }, CANDIDATES, {
    model: async () => {
      modelCalls += 1;
      throw new Error("model must not be called");
    }
  });

  assert.equal(result.variant, "BA");
  assert.equal(result.tailor, false);
  assert.equal(result.route, "standing");
  assert.equal(modelCalls, 0);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.candidate), true);
});

test("ambiguous routing uses one provider-neutral bounded JSON call", async () => {
  const requests = [];
  const model = createModelClient({
    async request(request) {
      requests.push(request);
      return JSON.stringify({
        variant: "PM",
        tailor: false,
        evidenceIds: [],
        replacements: []
      });
    }
  });

  const result = await decideResume({
    company: "Example Company",
    title: "Product Management and Go-to-Market Intern",
    description: "Support launches and channel planning.",
    track: "edu"
  }, CANDIDATES, { model });

  assert.equal(result.variant, "PM");
  assert.equal(result.route, "model");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].task, "resume_selection");
  assert.equal(requests[0].responseSchema.additionalProperties, false);
  assert.doesNotMatch(JSON.stringify(requests[0]), /\/private\/resumes/);
});

test("selection-only judgment can require tailoring without inventing source edits", async () => {
  const requests = [];
  const model = createModelClient({
    async request(request) {
      requests.push(request);
      return JSON.stringify({
        variant: "PM",
        tailor: true,
        evidenceIds: [],
        replacements: []
      });
    }
  });

  const result = await decideResume({
    company: "Example Company",
    title: "Product Management and Go-to-Market Intern",
    description: "Use the closest standing resume, then tailor its verified bullets.",
    track: "edu"
  }, CANDIDATES, { model });

  assert.equal(result.variant, "PM");
  assert.equal(result.tailor, true);
  assert.equal(result.tailoringState, "required");
  assert.deepEqual(result.evidenceIds, []);
  assert.deepEqual(result.replacements, []);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(requests[0]), /\/private\/resumes/);
});

test("model routing cannot select a role outside the bounded classification: it falls back to PM", async () => {
  const model = createModelClient({
    request: async () => JSON.stringify({
      variant: "BA",
      tailor: false,
      evidenceIds: [],
      replacements: []
    })
  });
  const decision = await decideResume({
    company: "Example Company",
    title: "Product Management and Go-to-Market Intern",
    description: "Support launches and channel planning.",
    track: "edu"
  }, CANDIDATES, { model });
  assert.equal(decision.variant, "PM");
  assert.equal(decision.tailor, true);
  assert.equal(decision.route, "model");
});

test("model selection is strict about schema and candidate identity", async () => {
  const job = {
    company: "Example Company",
    title: "Strategy and Product Intern",
    description: "Choose the closest verified standing evidence.",
    track: "edu"
  };

  // An off-list variant falls back to PM (covered above); malformed answers still abort.
  for (const response of [
    { variant: "PM", tailor: false, evidenceIds: [], replacements: [], note: "extra" },
    { variant: "PM", tailor: false, evidenceIds: ["evidence.pm"], replacements: [] }
  ]) {
    const model = createModelClient({ request: async () => JSON.stringify(response) });
    await assert.rejects(decideResume(job, CANDIDATES, { model }), /model resume decision|required schema/i);
  }
});

test("ambiguous routing never crosses the selected identity or graduation track", async () => {
  let modelCalls = 0;
  await assert.rejects(
    decideResume({
      company: "Example Company",
      title: "Strategy Intern",
      description: "Applicants must graduate in 2027.",
      track: "personal"
    }, CANDIDATES, {
      model: createModelClient({
        async request() {
          modelCalls += 1;
          return JSON.stringify({ variant: "BA", tailor: false, evidenceIds: [], replacements: [] });
        }
      })
    }),
    /selected identity and graduation year/i
  );
  assert.equal(modelCalls, 0);
});

test("multiple standing framings remain a model decision unless framing is explicit", async () => {
  let calls = 0;
  const candidates = [
    CANDIDATES[1],
    {
      ...CANDIDATES[1],
      variant: "PM_s",
      framing: "startup",
      summary: "Startup product ownership evidence"
    }
  ];
  const model = createModelClient({
    async request() {
      calls += 1;
      return JSON.stringify({ variant: "PM_s", tailor: false, evidenceIds: [], replacements: [] });
    }
  });
  const job = {
    company: "Example Company",
    title: "Product Management Intern",
    description: "Applicants graduating in 2028 may apply.",
    track: "edu"
  };
  assert.equal((await decideResume(job, candidates, { model })).variant, "PM_s");
  assert.equal(calls, 1);

  const explicit = await decideResume({ ...job, framing: "corporate" }, candidates, {
    model: async () => { throw new Error("must not be called"); }
  });
  assert.equal(explicit.variant, "PM");
  assert.equal(explicit.route, "standing");
});

test("bounded model client rejects oversized or non-JSON responses without echoing them", async () => {
  let calls = 0;
  const neverCalled = createModelClient({
    maxInputBytes: 64,
    async request() {
      calls += 1;
      return "{}";
    }
  });
  await assert.rejects(
    neverCalled.completeJson({ task: "resume_selection", context: { text: "x".repeat(100) }, responseSchema: {} }),
    /input limit/i
  );
  assert.equal(calls, 0);

  const secret = "synthetic-model-secret";
  const invalid = createModelClient({ request: async () => `{\"value\":1} ${secret}` });
  await assert.rejects(
    invalid.completeJson({ task: "resume_selection", context: {}, responseSchema: {} }),
    error => /invalid structured response/i.test(error.message) && !error.message.includes(secret)
  );

  const wrongShape = createModelClient({ request: async () => JSON.stringify({ value: 1, extra: true }) });
  await assert.rejects(
    wrongShape.completeJson({
      task: "resume_selection",
      context: {},
      responseSchema: {
        type: "object",
        additionalProperties: false,
        required: ["value"],
        properties: { value: { type: "integer", minimum: 0 } }
      }
    }),
    /required schema/i
  );
});
