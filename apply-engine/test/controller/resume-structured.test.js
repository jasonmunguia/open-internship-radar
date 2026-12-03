import assert from "node:assert/strict";
import test from "node:test";

import { buildStructuredResumeProfile, formatBullets, monthNumber } from "../../src/controller/resume-structured.js";

// Tests against the applicant's own resume sources live in resume-structured-live.test.js.

test("bullets format as one line per bullet with a bullet mark", () => {
  assert.equal(formatBullets(["Did a thing", "Did another"]), "• Did a thing\n• Did another");
  assert.equal(monthNumber("Sep"), 9);
  assert.equal(monthNumber("September"), 9);
  assert.equal(monthNumber("Present"), null);
});

test("malformed sources fail closed instead of inventing rows", () => {
  assert.throws(() => buildStructuredResumeProfile(42), TypeError);
  const profile = buildStructuredResumeProfile("\\section{EXPERIENCE}\n\\orgline{Acme}{Nowhere}\n\\roleline{Role}{Jan 2020--Feb 2021}\n");
  assert.equal(profile.experience.length, 1);
  assert.deepEqual(profile.experience[0].bullets, []);
  assert.equal(buildStructuredResumeProfile("\\section{EXPERIENCE}\n\\orgline{Acme}{Nowhere}\n\\roleline{Role}{sometime}\n").experience.length, 0);
});

test("form text from a pipeline resume carries no ID tags, LaTeX quotes, or lost tildes", async () => {
  const { plainText, buildStructuredResumeProfile } = await import("../../src/controller/resume-structured.js");
  assert.equal(plainText("Operated as ``right-hand man'' to the CEO, lifting engagement by 150\\% % ID: GTM-INIT-1"),
    "Operated as “right-hand man” to the CEO, lifting engagement by 150%");
  assert.equal(plainText("built a \\textasciitilde{}\\$23.8M pipeline % ID: PM-GLBX-3B"), "built a ~$23.8M pipeline");
  const profile = buildStructuredResumeProfile([
    "\\section{PROFESSIONAL EXPERIENCE}",
    "\\orgline{Initech (\\$2.8M raised) -- AI Video Intelligence Startup}{Los Angeles, CA}",
    "\\roleline{Growth Intelligence Lead}{Apr 2026--Sep 2026}",
    "\\begin{bullets}",
    "  \\item Operated as ``right-hand man'' to the CEO % ID: GTM-INIT-1",
    "\\end{bullets}",
    "\\section{SKILLS \\& INTERESTS}"
  ].join("\n"));
  const text = JSON.stringify(profile);
  assert.doesNotMatch(text, /ID:|GTM-INIT|``|''/);
  assert.match(text, /right-hand man/);
});
