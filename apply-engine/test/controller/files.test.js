import assert from "node:assert/strict";
import test from "node:test";

test("the PDF probe runs on an absolute Python, never whatever python3 PATH resolves to", async () => {
  const { pdfProbePython } = await import("../../src/controller/files.js");
  assert.equal(pdfProbePython({ APPLICATION_PYTHON_PATH: "/opt/py/bin/python3" }), "/opt/py/bin/python3");
  assert.equal(pdfProbePython({}, () => true), "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3");
  assert.equal(pdfProbePython({}, () => false), "python3");
});
