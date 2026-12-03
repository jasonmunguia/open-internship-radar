import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseAshby } from "../../src/controller/form-questions.js";
import { compileKnownAnswers } from "../../src/controller/policy.js";
import {
  answerFromBank, createQuestionsStore, draftedPlanEntries, draftProblem, prefetchedEntries,
  prefetchQuestionAnswers, questionsSummary, DRAFT_TASK
} from "../../src/controller/question-prefetch.js";

const policy = JSON.parse(readFileSync(new URL("../fixtures/policy.json", import.meta.url)));
const notion = parseAshby(JSON.parse(readFileSync(new URL("../fixtures/form-questions/ashby-notion-3fba1c39.json", import.meta.url))));
const withBank = {
  ...policy,
  recorded_answers: { entries: [
    { id: "work_authorization", kind: "options", options: ["Yes"], patterns: ["authori[sz]ed to work"], control: "choice" },
    { id: "pronouns", kind: "options", options: ["Ze/Zir"], patterns: ["pronouns"], control: "choice" }
  ] }
};
const answers = () => structuredClone(compileKnownAnswers(withBank, "edu", {}));
const evidence = "## PM-ACME-1\nBuilt Acme's agent pipeline with Claude Code and the OpenAI API.\n";

test("bank answers win, policy answers come next, and choice answers must be a published option", () => {
  const find = pattern => notion.find(item => pattern.test(item.label));
  assert.deepEqual(answerFromBank(find(/authorized to work lawfully/), answers(), "jobs.ashbyhq.com"), { answer: "Yes", source: "bank", basis: "recorded.work_authorization" });
  assert.equal(answerFromBank(find(/pronouns/), answers(), "jobs.ashbyhq.com"), null, "Ze/Zir is not one of Notion's options");
  assert.deepEqual(answerFromBank({ label: "What pronouns do you use?", type: "select", required: true, options: ["She/Her", "Ze/Zir", "They/Them"] }, answers()).answer, "Ze/Zir");
  assert.deepEqual(answerFromBank(find(/^School$/), answers()), { answer: "Example University", source: "policy", basis: "education.institution" });
  assert.equal(answerFromBank(find(/Why do you want to work at Notion/), answers()), null);
  assert.equal(answerFromBank({ label: "Transcript", type: "file", required: true, options: [] }, answers()), null);
});

test("drafts written prompts in one batched call grounded in bullets.md, and lists the rest as unanswered", async () => {
  const calls = [];
  const model = { async completeJson(request) {
    calls.push(request);
    return { drafts: request.context.questions.map(({ index, question }) => ({
      index,
      answer: /AI specific/.test(question) ? "I build with Claude Code and the OpenAI API every day at Acme." : "Notion is where my team plans its work, and I want to build that for students.",
      basis: "PM-ACME-1"
    })) };
  } };
  const record = await prefetchQuestionAnswers(
    { url: "https://jobs.ashbyhq.com/notion/3fba1c39-c5cb-47d7-9ad2-1cec4d7e9d0c", job: { employer: "Notion", title: "Software Engineer Intern", description: "Build Notion." }, answers: answers(), host: "jobs.ashbyhq.com" },
    { fetchQuestions: async () => ({ ats: "ashby", status: "ok", questions: notion, source_url: "https://jobs.ashbyhq.com/api/non-user-graphql?op=Q" }), model, readEvidence: async () => evidence, clock: () => new Date("2026-11-29T12:00:00Z") }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task, DRAFT_TASK);
  assert.equal(calls[0].context.evidence, evidence);
  assert.ok(calls[0].context.rules.some(rule => /Notion/.test(rule) && /Software Engineer Intern/.test(rule)));
  assert.deepEqual(calls[0].context.questions.map(item => item.question), ["What are some AI specific technologies you are comfortable with?", "Why do you want to work at Notion?"]);
  const by = pattern => record.questions.find(item => pattern.test(item.label));
  assert.equal(by(/Why do you want to work at Notion/).source, "drafted");
  assert.equal(by(/authorized to work lawfully/).source, "bank");
  assert.equal(by(/^School$/).source, "policy");
  // The questions that stalled the live Notion run are never guessed: listed for the applicant.
  for (const pattern of [/pronouns/, /How many prior internships/, /type of engineering role/]) assert.equal(by(pattern).source, "unanswered", String(pattern));
  assert.deepEqual(record.counts, { total: notion.length, bank: 1, policy: 2, drafted: 2, unanswered: notion.length - 5 });
  assert.equal(record.status, "ok");
  assert.equal(record.fetched_at, "2026-11-29T12:00:00.000Z");
});

test("drafts that break a rule stay unanswered with the reason", async () => {
  assert.equal(draftProblem("Short and grounded."), null);
  assert.equal(draftProblem("I ship fast; I learn faster."), "contains a semicolon");
  assert.equal(draftProblem(Array(151).fill("word").join(" ")), "over 150 words");
  assert.equal(draftProblem("My weakness is SQL but I am learning."), "states a weakness");
  assert.equal(draftProblem("See https://made.up/repo for my work.", evidence), "links to something the evidence does not contain");
  assert.equal(draftProblem(""), "no grounded answer");
  const model = { async completeJson() { return { drafts: [{ index: 0, answer: "I lack experience here; but I try.", basis: "" }] }; } };
  const record = await prefetchQuestionAnswers({ url: "u", job: {}, answers: answers() }, {
    fetchQuestions: async () => ({ ats: "greenhouse", status: "ok", questions: [{ label: "Why us?", type: "textarea", required: true, options: [] }] }),
    model, readEvidence: async () => evidence
  });
  assert.equal(record.questions[0].source, "unanswered");
  assert.equal(record.questions[0].reason, "not drafted: contains a semicolon");
});

test("an unsupported ATS (Workday) or a failing model gives a record, never a throw", async () => {
  const workday = await prefetchQuestionAnswers({ url: "https://nvidia.wd5.myworkdayjobs.com/External/job/X/Intern_JR1", job: {}, answers: answers() });
  assert.equal(workday.status, "unsupported");
  assert.equal(workday.ats, "workday");
  assert.match(workday.reason, /questions: unknown/);
  assert.deepEqual(workday.counts, { total: 0, bank: 0, policy: 0, drafted: 0, unanswered: 0 });
  const failing = await prefetchQuestionAnswers({ url: "u", job: {}, answers: answers() }, {
    fetchQuestions: async () => ({ ats: "ashby", status: "ok", questions: [{ label: "Why us?", type: "textarea", required: true, options: [] }] }),
    model: { async completeJson() { throw new Error("down"); } }, readEvidence: async () => evidence
  });
  assert.equal(failing.draft_error, "model_unavailable");
  assert.equal(failing.questions[0].source, "unanswered");
  const thrown = await prefetchQuestionAnswers({ url: "u", job: {}, answers: answers() }, { fetchQuestions: async () => { throw new Error("boom"); } });
  assert.deepEqual([thrown.status, thrown.reason], ["error", "boom"]);
});

test("page-time lookup matches a page question to a pre-fetched answer by normalized label only", () => {
  const record = { questions: [
    { label: "Why do you want to work at Notion?", type: "textarea", answer: "Because.", source: "drafted" },
    { label: "Are you authorized to work lawfully in the United States?", type: "select", options: ["Yes", "No"], answer: "Yes", source: "bank" },
    { label: "How many prior internships have you had?", type: "select", answer: null, source: "unanswered" }
  ] };
  const { entries, matched } = prefetchedEntries([
    { label: "Why do you want to work at Notion?*", question: "Why do you want to work at Notion? *", kind: "textarea", options: [] },
    { label: "Are you authorized to work lawfully in the United States?", question: "x", kind: "radio", options: ["Yes", "No"] },
    { label: "How many prior internships have you had?", question: "", kind: "select", options: ["0", "1"] },
    { label: "Why Notion", question: "Why Notion", kind: "textarea", options: [] }
  ], record, "jobs.ashbyhq.com");
  assert.deepEqual([...matched], [0, 1]);
  const values = Object.values(entries);
  assert.deepEqual(values.map(entry => entry.value ?? entry.options), ["Because.", ["Yes"]]);
  assert.deepEqual(values.map(entry => entry.basis), ["prefetched:drafted", "prefetched:bank"]);
  assert.equal(values[0].employer, "jobs.ashbyhq.com");
  assert.equal(prefetchedEntries([{ label: "x", options: [] }], null).matched.size, 0);
});

test("drafted answers become exact-label plan entries; the summary marks every source", () => {
  const record = { ats: "ashby", status: "ok", counts: {}, questions: [
    { label: "Why Notion?", answer: "Because.", source: "drafted", required: true },
    { label: "School", answer: "ESU", source: "policy" },
    { label: "Pronouns", answer: null, source: "unanswered", reason: "no bank or policy answer" }
  ] };
  assert.deepEqual(draftedPlanEntries(record), { pf_draft_0: { kind: "value", exact: ["Why Notion?"], patterns: [], guards: [], control: "entry", scope: "global", value: "Because." } });
  const summary = questionsSummary(record);
  assert.deepEqual(summary.items.map(item => item.source), ["drafted", "policy", "unanswered"]);
  assert.equal(summary.items[2].reason, "no bank or policy answer");
});

test("questions.json lands in the run's applications folder and reads back", async () => {
  const root = mkdtempSync(join(tmpdir(), "questions-"));
  const store = createQuestionsStore({ applicationsRoot: root, clock: () => new Date(2026, 10, 29) });
  const inFolder = await store.write(root, { questions: [] });
  assert.equal(inFolder, join(root, "questions.json"));
  const fallback = await store.write(null, { company: "Notion", title: "SWE Intern", questions: [{ label: "Q" }] });
  assert.equal(fallback, join(root, "2026-11-29-notion-swe-intern", "questions.json"));
  assert.deepEqual((await store.read(fallback)).questions, [{ label: "Q" }]);
});
