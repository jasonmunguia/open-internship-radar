import test from "node:test";
import assert from "node:assert/strict";

import { extendPasswordStem, passwordSatisfies } from "../../src/controller/passwords.js";

test("extends the approved stem one digit at a time", () => {
  assert.equal(extendPasswordStem("prefix", { minLength: 13 }), "prefix1234567");
});

test("cycles the digit sequence for unusually long minimums", () => {
  assert.equal(extendPasswordStem("x", { minLength: 13 }), "x123456789012");
});

test("rejects incompatible maximum length", () => {
  assert.throws(
    () => extendPasswordStem("12345678", { minLength: 12, maxLength: 10 }),
    /constraint conflict/i
  );
});

test("rejects a required class the approved stem and digits cannot supply", () => {
  assert.throws(
    () => extendPasswordStem("lower", {
      minLength: 8,
      requiredCharacterClasses: ["uppercase"]
    }),
    /constraint conflict.*uppercase/i
  );
});

test("accepts character classes already present in the approved stem", () => {
  assert.equal(
    extendPasswordStem("Prefix!", {
      minLength: 9,
      requiredCharacterClasses: ["lowercase", "uppercase", "special", "digit"]
    }),
    "Prefix!12"
  );
});

test("adds one approved digit when it is required after the minimum is met", () => {
  assert.equal(
    extendPasswordStem("Synthetic!", {
      minLength: 10,
      maxLength: 11,
      requiredCharacterClasses: ["digit"]
    }),
    "Synthetic!1"
  );
});

test("checks whether an existing credential already meets the live form rules", () => {
  assert.equal(passwordSatisfies("Number#123456", { minLength: 13 }), true);
  assert.equal(passwordSatisfies("Number#123", { minLength: 13 }), false);
  assert.equal(passwordSatisfies("", { minLength: 1 }), false);
});
