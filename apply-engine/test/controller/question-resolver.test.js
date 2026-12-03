import assert from "node:assert/strict";
import test from "node:test";

import { answerBank, createQuestionResolver, sanitizeQuestions } from "../../src/controller/question-resolver.js";

const answers = {
  identity: { track: "edu", firstName: "Alex", lastName: "Applicant", email: "x@university.edu" },
  credentials: { storage: "secret" },
  recorded: { gpa: { kind: "value", exact: ["gpa"], value: "3.58" }, how_heard: { kind: "options", exact: ["how did you hear"], options: ["Recruiter", "Career Fair"] } }
};

test("the answer bank sent to the model never includes credentials and flattens recorded answers", () => {
  const bank = answerBank(answers);
  assert.equal(Object.hasOwn(bank, "credentials"), false);
  assert.deepEqual(bank.recordedAnswers.gpa, { asked: ["gpa"], answer: "3.58" });
  assert.deepEqual(bank.recordedAnswers.how_heard.answer, ["Recruiter", "Career Fair"]);
});

test("accepts only confident proposals that are one of the page's options", async () => {
  const calls = [];
  const model = { async completeJson(request) {
    calls.push(request);
    return { answers: [
      { index: 0, answer: "No", confidence: 0.97, basis: "non-compete: No" },
      { index: 1, answer: "Maybe", confidence: 0.99, basis: "not an option" },
      { index: 2, answer: "Yes", confidence: 0.6, basis: "unsure" },
      { index: 3, answer: "3.58", confidence: 0.95, basis: "gpa" },
      { index: 4, answer: "A long essay about why I want this role that goes on and on well past the limit for a free text answer and keeps going further still to exceed one hundred twenty characters", confidence: 0.99, basis: "essay" }
    ] };
  } };
  const resolve = createQuestionResolver({ model });
  const result = await resolve([
    { label: "Non-compete?", question: "Are you bound by a non-compete agreement?", kind: "select-one", options: ["Yes", "No"] },
    { label: "Relocate", question: "Open to relocation?", kind: "select-one", options: ["Yes", "No"] },
    { label: "Weekend", question: "Can you work weekends?", kind: "select-one", options: ["Yes", "No"] },
    { label: "GPA", question: "What is your cumulative grade point average?", kind: "text", options: [] },
    { label: "Why", question: "Why do you want this role?", kind: "textarea", options: [] }
  ], { answers, employerHost: "acme.wd5.myworkdayjobs.com" });
  assert.equal(result.asked, 5);
  assert.equal(result.accepted, 2);
  const entries = Object.values(result.entries);
  assert.deepEqual(entries.map(entry => entry.kind).sort(), ["options", "value"]);
  const choice = entries.find(entry => entry.kind === "options");
  assert.deepEqual(choice.options, ["No"]);
  assert.equal(choice.scope, "employer");
  assert.equal(choice.employer, "acme.wd5.myworkdayjobs.com");
  assert.ok(choice.exact.includes("Are you bound by a non-compete agreement?"));
  assert.equal(calls[0].task, "question_resolution");
  assert.equal(JSON.stringify(calls[0].context).includes("secret"), false);
});

test("a missing or failing model resolves nothing instead of guessing", async () => {
  const none = createQuestionResolver({});
  assert.deepEqual(await none([{ label: "Q", question: "Q?", kind: "text" }], { answers }), { entries: {}, asked: 1, accepted: 0 });
  const failing = createQuestionResolver({ model: { async completeJson() { throw new Error("down"); } } });
  const result = await failing([{ label: "Q", question: "Q?", kind: "text" }], { answers });
  assert.deepEqual(result.entries, {});
  assert.equal(result.error, "model_unavailable");
  assert.deepEqual(sanitizeQuestions("nope"), []);
  assert.equal(sanitizeQuestions(new Array(21).fill({ question: "x" })).length, 0);
});

test("schedule, experience-length and leadership questions are never settled by the model", async () => {
  const model = { async completeJson() {
    return { answers: [
      { index: 0, answer: "No", confidence: 0.99, basis: "internship availability" },
      { index: 1, answer: "1-2 years", confidence: 0.99, basis: "years_relevant_experience" },
      { index: 2, answer: "Yes", confidence: 0.99, basis: "work authorization" }
    ] };
  } };
  const result = await createQuestionResolver({ model })([
    { label: "Weekends", question: "Are you generally available to work on weekends and holidays?", kind: "select-one", options: ["Yes", "No"] },
    { label: "Lead", question: "How many years of experience do you have leading a team of people?", kind: "select-one", options: ["1-2 years", "3-5 years"] },
    { label: "Auth", question: "Are you legally authorized to work in the United States?", kind: "select-one", options: ["Yes", "No"] }
  ], { answers, employerHost: "target.wd5.myworkdayjobs.com" });
  assert.equal(result.accepted, 1);
  assert.deepEqual(Object.values(result.entries)[0].options, ["Yes"]);
});

test("graduate, master's and doctoral questions are never settled by the model", async () => {
  const model = { async completeJson() { return { answers: [
    { index: 0, answer: "06/2028", confidence: 0.99, basis: "graduation" },
    { index: 1, answer: "06/2028", confidence: 0.99, basis: "graduation" }
  ] }; } };
  const result = await createQuestionResolver({ model })([
    { label: "M", question: "Select your anticipated master's degree graduation date", kind: "combobox", options: ["06/2028", "Not Listed"] },
    { label: "B", question: "Select your anticipated bachelor's degree graduation date", kind: "combobox", options: ["06/2028", "Not Listed"] }
  ], { answers, employerHost: "job-boards.greenhouse.io" });
  assert.equal(result.accepted, 1);
  assert.ok(Object.values(result.entries)[0].exact[0].includes("bachelor"));
});
