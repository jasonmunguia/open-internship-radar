import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { compileIdentity, compileKnownAnswers, loadPolicy } from "../../src/controller/policy.js";

const policy = loadPolicy(fileURLToPath(new URL("../fixtures/policy.json", import.meta.url)));

test("EDU and PERSONAL compile to different explicit emails", () => {
  const edu = compileIdentity(policy, "edu");
  const personal = compileIdentity(policy, "personal");

  assert.notEqual(edu.email, personal.email);
  assert.equal(edu.track, "edu");
  assert.equal(personal.track, "personal");
  assert.equal(JSON.stringify(edu).includes(personal.email), false);
});

test("major selection starts from Economics", () => {
  assert.deepEqual(compileKnownAnswers(policy, "edu", {}).major.options, [
    "Business Economics",
    "Economics"
  ]);
});

test("compiles application rules into semantic answer objects", () => {
  const answers = compileKnownAnswers(policy, "edu", {});

  assert.deepEqual(answers.address, {
    street: "1 Test Way",
    city: "Los Angeles",
    state: "California",
    postalCode: "90001",
    country: "United States"
  });
  assert.equal(Object.hasOwn(answers.education, "endDate"), false);
  assert.deepEqual(answers.disclosures.ethnicity.options, ["Decline to self-identify"]);
  assert.equal(answers.relocation.value, "Yes");
  assert.equal(answers.compensation.currency, "USD");
  assert.equal(answers.recruitingContacts.sms.value, "No");
  assert.equal(answers.companyHistory.previouslyWorked.value, "No");
  assert.equal(answers.credentials.storage, "secure store");
});

test("returns a deeply frozen selected-track run view", () => {
  const answers = compileKnownAnswers(policy, "edu", {});

  assert.equal(Object.isFrozen(answers), true);
  assert.equal(Object.isFrozen(answers.major.options), true);
  assert.equal(Object.isFrozen(answers.submissionPreferences.requestedEmailTracks), true);
  assert.equal(Object.isFrozen(policy.submission_preferences.requested_email_tracks), false);
  assert.throws(() => answers.major.options.push("Accounting"), TypeError);
});

test("compiles submission preferences for only the selected track", () => {
  const answers = compileKnownAnswers(policy, "edu", {});
  const serialized = JSON.stringify(answers);

  assert.deepEqual(answers.submissionPreferences, {
    requestedEmailTracks: ["edu"],
    initialFinalReviewRequired: true
  });
  assert.equal(serialized.includes("ada@example.test"), false);
  assert.equal(serialized.includes('"personal"'), false);
});

test("compiles observed stable answers from policy without scoped observations", () => {
  const compiled = compileKnownAnswers(policy, "edu", {});
  // The dial code is compiled country-first: "+1" alone is shared by the US, Canada, and others.
  assert.deepEqual(compiled.phone, { number: "2025550143", deviceType: "Mobile", countryCode: ["United States (+1)", "United States +1", "United States+1", "United States", "+1"], country: "United States" });
  assert.equal(compiled.identity.birthDate, "2001-02-03");
  assert.equal(compiled.identity.ageAtLeast18.value, "Yes");
  assert.equal(compiled.profiles.linkedin, "https://www.linkedin.com/in/synthetic-applicant");
  assert.equal(compiled.profiles.github, "https://github.com/synthetic-applicant");
  assert.equal(compiled.profiles.portfolio, "https://portfolio.example.test");
  assert.equal(compiled.disclosures.sex.value, "Prefer not to say");
  assert.deepEqual(compiled.workEligibility, { authorizedUS: { value: "Yes" }, sponsorship: { value: "No" } });
  assert.equal(compiled.education.fullTimeEnrollment.value, "Yes");
  assert.equal(compiled.education.postInternshipEnrollment.value, "No");
  assert.equal(compiled.education.classStanding.value, "Senior");
  assert.equal(compiled.education.postGraduationDegree.value, "Bachelor of Arts");
  assert.equal(compiled.internshipAvailability.weeks10to12MayAugust.value, "Yes");
  assert.equal(compiled.internshipAvailability.gpaAtLeast2_8.value, "No");
  assert.deepEqual(compiled.languages.fluency, [
    { language: "Esperanto", value: "Yes" }
  ]);
  assert.equal(Object.isFrozen(compiled.languages.fluency), true);
  assert.equal(Object.isFrozen(compiled.languages.fluency[0]), true);
  assert.equal(compiled.companyHistory.relativesOrFriends.value, "No");
  assert.equal(JSON.stringify(compiled).includes("SYNTHETIC-SCOPED-ONLY"), false);
  assert.equal(JSON.stringify(compiled).includes("SYNTHETIC-REFERRAL"), false);
  assert.equal(JSON.stringify(compiled).includes("2030-01-01"), false);
  assert.equal(Object.isFrozen(compiled.phone), true);
});

test("missing optional policy answers remain absent and never become defaults", () => {
  const missing = structuredClone(policy);
  delete missing.identity.phone;
  delete missing.identity.birthdate;
  delete missing.identity.age_at_least_18;
  delete missing.identity.profiles;
  delete missing.work_eligibility;
  delete missing.internship_availability;
  delete missing.languages;
  delete missing.disclosure_answer_policies.sex;
  delete missing.company_and_legal_history.relatives_or_existing_friends_employed_or_contracted;
  for (const key of ["full_time_enrolled_at_us_accredited_institution", "enrolled_full_time_semester_after_internship", "rising_class_status", "anticipated_degree_post_graduation"]) delete missing.education[key];
  const compiled = compileKnownAnswers(missing, "personal", {});
  for (const group of ["phone", "profiles", "workEligibility", "internshipAvailability", "languages"]) assert.equal(Object.hasOwn(compiled, group), false);
  for (const [group, key] of [["identity", "birthDate"], ["identity", "ageAtLeast18"], ["education", "fullTimeEnrollment"], ["education", "postInternshipEnrollment"], ["education", "classStanding"], ["education", "postGraduationDegree"], ["disclosures", "sex"], ["companyHistory", "relativesOrFriends"]]) assert.equal(Object.hasOwn(compiled[group], key), false);
});

test("graduation date comes exclusively from the selected resume year", () => {
  for (const [year, expected] of [[2027, "2027-06-12"], [2028, "2028-06-12"]]) {
    const compiled = compileKnownAnswers(policy, "edu", { resume: { graduationYear: year }, description: "Graduation in 2026 required" });
    assert.deepEqual(compiled.education.endDate, { value: expected });
    assert.equal(JSON.stringify(compiled.education).includes(year === 2027 ? "2028-06-12" : "2027-06-12"), false);
  }
  for (const resume of [undefined, {}, { graduationYear: "2027" }, { graduationYear: 2029 }, { year: 2027 }, { graduationYear: 2027, year: 2028 }]) {
    assert.equal(Object.hasOwn(compileKnownAnswers(policy, "edu", { resume, year: 2027 }).education, "endDate"), false);
  }
  const ambiguous = structuredClone(policy);
  ambiguous.education.application_end_date_variants.push("2027-05-01");
  assert.equal(Object.hasOwn(compileKnownAnswers(ambiguous, "edu", { resume: { graduationYear: 2027 } }).education, "endDate"), false);
  for (const dates of [["2027-02-30"], ["2027-06-12", "2027-06-12"], []]) {
    const invalid = structuredClone(policy);
    invalid.education.application_end_date_variants = dates;
    assert.equal(Object.hasOwn(compileKnownAnswers(invalid, "edu", { resume: { graduationYear: 2027 } }).education, "endDate"), false);
  }
});

test("compiles every unique configured language without a hardcoded language name", () => {
  const configured = structuredClone(policy);
  configured.languages.push({ language: "Interlingua", fluent: "No" });
  assert.deepEqual(compileKnownAnswers(configured, "edu", {}).languages.fluency, [
    { language: "Esperanto", value: "Yes" },
    { language: "Interlingua", value: "No" }
  ]);
});

test("blank or malformed observed policy values and duplicate languages stay absent", () => {
  const invalid = structuredClone(policy);
  invalid.identity.phone.number = "  ";
  invalid.identity.phone.device_type = { value: "Mobile" };
  invalid.identity.profiles.github = "value\nwith-control";
  invalid.identity.profiles.portfolio = "x".repeat(2049);
  invalid.languages.push({ language: "  esperanto  ", fluent: "No" });
  const compiled = compileKnownAnswers(invalid, "edu", {});
  assert.equal(Object.hasOwn(compiled.phone, "number"), false);
  assert.equal(Object.hasOwn(compiled.phone, "deviceType"), false);
  assert.equal(Object.hasOwn(compiled.profiles, "github"), false);
  assert.equal(Object.hasOwn(compiled.profiles, "portfolio"), false);
  assert.equal(Object.hasOwn(compiled, "languages"), false);
});

// The fixture's disclosures are neutral placeholders; the rules below set their own inputs.
const withDisclosures = overrides => ({ ...policy, disclosure_answer_policies: { ...policy.disclosure_answer_policies, ...overrides } });

test("a preferred ethnicity, a fallback, then a trailing Yes for a yes/no Hispanic/Latino question", () => {
  const answers = compileKnownAnswers(withDisclosures({
    ethnicity_preferred: "Hispanic/Latino", user_directed_fallback_when_hispanic_latino_unavailable: "Two or more races"
  }), "edu", {});
  assert.deepEqual(answers.disclosures.ethnicity.options, ["Hispanic/Latino", "Two or more races", "Yes"]);
});

test("a 'No' veteran status compiles to the option wordings sites actually use", () => {
  const answers = compileKnownAnswers(withDisclosures({ veteran_status: "No" }), "edu", {});
  assert.equal(answers.disclosures.veteranStatus.options[0], "I am not a protected veteran");
  assert.ok(answers.disclosures.veteranStatus.options.includes("__negative__"));
});
