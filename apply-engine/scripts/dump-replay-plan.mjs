// Writes the real compiled plan (answers from the private policy + a structured resume
// profile) to a JSON file for the replay harness. Usage: node scripts/dump-replay-plan.mjs <out.json> [track]
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import { compileKnownAnswers, loadPolicy } from "../src/controller/policy.js";
import { buildStructuredResumeProfile } from "../src/controller/resume-structured.js";

const [out, track = "edu", variant = "PM"] = process.argv.slice(2);
const policy = loadPolicy();
const source = readFileSync(join(homedir(), "Desktop", "Resumes", "variants", "src", `${variant}.tex`), "utf8");
const email = policy.identity.emails[track];
const resume = {
  path: join(homedir(), "Desktop", "Resumes", "variants", "rendered", `${variant}.pdf`),
  label: `${variant}.pdf`,
  sha256: "a".repeat(64),
  sizeBytes: 1,
  pageCount: 1,
  graduationYear: 2028,
  identity: { track, emailSha256: createHash("sha256").update(email).digest("hex") },
  structured: buildStructuredResumeProfile(source)
};
const answers = structuredClone(compileKnownAnswers(policy, track, { resume }));
delete answers.credentials;
writeFileSync(out, JSON.stringify({
  track,
  identityEmailSha256: resume.identity.emailSha256,
  answers,
  resume,
  resolved: {}
}, null, 1));
console.log(`plan written: ${out} (${Object.keys(answers).length} answer groups, ${resume.structured.experience.length} experience rows)`);
