(function installFieldModel(api) {
"use strict";
const MAX_DESCRIPTOR_TEXT = 2048;
const ATTRIBUTE_PROPERTIES = Object.freeze({
  "aria-label": "ariaLabel",
  autocomplete: "autocomplete",
  role: "role",
  required: "required"
});
const THIRD_PARTY_NAME_SCOPE = /\b(?:emergency contact|references?|referrers?|recruiters?|(?:hiring )?managers?|supervisors?|dependents?|spouses?|partners?|parents?|guardians?|relatives?|family members?|contact persons?|coworkers?|colleagues?|person referring|employee referral)\b/;

function safely(read, fallback = "") {
  try {
    const value = read();
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function text(value) {
  return typeof value === "string" ? value.slice(0, MAX_DESCRIPTOR_TEXT) : "";
}

function attribute(elementLike, name) {
  const fromAttribute = safely(() => elementLike?.getAttribute?.(name), null);
  if (typeof fromAttribute === "string") return fromAttribute;
  return safely(() => elementLike?.[ATTRIBUTE_PROPERTIES[name] ?? name], "");
}

function labelText(elementLike) {
  const explicit = text(safely(() => elementLike?.label));
  if (explicit) return explicit;

  const labels = safely(() => elementLike?.labels, []);
  if (typeof labels === "string") return text(labels);
  try {
    return [...labels]
      .map(label => text(safely(() => label?.textContent ?? label?.innerText)))
      .filter(Boolean)
      .join(" ")
      .slice(0, MAX_DESCRIPTOR_TEXT);
  } catch {
    return "";
  }
}

function optionLabels(elementLike) {
  const options = safely(() => elementLike?.options, []);
  try {
    const labels = [...options].map(option => {
      if (typeof option === "string") return text(option);
      return text(safely(() => option?.label ?? option?.textContent ?? option?.text));
    });
    if (labels.some(label => !label)) return [];
    return labels.slice(0, 100);
  } catch {
    return [];
  }
}

function normalizeQuestion(value) {
  if (typeof value !== "string") return "";
  return value
    .slice(0, MAX_DESCRIPTOR_TEXT)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\blinkedin\b/gi, "Linkedin")
    .replace(/\bgithub\b/gi, "Github")
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
    .replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, "$1 $2")
    .replace(/\be[\s-]*mail\b/gi, "email")
    .replace(/&/g, " and ")
    .replace(/[’'`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function describeControl(elementLike = {}) {
  const label = normalizeQuestion(labelText(elementLike));
  const ariaLabel = normalizeQuestion(text(attribute(elementLike, "aria-label")));
  const placeholder = normalizeQuestion(text(safely(() => elementLike?.placeholder)));
  const name = normalizeQuestion(text(safely(() => elementLike?.name)));
  const id = normalizeQuestion(text(safely(() => elementLike?.id)));
  const questionParts = [...new Set([label, ariaLabel, placeholder].filter(Boolean))];
  const requiredAttribute = safely(() => elementLike?.getAttribute?.("required"), null);

  return Object.freeze({
    question: questionParts.join(" "),
    label,
    ariaLabel,
    placeholder,
    name,
    id,
    autocomplete: text(attribute(elementLike, "autocomplete")).trim().toLowerCase(),
    role: text(attribute(elementLike, "role")).trim().toLowerCase(),
    type: text(safely(() => elementLike?.type)).trim().toLowerCase(),
    required: safely(() => elementLike?.required, false) === true || requiredAttribute !== null,
    options: Object.freeze(optionLabels(elementLike))
  });
}

function field(key, answerPath, properties) {
  return Object.freeze({
    key,
    answerPath: Object.freeze(answerPath.split(".")),
    exact: Object.freeze(properties.exact ?? []),
    patterns: Object.freeze(properties.patterns ?? []),
    guards: Object.freeze(properties.guards ?? []),
    requires: Object.freeze(properties.requires ?? []),
    autocomplete: Object.freeze(properties.autocomplete ?? []),
    strictPrimary: properties.strictPrimary === true,
    choiceOnly: properties.choiceOnly === true,
    entryOnly: properties.entryOnly === true,
    fileOnly: properties.fileOnly === true
  });
}

// Closed primary-label vocabulary: additional clauses and different numeric/country
// scopes are deliberately not inferred from a familiar keyword.
function observedField(key, labels, choiceOnly = false) {
  const exact = labels.map(normalizeQuestion);
  const alternatives = exact.map(label => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return field(key, key, {
    exact,
    patterns: [new RegExp(`^(?:${alternatives.join("|")})(?: yes| no)?$`)],
    strictPrimary: true,
    choiceOnly,
    entryOnly: !choiceOnly
  });
}

// These phrases are original application vocabulary derived from the private answer-policy
// schema. They intentionally omit generic words that cannot identify one answer safely.
const SEMANTIC_FIELDS = Object.freeze([
  observedField("phone.number", ["phone number", "mobile phone number", "telephone number", "phone"]),
  observedField("phone.deviceType", ["phone device type", "phone type"], true),
  observedField("phone.countryCode", ["country phone code", "phone country code", "international dialing code"], true),
  observedField("phone.country", ["phone country", "phone country region"], true),
  observedField("identity.birthDate", ["date of birth", "birth date", "birthdate"]),
  observedField("identity.ageAtLeast18", ["are you at least 18 years of age", "are you at least 18 years old", "are you 18 years of age or older"], true),
  observedField("profiles.linkedin", ["linkedin", "linkedin profile", "linkedin url", "linkedin profile url"]),
  observedField("profiles.github", ["github", "github profile", "github url", "github profile url"]),
  observedField("profiles.portfolio", ["portfolio", "portfolio url", "personal website", "portfolio website"]),
  observedField("disclosures.sex", ["sex"], true),
  observedField("workEligibility.authorizedUS", ["are you legally authorized to work in the united states", "are you authorized to work in the united states", "are you legally authorized to work in the us"], true),
  observedField("workEligibility.sponsorship", ["will you now or in the future require sponsorship for employment", "will you now or in the future require employment sponsorship", "will you now or in the future require sponsorship", "do you currently or will you in the future require employment sponsorship"], true),
  observedField("education.fullTimeEnrollment", ["are you enrolled full time at a us accredited institution", "are you currently enrolled full time at a us accredited institution", "are you enrolled full time at an accredited institution in the united states"], true),
  observedField("education.postInternshipEnrollment", ["will you be enrolled full time the semester after the internship", "will you be enrolled full time in the semester after the internship", "will you return to full time enrollment the semester after the internship"], true),
  observedField("education.classStanding", ["rising class status", "rising class standing", "what is your rising class status"], true),
  observedField("education.postGraduationDegree", ["anticipated degree post graduation", "anticipated degree after graduation", "what is your anticipated degree post graduation"], true),
  observedField("internshipAvailability.gpaAtLeast2_8", ["do you have a gpa of at least 2 8", "is your gpa at least 2 8", "do you have a cumulative gpa of at least 2 8"], true),
  observedField("internshipAvailability.weeks10to12MayAugust", ["can you complete 10 to 12 weeks between may and august", "can you complete a 10 to 12 week internship between may and august"], true),
  observedField("companyHistory.relativesOrFriends", ["do you have relatives or existing friends employed or contracted by this company", "do you have any relatives or existing friends employed or contracted by this company", "relatives or existing friends employed or contracted"], true),
  field("identity.firstName", "identity.firstName", {
    exact: ["first name", "legal first name", "given name", "forename"],
    patterns: [/\b(?:first|given|legal first) name\b/, /\bforename\b/],
    guards: [/\b(?:preferred|chosen|nickname|middle|former|maiden)\b/, THIRD_PARTY_NAME_SCOPE],
    autocomplete: ["given-name"],
    entryOnly: true
  }),
  field("identity.lastName", "identity.lastName", {
    exact: ["last name", "legal last name", "family name", "surname"],
    patterns: [/\b(?:last|family|legal last) name\b/, /\bsurname\b/],
    guards: [/\b(?:preferred|chosen|middle|former|maiden)\b/, THIRD_PARTY_NAME_SCOPE],
    autocomplete: ["family-name"],
    entryOnly: true
  }),
  field("identity.email", "identity.email", {
    exact: ["email", "email address", "school email", "school email address", "university email", "university email address", "academic email", "academic email address", "personal email", "personal email address"],
    patterns: [/\bemail(?: address)?\b/],
    guards: [/\b(?:future (?:career )?opportunit|company news|job alert|recruiting update|marketing|newsletter|sms|text message|contact preference)\b/],
    autocomplete: ["email"],
    entryOnly: true
  }),
  field("address.street", "address.street", {
    exact: ["street address", "address", "address line 1", "street address line 1"],
    patterns: [/\b(?:street address|address line 1|street address line 1)\b/],
    guards: [/\b(?:email|website|linkedin|work location)\b/],
    autocomplete: ["street-address", "address-line1"]
  }),
  field("address.city", "address.city", {
    exact: ["city", "address city", "town city", "city town"],
    patterns: [/\baddress city\b/, /\b(?:city|town)[ /-](?:town|city)\b/],
    guards: [/\b(?:preferred|desired|work|job|office|relocat|location)\b/],
    autocomplete: ["address-level2"]
  }),
  field("address.state", "address.state", {
    exact: ["state", "province", "state province", "state province region", "region"],
    patterns: [/\bstate (?:or )?province(?: region)?\b/, /\baddress (?:state|province|region)\b/],
    guards: [/\b(?:state your|employment status|application status|veteran status|disability status)\b/],
    autocomplete: ["address-level1"]
  }),
  field("address.postalCode", "address.postalCode", {
    exact: ["zip", "zip code", "postal code", "zip postal code", "postcode"],
    patterns: [/\b(?:zip(?: code)?|postal code|postcode)\b/],
    autocomplete: ["postal-code"]
  }),
  field("address.country", "address.country", {
    exact: ["country", "address country", "country region", "country of residence"],
    patterns: [/\baddress country\b/, /\bcountry (?:or )?region\b/, /\bcountry of residence\b/],
    guards: [/\b(?:citizen|citizenship|nationality|work author|eligible|sponsor|work permit)\b/],
    autocomplete: ["country", "country-name"]
  }),
  field("education.institution", "education.institution", {
    exact: ["school", "school name", "university", "university name", "college", "college name", "institution", "institution name", "school or university name"],
    patterns: [/\b(?:school|university|college|educational institution)(?: or university)? name\b/],
    guards: [/\b(?:high school graduation year|email|city|country)\b/]
  }),
  field("education.degree", "education.degree", {
    exact: ["degree", "degree type", "type of degree"],
    patterns: [/\b(?:degree type|type of degree|degree earned|degree pursuing)\b/],
    guards: [/\b(?:major|field of study|graduation date)\b/]
  }),
  field("major", "major", {
    exact: ["major", "major field of study", "field of study", "academic major", "primary major"],
    patterns: [/\b(?:academic|primary) major\b/, /\bmajor (?:or )?field of study\b/, /\bfield of study\b/],
    guards: [/\bminor\b/]
  }),
  field("education.startDate", "education.startDate", {
    exact: ["education start date", "school start date", "university start date", "college start date", "enrollment start date"],
    patterns: [/\b(?:education|school|university|college|enrollment) start date\b/, /\bdate (?:you )?(?:started|enrolled) (?:school|university|college)\b/]
  }),
  field("education.endDate", "education.endDate", {
    exact: ["expected graduation date", "graduation date", "education end date", "school end date", "university end date", "college end date", "degree completion date"],
    patterns: [/\b(?:expected )?graduation date\b/, /\b(?:education|school|university|college) end date\b/, /\b(?:expected )?degree completion date\b/],
    // The applicant's degree is a bachelor's: a master's / graduate / doctoral date is never his
    // graduation date (Rocket Lab got 06/2028 for "anticipated master's degree graduation date").
    guards: [/\b(?:master s?|masters|mba|ph ?d|doctora\w*|doctorate|graduate (?:degree|school|program))\b/]
  }),
  field("relocation", "relocation", {
    exact: ["willing to relocate", "are you willing to relocate", "relocation", "open to relocation"],
    patterns: [/\b(?:willing|open) to relocat(?:e|ion)\b/, /\brelocation willingness\b/],
    choiceOnly: true
  }),
  field("compensation.rule", "compensation.rule", {
    exact: ["salary requirements", "salary requirement", "desired salary", "desired salary range", "expected salary", "expected salary range", "compensation expectations", "pay expectations"],
    patterns: [/\b(?:salary|compensation|pay) (?:requirement|requirements|expectation|expectations)\b/, /\b(?:desired|expected|minimum acceptable) (?:salary|compensation|pay)(?: range)?\b/],
    guards: [/\b(?:current|previous|salary history)\b/]
  }),
  field("compensation.currency", "compensation.currency", {
    exact: ["currency", "preferred currency", "salary currency", "compensation currency", "pay currency"],
    patterns: [/\b(?:salary|compensation|pay|preferred) currency\b/]
  }),
  field("recruitingContacts.email", "recruitingContacts.email", {
    exact: ["email me about future opportunities", "emails about future opportunities and company news"],
    patterns: [/\bemail\b.*\b(?:future (?:career )?opportunit|company news|job alert|recruiting update|career update)/, /\b(?:future (?:career )?opportunit|company news|job alert|recruiting update|career update).*\bemail\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("recruitingContacts.sms", "recruitingContacts.sms", {
    exact: ["sms about this application and future opportunities", "text messages about this application and future opportunities"],
    patterns: [/\b(?:sms|text message|mobile message)\b.*\b(?:application|future opportunit|career|recruit)/, /\b(?:application|future opportunit|career|recruit)\b.*\b(?:sms|text message|mobile message)\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("disclosures.disability", "disclosures.disability", {
    exact: ["disability status", "voluntary self identification of disability", "self identification of disability", "do you have a disability", "are you an individual with a disability"],
    patterns: [/\b(?:disability|disabled)\b/],
    guards: [/\b(?:accommodation|assistance|adjustment|veteran)\b/],
    requires: [/\b(?:self identification of disability|disability status|do you have (?:a )?disability|are you (?:an individual )?with (?:a )?disability|are you disabled)\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("disclosures.veteranStatus", "disclosures.veteranStatus", {
    exact: ["veteran status", "protected veteran status", "voluntary self identification of veteran status"],
    patterns: [/\b(?:protected )?veterans?(?: status)?\b/],
    guards: [/\bdisability\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("disclosures.ethnicity", "disclosures.ethnicity", {
    exact: ["ethnicity", "race ethnicity", "race and ethnicity", "racial ethnic identity", "are you hispanic or latino"],
    patterns: [/\b(?:race and ethnicity|race ethnicity|racial ethnic|ethnicity)\b/, /\bhispanic (?:or )?latino\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("companyHistory.previouslyWorked", "companyHistory.previouslyWorked", {
    exact: ["previously worked for this employer", "previously employed by this company", "former employee"],
    patterns: [/\b(?:previously|formerly|ever) (?:worked|employed)\b.*\b(?:employer|company|organization|affiliate|contractor|us)\b/,
      // "Have you previously been employed by HP?" names the employer instead of saying "company".
      /\b(?:have you|were you) (?:previously|formerly|ever)(?: been)? (?:worked|employed) (?:for|by|at|with)\b/, /\b(?:worked|employed)\b.*\b(?:employer|company|organization|affiliate|contractor)\b.*\b(?:previously|before|past)\b/, /\bformer employee\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("companyHistory.relativesEmployed", "companyHistory.relativesEmployed", {
    exact: ["relatives employed by the company", "family members employed by the company"],
    patterns: [/\b(?:relative|relatives|family member|family members)\b.*\b(?:employed|works|working|pending offer|holding (?:a )?pending offer)\b/],
    guards: [/\bfriends?\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("companyHistory.restrictiveAgreement", "companyHistory.restrictiveAgreement", {
    exact: ["signed a restrictive agreement", "subject to a restrictive agreement"],
    patterns: [/\b(?:non compete|non competition|non solicitation|confidentiality|restrictive)\b.*\b(?:agreement|obligation)\b/],
    guards: [/\b(?:willing|would|will you|future|if hired|upon hire|required to sign|agree to sign|can you sign)\b/],
    requires: [/(?:\b(?:have|did) you(?: ever)? (?:signed|executed|entered into|become (?:subject to|bound by|a party to))\b|\bare you(?: currently)? (?:subject to|bound by|a party to)\b|\bdo you (?:currently )?have (?:an? |any )?(?:existing )?(?:non compete|non competition|non solicitation|confidentiality|restrictive) (?:agreement|obligation)\b|^(?:signed|subject to) a restrictive agreement$)/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("companyHistory.governmentEntityWork", "companyHistory.governmentEntityWork", {
    exact: ["worked for or with a government entity within the past two years", "government entity work within the past two years"],
    patterns: [/\b(?:worked|employed|employment)\b.*\bgovernment (?:entity|agency|organization)\b/, /\bgovernment (?:entity|agency|organization)\b.*\b(?:worked|employed|employment)\b/],
    requires: [/\b(?:(?:within (?:the )?)?(?:past|last|previous|prior) (?:two|2) years|within (?:the )?(?:two|2) years|(?:past|last|previous|prior) 24 months)\b/],
    choiceOnly: true,
    strictPrimary: true
  }),
  field("resume", "resume", {
    exact: ["resume", "upload resume", "attach resume", "cv", "upload cv", "attach cv", "curriculum vitae"],
    patterns: [/\b(?:resume|curriculum vitae)\b/, /(?:^| )cv(?: |$)/],
    fileOnly: true,
    strictPrimary: true
  }),
  field("attachments.transcript", "attachments.transcript", {
    exact: ["transcript", "current transcript", "upload transcript", "upload current transcript", "attach transcript", "academic transcript"],
    patterns: [/\btranscript\b/],
    fileOnly: true,
    strictPrimary: true
  })
]);

// Page-side waits that keep their real duration when the application window is hidden or
// covered by other windows. Chrome aligns timers in hidden pages to 1 s, and to 1 minute once a
// page has been hidden for 5 minutes (a run's tailoring alone takes that long), which would turn
// a run into hours. A hidden page therefore times its waits on a MessageChannel clock, which
// Chrome does not throttle; a visible page uses an ordinary timer, exactly as before.
function pageDelay(root, ms) {
  const view = root?.defaultView ?? globalThis;
  const doc = root?.defaultView ? root : view?.document;
  const hidden = doc?.visibilityState === "hidden";
  if (!hidden || typeof view?.MessageChannel !== "function" || typeof view?.performance?.now !== "function") {
    const schedule = view?.setTimeout ?? globalThis.setTimeout;
    return new Promise(resolve => schedule(resolve, ms));
  }
  return new Promise(resolve => {
    const end = view.performance.now() + Math.max(0, Number(ms) || 0);
    const channel = new view.MessageChannel();
    channel.port1.onmessage = () => {
      if (view.performance.now() >= end) {
        channel.port1.close();
        resolve();
      } else {
        channel.port2.postMessage(null);
      }
    };
    channel.port2.postMessage(null);
  });
}

Object.assign(api, { describeControl, normalizeQuestion, pageDelay, SEMANTIC_FIELDS });
})(globalThis.InternshipApply ??= {});
