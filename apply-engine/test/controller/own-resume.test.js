import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { prepareOwnResume } from "../../src/controller/native-host.js";

const applicant = {
  resume: { mode: "file", graduationYear: 2028, files: { edu: "/tmp/edu.pdf", personal: "/tmp/personal.pdf" } }
};
const fileTools = pages => ({
  inspectPdf: async path => ({ path, label: path.split("/").pop(), sha256: "a".repeat(64), sizeBytes: 10, pageCount: pages, text: "" })
});

test("file mode attaches the configured PDF for the run's track", async () => {
  const resume = await prepareOwnResume(
    { track: "personal", identity: { email: "me@example.com" } },
    { fileTools: fileTools(1), applicant }
  );
  assert.equal(resume.path, "/tmp/personal.pdf");
  assert.equal(resume.graduationYear, 2028);
  assert.deepEqual(resume.identity, { track: "personal", emailSha256: createHash("sha256").update("me@example.com").digest("hex") });
});

test("file mode refuses a resume longer than one page", async () => {
  await assert.rejects(
    prepareOwnResume({ track: "edu", identity: { email: "me@example.com" } }, { fileTools: fileTools(2), applicant }),
    /one-page PDF/
  );
});
