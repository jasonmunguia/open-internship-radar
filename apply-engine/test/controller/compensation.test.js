import assert from "node:assert/strict";
import test from "node:test";

import { extractPublishedCompensation } from "../../src/controller/compensation.js";

test("extracts one explicit published salary or hourly range verbatim", () => {
  assert.equal(
    extractPublishedCompensation("Pay Transparency Notice: Hourly Rate: $55—$55 USD"),
    "$55—$55 USD"
  );
  assert.equal(
    extractPublishedCompensation("The salary range for this role is $72,000 - $84,500 per year."),
    "$72,000 - $84,500 per year"
  );
});

test("does not invent compensation from one number or choose among conflicting ranges", () => {
  assert.equal(extractPublishedCompensation("The internship pays $25 per hour."), null);
  assert.equal(extractPublishedCompensation("California: $20-$25/hour. New York: $24-$30/hour."), null);
  assert.equal(extractPublishedCompensation("No compensation information is listed."), null);
});
