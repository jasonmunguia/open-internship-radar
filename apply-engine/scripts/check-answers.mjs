#!/usr/bin/env node
// Which answer-bank entry would the extension use for a question? Read-only: loads the
// answer policy and the content matcher, prints the matching entry for each question.
// Never opens a browser, never fills or submits anything.
//
// Usage: node scripts/check-answers.mjs <host> <track> '<json: [{label, question, type}]>'
//   type: "checkbox" | "radio" | "select" | "text"
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { compileKnownAnswers, loadPolicy } from "../src/controller/policy.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [host, track, raw] = process.argv.slice(2);
if (!host || !["edu", "personal"].includes(track) || !raw) {
  console.error("usage: node scripts/check-answers.mjs <host> <edu|personal> '<json array of {label, question, type}>'");
  process.exit(2);
}
const questions = JSON.parse(raw);
const answers = compileKnownAnswers(loadPolicy(), track, {});
const context = vm.createContext({});
for (const file of ["field-model.js", "matcher.js"]) {
  new vm.Script(readFileSync(join(root, "extension/content", file), "utf8"), { filename: file }).runInContext(context);
}
const { matchRecordedAnswer, normalizeQuestion } = context.InternshipApply;
for (const { label, question = label, type = "radio" } of questions) {
  const descriptor = { label: normalizeQuestion(label), ariaLabel: "", question: normalizeQuestion(question), type, role: type === "select" ? "button" : "" };
  const match = matchRecordedAnswer(descriptor, answers, host);
  console.log(`${match ? "MATCH" : "NONE "} ${String(label).slice(0, 70)}\n      -> ${match ? JSON.stringify(match).slice(0, 160) : "no entry (the run would stop here)"}`);
}
