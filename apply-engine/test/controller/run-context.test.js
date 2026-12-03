import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openJournal } from "../../src/controller/journal.js";

test("public job context survives controller restart without entering run evidence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "application-context-"));
  const path = join(directory, "journal.sqlite");
  const description = "Published role description";
  let journal = openJournal(path);
  const run = journal.createRun({
    employer: "Example", requisition: "42", url: "https://jobs.example/42",
    title: "Intern", emailTrack: "edu", userSelected: true,
    descriptionHash: createHash("sha256").update(description).digest("hex")
  });
  journal.recordRunContext(run.id, { description });
  journal.close();

  journal = openJournal(path);
  assert.deepEqual(journal.getRunContext(run.id), { description });
  assert.doesNotMatch(JSON.stringify(journal.getRun(run.id)), /Published role description/);
  journal.close();
  await rm(directory, { recursive: true, force: true });
});
