import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { compileKnownAnswers, loadPolicy } from "../../src/controller/policy.js";

import { describeControl, normalizeQuestion } from "../../extension/field-model.js";
import { matchOption, matchRecordedAnswer, matchSemanticField } from "../../extension/matcher.js";

const answers = Object.freeze({
  identity: Object.freeze({
    track: "edu",
    firstName: "Test",
    lastName: "Applicant",
    email: "test@university.example"
  }),
  address: Object.freeze({
    street: "1 Fixture Way",
    city: "Test City",
    state: "California",
    postalCode: "90001",
    country: "United States"
  }),
  education: Object.freeze({
    institution: "Fixture University",
    startDate: "2024-09-23",
    endDate: Object.freeze({ options: Object.freeze(["2027-06-12", "2028-06-12"]) }),
    degree: "Bachelor of Arts"
  }),
  major: Object.freeze({
    searchTerm: "Economics",
    options: Object.freeze(["Business Economics", "Economics"])
  }),
  relocation: Object.freeze({ value: "Yes", scope: "Any location" }),
  compensation: Object.freeze({
    currency: "USD",
    rule: "Use the published range when available"
  }),
  recruitingContacts: Object.freeze({
    sms: Object.freeze({ value: "No" }),
    email: Object.freeze({ value: "No" })
  }),
  disclosures: Object.freeze({
    disability: Object.freeze({ value: "No" }),
    veteranStatus: Object.freeze({ value: "No" }),
    ethnicity: Object.freeze({ options: Object.freeze(["Hispanic/Latino", "Black"]) })
  }),
  companyHistory: Object.freeze({
    previouslyWorked: Object.freeze({ value: "No" }),
    relativesEmployed: Object.freeze({ value: "No" }),
    restrictiveAgreement: Object.freeze({ value: "No" }),
    governmentEntityWork: Object.freeze({ value: "No" })
  }),
  attachments: Object.freeze({
    transcript: Object.freeze({ path: "/tmp/fixture-transcript.pdf", label: "Transcript.pdf" })
  }),
  resume: Object.freeze({ path: "/tmp/fixture-resume.pdf", filename: "Fixture Resume.pdf" })
});

const control = (label, properties = {}) => describeControl({ label, ...properties });
const match = (label, properties = {}, answerSet = answers) =>
  matchSemanticField(control(label, properties), answerSet);

const observedFields = [
  ["Phone number", "phone.number", "tel"],
  ["Phone device type", "phone.deviceType", "select-one"],
  ["Country phone code", "phone.countryCode", "select-one"],
  ["Phone country", "phone.country", "select-one"],
  ["Date of birth", "identity.birthDate", "date"],
  ["Are you at least 18 years of age?", "identity.ageAtLeast18", "select-one"],
  ["LinkedIn profile", "profiles.linkedin", "url"],
  ["GitHub profile", "profiles.github", "url"],
  ["Portfolio URL", "profiles.portfolio", "url"],
  ["Sex", "disclosures.sex", "select-one"],
  ["Are you legally authorized to work in the United States?", "workEligibility.authorizedUS", "select-one"],
  ["Will you now or in the future require sponsorship for employment?", "workEligibility.sponsorship", "select-one"],
  ["Are you enrolled full time at a US accredited institution?", "education.fullTimeEnrollment", "select-one"],
  ["Will you be enrolled full time the semester after the internship?", "education.postInternshipEnrollment", "select-one"],
  ["Rising class status", "education.classStanding", "select-one"],
  ["Do you have a GPA of at least 2.8?", "internshipAvailability.gpaAtLeast2_8", "select-one"],
  ["Can you complete 10 to 12 weeks between May and August?", "internshipAvailability.weeks10to12MayAugust", "select-one"],
  ["Anticipated degree post graduation", "education.postGraduationDegree", "select-one"],
  ["Do you have relatives or existing friends employed or contracted by this company?", "companyHistory.relativesOrFriends", "select-one"]
];
const observedAnswers = () => compileKnownAnswers(loadPolicy(fileURLToPath(new URL("../fixtures/policy.json", import.meta.url))), "edu", { resume: { graduationYear: 2028 } });

test("observed policy vocabulary needs a unique primary label and its own available answer", () => {
  const compiled = observedAnswers();
  for (const [label, key, type] of observedFields) {
    assert.equal(match(label, { type }, compiled), key, label);
    assert.equal(match("", { id: label, name: label, placeholder: label, type }, compiled), null, `nonprimary ${key}`);
    const other = type === "select-one"
      ? key === "phone.deviceType" ? "Are you at least 18 years of age?" : "Phone device type"
      : key === "identity.birthDate" ? "Phone number" : "Date of birth";
    assert.equal(match(label, { ariaLabel: other, type }, compiled), null, `conflicting primary ${key}`);
    const absent = structuredClone(compiled);
    const parts = key.split(".");
    delete absent[parts[0]][parts[1]];
    assert.equal(match(label, { type }, absent), null, `missing ${key}`);
  }
});

test("new applicant answers never apply to other people or employer addresses", () => {
  const compiled = observedAnswers();
  for (const [label, , type] of observedFields.filter(([, key]) => !key.startsWith("companyHistory."))) {
    assert.equal(match(`Emergency contact ${label}`, { type }, compiled), null, label);
  }
  for (const label of ["Employer phone number", "Employer postal code", "Employer address", "Employer country region", "Emergency contact email", "Reference LinkedIn profile"]) {
    assert.equal(match(label, { type: "text" }, compiled), null, label);
  }
});

test("scope, thresholds, future preferences and unknown written responses stay unresolved", () => {
  const compiled = observedAnswers();
  for (const label of [
    "Are you legally authorized to work in Canada?", "Are you not authorized to work in the United States?",
    "Do you have a GPA of at least 3.0?", "Is your GPA below 2.8?", "Are you under 18 years of age?",
    "Are you fluent in French?", "Can you complete 16 weeks between May and August?",
    "Do you plan to pursue a degree after graduation?", "Earliest possible start date", "How did you hear about us?",
    "Employee referral", "Why do you want this role?", "Which company employs your relatives?", "Sex assigned at birth"
  ]) assert.equal(match(label, { type: "select-one" }, compiled), null, label);
});

test("normalizes punctuation, spacing, accents, and e-mail without joining words", () => {
  assert.equal(normalizeQuestion("  Résumé / E-mail—Address?  "), "resume email address");
  assert.equal(normalizeQuestion("FirstName"), "first name");
  assert.equal(normalizeQuestion("emergencyContactPhone"), "emergency contact phone");
});

test("describes accessible and stable control text without copying its value", () => {
  const descriptor = describeControl({
    labels: [{ textContent: "Legal first name" }],
    name: "candidate[first_name]",
    id: "candidate-first-name",
    placeholder: "Enter name",
    type: "text",
    required: true,
    value: "must-not-leave-the-control",
    getAttribute(name) {
      return { "aria-label": "Applicant given name", autocomplete: "given-name", role: "textbox" }[name] ?? null;
    }
  });

  assert.equal(descriptor.label, "legal first name");
  assert.equal(descriptor.ariaLabel, "applicant given name");
  assert.equal(descriptor.autocomplete, "given-name");
  assert.equal(descriptor.required, true);
  assert.equal(JSON.stringify(descriptor).includes("must-not-leave"), false);
  assert.equal(Object.isFrozen(descriptor), true);
  assert.equal(describeControl({ label: "Optional field" }).required, false);
});

test("maps legal first and last names but rejects preferred, middle, and generic names", () => {
  assert.equal(match("Legal first name"), "identity.firstName");
  assert.equal(match("Last name", { autocomplete: "family-name" }), "identity.lastName");
  assert.equal(match("Preferred first name (not legal)"), null);
  assert.equal(match("Legal first name / preferred name"), null);
  assert.equal(match("Middle name"), null);
  assert.equal(match("Name"), null);
});

test("does not assign applicant identity to third-party name controls", () => {
  for (const label of [
    "Emergency contact first name",
    "Reference given name",
    "Recruiter's first name",
    "Hiring manager first name",
    "First name of supervisor",
    "Dependent first name",
    "Spouse first name",
    "Referrer's first name"
  ]) assert.equal(match(label), null, label);

  for (const label of [
    "Emergency contact last name",
    "Reference surname",
    "Manager's family name",
    "Supervisor last name",
    "Dependent last name",
    "Spouse last name"
  ]) assert.equal(match(label), null, label);
});

test("keeps the selected email track isolated", () => {
  assert.equal(match("Email address", { autocomplete: "email", type: "email" }), "identity.email");
  assert.equal(match("University email address", { type: "email" }), "identity.email");
  assert.equal(match("Personal email address", { type: "email" }), null);
  assert.equal(match("Email (personal)", { type: "email" }), null);
  assert.equal(match("Email", { type: "email", name: "personal_email" }), null);
  assert.equal(match("Email (university)", { type: "email" }), "identity.email");

  const personal = structuredClone(answers);
  personal.identity.track = "personal";
  personal.identity.email = "test@example.test";
  assert.equal(match("Personal email address", { type: "email" }, personal), "identity.email");
  assert.equal(match("School email address", { type: "email" }, personal), null);
  assert.equal(match("Email (school)", { type: "email" }, personal), null);
  assert.equal(match("Email", { type: "email", id: "university-email" }, personal), null);
});

test("camelCase ownership metadata cannot bypass track or third-party guards", () => {
  const compiled = observedAnswers();
  assert.equal(match("Email", { type: "email", name: "personalEmail" }, compiled), null);
  assert.equal(match("Phone number", { type: "tel", name: "emergencyContactPhone" }, compiled), null);
  assert.equal(match("Phone number", { type: "tel", id: "employerPhone" }, compiled), null);
  assert.equal(match("Phone number", { type: "tel", name: "partnerPhone" }, compiled), null);

  const personal = structuredClone(compiled);
  personal.identity.track = "personal";
  assert.equal(match("Email", { type: "email", name: "schoolEmail" }, personal), null);
  assert.equal(match("Email", { type: "email", id: "academicEmail" }, personal), null);
});

test("generic phone metadata needs explicit phone context", () => {
  const compiled = observedAnswers();
  assert.equal(match("Device type", { type: "select-one" }, compiled), null);
  assert.equal(match("Country code", { type: "select-one" }, compiled), null);
  assert.equal(match("Phone device type", { type: "select-one" }, compiled), "phone.deviceType");
  assert.equal(match("Phone country code", { type: "select-one" }, compiled), "phone.countryCode");
});

test("matches configured languages generically and rejects unknown or conflicting language prompts", () => {
  const compiled = observedAnswers();
  assert.equal(match("Are you fluent in Esperanto?", { type: "select-one" }, compiled), "languages.fluency.0");
  assert.equal(match("Esperanto fluency", { type: "radio" }, compiled), "languages.fluency.0");
  assert.equal(match("Are you fluent in Esperanto? Yes", { type: "radio" }, compiled), "languages.fluency.0");
  assert.equal(match("Are you fluent in English?", { type: "select-one" }, compiled), null);
  assert.equal(match("Are you fluent in Esperanto?", { type: "select-one", ariaLabel: "Phone device type" }, compiled), null);

  const withoutAnswer = structuredClone(compiled);
  delete withoutAnswer.languages.fluency[0].value;
  assert.equal(match("Are you fluent in Esperanto?", { type: "select-one" }, withoutAnswer), null);

  const policyWithTwoLanguages = loadPolicy(fileURLToPath(new URL("../fixtures/policy.json", import.meta.url)));
  policyWithTwoLanguages.languages.push({ language: "Interlingua", fluent: "No" });
  const twoLanguages = compileKnownAnswers(policyWithTwoLanguages, "edu", {});
  assert.equal(match("Interlingua fluency", { type: "select-one" }, twoLanguages), "languages.fluency.1");
});

test("does not confuse identity email with recruiting contact consent", () => {
  assert.equal(match("May we email you about future career opportunities and company news?", { type: "radio" }), "recruitingContacts.email");
  assert.equal(match("Can we send SMS messages about this application and future opportunities?", { type: "radio" }), "recruitingContacts.sms");
  assert.equal(match("Email", { type: "radio" }), null);
  assert.equal(match("Email / SMS contact preference", { type: "radio" }), null);
});

test("maps postal address fields and guards work-location and citizenship questions", () => {
  assert.equal(match("Street address"), "address.street");
  assert.equal(match("Address line 1", { autocomplete: "address-line1" }), "address.street");
  assert.equal(match("City", { autocomplete: "address-level2" }), "address.city");
  assert.equal(match("State / Province", { autocomplete: "address-level1" }), "address.state");
  assert.equal(match("ZIP / Postal code", { autocomplete: "postal-code" }), "address.postalCode");
  assert.equal(match("Country", { autocomplete: "country-name" }), "address.country");
  assert.equal(match("Preferred city for work"), null);
  assert.equal(match("Country of citizenship"), null);
  assert.equal(match("State your salary requirements"), "compensation.rule");
});

test("maps education fields only with education or graduation evidence", () => {
  assert.equal(match("School or university name"), "education.institution");
  assert.equal(match("Degree type"), "education.degree");
  assert.equal(match("Major / field of study"), "major");
  assert.equal(match("Education start date"), "education.startDate");
  assert.equal(match("Expected graduation date"), "education.endDate");
  assert.equal(match("School end date"), "education.endDate");
  assert.equal(match("Start date"), null);
  assert.equal(match("End date"), null);
  assert.equal(match("Available start date"), null);
});

test("maps relocation and compensation without treating current pay as a requirement", () => {
  assert.equal(match("Are you willing to relocate?", { type: "radio" }), "relocation");
  assert.equal(match("Desired salary range"), "compensation.rule");
  assert.equal(match("Salary requirements"), "compensation.rule");
  assert.equal(match("Preferred currency"), "compensation.currency");
  assert.equal(match("Current salary"), null);
  assert.equal(match("Are you willing?"), null);
});

test("strictly maps disability, veteran, and ethnicity disclosures", () => {
  assert.equal(match("Voluntary self-identification of disability", { type: "select-one" }), "disclosures.disability");
  assert.equal(match("Protected veteran status", { type: "select-one" }), "disclosures.veteranStatus");
  assert.equal(match("Are you Hispanic or Latino?", { type: "select-one" }), "disclosures.ethnicity");
  assert.equal(match("Race / ethnicity", { type: "select-one" }), "disclosures.ethnicity");
  assert.equal(match("Disability or veteran status", { type: "select-one" }), null);
  assert.equal(match("Status", { type: "select-one" }), null);
  assert.equal(match("Gender", { type: "select-one" }), null);
  assert.equal(match("Date of birth"), null);
});

test("requires disclosure intent and exact legal-history scope", () => {
  assert.equal(match("Do you have a disability?", { type: "radio" }), "disclosures.disability");
  assert.equal(match("Do you require a disability accommodation?", { type: "radio" }), null);
  assert.equal(match("Reasonable accommodation for a disability", { type: "radio" }), null);
  assert.equal(match("Would you be willing to sign a confidentiality agreement?", { type: "radio" }), null);
  assert.equal(match("Will you sign a non-compete agreement if hired?", { type: "radio" }), null);
  assert.equal(match("Have you read and understood the confidentiality agreement?", { type: "radio" }), null);
  assert.equal(match("Have you agreed to sign a confidentiality agreement?", { type: "radio" }), null);
  assert.equal(match("Are you currently bound by a non-compete agreement?", { type: "radio" }), "companyHistory.restrictiveAgreement");
  assert.equal(match("Have you worked for a government entity?", { type: "radio" }), null);
  assert.equal(match("Have you worked for a government agency in the last 24 months?", { type: "radio" }), "companyHistory.governmentEntityWork");
});

test("strictly maps employer and legal-history questions", () => {
  assert.equal(match("Have you previously worked for this employer, an affiliate, or as a contractor?", { type: "radio" }), "companyHistory.previouslyWorked");
  assert.equal(match("Have you previously been employed by HP?  If you are currently employed by HP, please use the internal Job Searcher site", { type: "radio" }), "companyHistory.previouslyWorked");
  assert.equal(match("Do you have relatives employed by the company or holding pending offers?", { type: "radio" }), "companyHistory.relativesEmployed");
  assert.equal(match("Have you signed a non-compete, non-solicitation, confidentiality, or similar agreement?", { type: "radio" }), "companyHistory.restrictiveAgreement");
  assert.equal(match("Have you worked for or with a government entity within the past two years?", { type: "radio" }), "companyHistory.governmentEntityWork");
  assert.equal(match("Have you worked with our products?", { type: "radio" }), null);
  assert.equal(match("Do you have relatives?", { type: "radio" }), null);
  assert.equal(match("Do you agree to the terms?", { type: "checkbox" }), null);
});

test("classifies only explicit resume and transcript file controls", () => {
  assert.equal(match("Upload resume", { type: "file" }), "resume");
  assert.equal(match("Attach CV", { type: "file" }), "resume");
  assert.equal(match("Upload current transcript", { type: "file" }), "attachments.transcript");
  assert.equal(match("Upload resume", { type: "text" }), null);
  assert.equal(match("Cover letter", { type: "file" }), null);
  assert.equal(match("Upload supporting document", { type: "file" }), null);
});

test("leaves ambiguous and unknown required prompts residual", () => {
  for (const label of [
    "Select one",
    "Contact information",
    "Additional information",
    "Are you authorized to work in the United States?",
    "Will you now or in the future require sponsorship?",
    "How did you hear about us?",
    "Do you know anyone at the company?"
  ]) {
    assert.equal(match(label, { required: true }), null, label);
  }
});

test("requires the matched semantic answer to exist", () => {
  const withoutAddress = structuredClone(answers);
  delete withoutAddress.address;
  assert.equal(match("Street address", {}, withoutAddress), null);

  const withoutTranscript = structuredClone(answers);
  delete withoutTranscript.attachments.transcript;
  assert.equal(match("Upload transcript", { type: "file" }, withoutTranscript), null);
});

test("resolves semantic ambiguity before checking which answers are available", () => {
  const withoutLastName = structuredClone(answers);
  delete withoutLastName.identity.lastName;
  assert.equal(matchSemanticField(describeControl({
    label: "First name",
    ariaLabel: "Enter last name",
    type: "text"
  }), withoutLastName), null);

  const withoutVeteran = structuredClone(answers);
  delete withoutVeteran.disclosures.veteranStatus;
  assert.equal(match("Disability or veteran status", { type: "select-one" }, withoutVeteran), null);
});

test("selects the preferred major in policy order", () => {
  assert.equal(answers.major.searchTerm, "Economics");
  assert.equal(
    matchOption(["Economics", "Business Economics"], answers.major.options),
    "Business Economics"
  );
  assert.equal(matchOption(["Economics"], answers.major.options), "Economics");
  assert.equal(
    matchOption(["Economics", "  BUSINESS ECONOMICS  "], answers.major.options),
    "  BUSINESS ECONOMICS  "
  );
});

test("matches options exactly before normalization", () => {
  assert.equal(
    matchOption(["Hispanic/Latino", "Hispanic Latino"], ["Hispanic/Latino"]),
    "Hispanic/Latino"
  );
  assert.equal(matchOption(["  BUSINESS ECONOMICS  "], ["Business Economics"]), "  BUSINESS ECONOMICS  ");
});

test("returns null for normalized option collisions, missing options, and invalid inputs", () => {
  assert.equal(matchOption(["Business/Economics", "Business Economics"], ["business economics"]), null);
  assert.equal(matchOption(["Accounting"], ["Business Economics", "Economics"]), null);
  assert.equal(matchOption([], ["Economics"]), null);
  assert.equal(matchOption(["Economics"], []), null);
  assert.equal(matchOption(["Economics", null], ["Economics"]), null);
});

test("a plural 'Veterans' label is the veteran-status question (Salesforce Workday)", () => {
  assert.equal(match("Veterans", { type: "select-one" }), "disclosures.veteranStatus");
});

test("the more specific recorded pattern wins a tie (master's graduation date over 'graduation date')", () => {
  const recorded = {
    generic: { kind: "value", exact: [], patterns: ["\\bgraduation date\\b"], guards: [], control: "any", scope: "global", value: "2028-06" },
    masters: { kind: "options", exact: [], patterns: ["\\banticipated master ?s degree graduation date\\b"], guards: [], control: "choice", scope: "global", options: ["Not Listed"] }
  };
  const descriptor = { label: "select your anticipated master s degree graduation date", question: "select your anticipated master s degree graduation date", ariaLabel: "", type: "select-one", role: "", options: [] };
  assert.equal(matchRecordedAnswer(descriptor, { recorded }, "x"), "recorded.masters");
});

test("a master's degree graduation date is never the bachelor's graduation date field", () => {
  assert.notEqual(match("Select your anticipated master's degree graduation date", { type: "select-one" }), "education.endDate");
  assert.equal(match("Expected graduation date", { type: "text" }), "education.endDate");
});
