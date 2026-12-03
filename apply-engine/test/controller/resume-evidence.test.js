import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { editableExperienceSpans, loadResumeEvidence } from "../../src/controller/resume-evidence.js";

const sourceText = String.raw`\section{EDUCATION}
\item Education metadata
\section{PROFESSIONAL EXPERIENCE}
\orgline{Example}{Remote}
  \item Existing professional claim
\section{LEADERSHIP \& EXTRACURRICULARS}
\orgline{Example}{Remote}
\item Existing leadership claim
\section{SKILLS \& INTERESTS}
\item Skills metadata`;

const inventory = JSON.stringify({
  _comment: "fixture",
  bullets: [
    { org: "Example", text: "Complete verified replacement", state: "complete" },
    { org: "Example", text: "Needs another fact", state: "incomplete" },
    { org: "Example", text: "memory fragment", state: "scratchpad" }
  ]
});

function reader(files) {
  return async path => {
    if (!Object.hasOwn(files, path)) throw new Error("missing fixture");
    return Buffer.from(files[path]);
  };
}

test("loads only complete inventory claims and exposes only experience claim spans", async () => {
  const sourcePath = "/synthetic/resumes/BA.tex";
  const inventoryPath = "/synthetic/context/master_experience.json";
  const result = await loadResumeEvidence({
    sourcePath,
    sourceSha256: createHash("sha256").update(sourceText).digest("hex")
  }, {
    inventoryPath,
    read: reader({ [sourcePath]: sourceText, [inventoryPath]: inventory })
  });

  assert.equal(result.evidenceIds.length, 1);
  assert.deepEqual(Object.values(result.index.items), [{
    verified: true,
    statement: "Complete verified replacement",
    organization: "example"
  }]);
  assert.deepEqual(result.index.editableSpans.map(span => span.expected), [
    "Existing professional claim",
    "Existing leadership claim"
  ]);
  assert.equal(result.index.editableSpans.every(span => sourceText.slice(span.start, span.end) === span.expected), true);
  assert.equal(result.index.editableSpans.every(span => span.organization === "example"), true);
  assert.equal(Object.isFrozen(result.index), true);
});

test("resume evidence rejects changed sources and inventories without complete claims", async () => {
  const sourcePath = "/synthetic/resumes/BA.tex";
  const inventoryPath = "/synthetic/context/master_experience.json";
  const read = reader({
    [sourcePath]: sourceText,
    [inventoryPath]: JSON.stringify({ bullets: [{ org: "Example", text: "Lead", state: "scratchpad" }] })
  });
  await assert.rejects(loadResumeEvidence({ sourcePath, sourceSha256: "0".repeat(64) }, { inventoryPath, read }), /changed/i);
  await assert.rejects(loadResumeEvidence({
    sourcePath, sourceSha256: createHash("sha256").update(sourceText).digest("hex")
  }, { inventoryPath, read }), /verified experience/i);
  assert.throws(() => editableExperienceSpans(String.raw`\section{EDUCATION}
\item Metadata only`), /editable/i);
});

test("organization names ignore descriptors and resolve to the inventory's canonical employer", () => {
  const sourceText = String.raw`\section{Professional Experience}
\orgline{Globex (\$8M raised) -- Y Combinator Physical AI Startup}{San Carlos, CA}
\roleline{GTM Intern}{Jun 2026--Present}
\item Closed a deal
\orgline{Hooli Robotics (Acquired) -- Trash Collecting Rover Startup}{San Francisco, CA}
\roleline{COO}{Apr 2025--May 2026}
\item Managed clients
\orgline{Campus Microfinance (Kiva) -- Consulting Organization}{Los Angeles, CA}
\roleline{Consultant}{Sep 2024--Jun 2025}
\item Coordinated visits`;
  assert.deepEqual(editableExperienceSpans(sourceText).map(span => span.organization), ["globex", "hooli", "kiva"]);
});
