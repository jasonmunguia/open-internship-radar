import { readFileSync } from "node:fs";

import { APPLICATION_POLICY_PATH } from "./config.js";
import { assertEmailTrack } from "../shared/protocol.js";

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }

  Object.freeze(value);
  for (const nestedValue of Object.values(value)) {
    deepFreeze(nestedValue);
  }
  return value;
}

function answer(value) {
  return { value };
}

function options(values) {
  return { options: [...values] };
}

function optionalText(value) {
  return typeof value === "string" && value.trim() && value.length <= 2048
    && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

function copyOptional(target, source, mappings, wrapped = false) {
  for (const [from, to] of Object.entries(mappings)) {
    const value = optionalText(source?.[from]);
    if (value !== undefined) target[to] = wrapped ? answer(value) : value;
  }
}

function selectedEndDate(education, resume) {
  if (!resume || typeof resume !== "object" || Object.hasOwn(resume, "year")
    || ![2027, 2028].includes(resume.graduationYear)
    || !Array.isArray(education.application_end_date_variants)) return undefined;
  const dates = education.application_end_date_variants.filter(value => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)
      || Number(value.slice(0, 4)) !== resume.graduationYear) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  });
  return dates.length === 1 ? answer(dates[0]) : undefined;
}

const RECORDED_KINDS = new Set(["value", "options", "check"]);
const RECORDED_ID = /^[a-z][a-z0-9_]{0,63}$/;

// Recorded answers: the applicant's actual responses from recorded applications, keyed by id and
// carrying their own question-matching rules. Regexes stay as source strings here and are
// compiled in the content script. Entries that fail validation are dropped, never guessed.
function compileRecordedAnswers(policy) {
  const entries = policy?.recorded_answers?.entries;
  if (!Array.isArray(entries) || entries.length > 512) return undefined;
  const compiled = {};
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !RECORDED_ID.test(entry.id ?? "") || !RECORDED_KINDS.has(entry.kind)
      || Object.hasOwn(compiled, entry.id)) continue;
    const texts = list => Array.isArray(list) ? list.filter(item => typeof item === "string" && item.trim() && item.length <= 400) : [];
    const regexes = list => texts(list).filter(source => { try { new RegExp(source, "u"); return true; } catch { return false; } });
    const item = {
      kind: entry.kind,
      exact: texts(entry.exact),
      patterns: regexes(entry.patterns),
      guards: regexes(entry.guards),
      control: ["choice", "entry", "any"].includes(entry.control) ? entry.control : "any",
      scope: entry.scope === "employer" ? "employer" : "global"
    };
    if (item.scope === "employer") {
      if (typeof entry.employer !== "string" || !/^[a-z0-9.-]{2,80}$/.test(entry.employer)) continue;
      item.employer = entry.employer;
    }
    if (!item.exact.length && !item.patterns.length) continue;
    if (entry.kind === "options") {
      const options = texts(entry.options);
      if (!options.length) continue;
      item.options = options;
    } else if (entry.kind === "check") {
      if (typeof entry.answer !== "boolean") continue;
      item.value = entry.answer;
    } else {
      const value = optionalText(entry.answer);
      if (value === undefined) continue;
      item.value = value;
    }
    compiled[entry.id] = item;
  }
  return Object.keys(compiled).length ? compiled : undefined;
}

export function loadPolicy(path = APPLICATION_POLICY_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function compileIdentity(policy, track) {
  assertEmailTrack(track);

  const { identity } = policy;
  return deepFreeze({
    track,
    firstName: identity.first_name,
    lastName: identity.last_name,
    email: identity.emails[track]
  });
}

export function compileKnownAnswers(policy, track, jobContext = {}) {
  assertEmailTrack(track);

  const identity = compileIdentity(policy, track);
  const { mailing_address: address } = policy.identity;
  const education = policy.education;
  const disclosure = policy.disclosure_answer_policies;
  const contacts = policy.recruiting_contacts;
  const history = policy.company_and_legal_history;

  const compiled = {
    identity: { ...identity },
    address: {
      street: address.street,
      city: address.city,
      state: address.state,
      postalCode: address.postal_code,
      country: address.country
    },
    education: {
      institution: education.institution,
      aliases: [...education.aliases],
      startDate: education.start_date,
      degree: education.degree
    },
    major: {
      searchTerm: education.major_search_term,
      ...options(education.major_selection_order)
    },
    relocation: {
      ...answer(policy.mobility.willing_to_relocate),
      scope: policy.mobility.scope
    },
    compensation: {
      currency: policy.compensation.currency,
      rule: policy.compensation.salary_requirement_rule
    },
    recruitingContacts: {
      sms: answer(contacts.sms_about_application_and_future_opportunities),
      email: answer(contacts.emails_about_future_opportunities_and_company_news)
    },
    disclosures: {
      disability: answer(disclosure.disability),
      // A bare "No" matches no veteran option ("I am not a protected veteran"); spell it out.
      veteranStatus: disclosure.veteran_status === 'No'
        ? options(['I am not a protected veteran', 'I am not a veteran', 'I have never served in the military', 'Non-Veteran', 'No', '__negative__'])
        : answer(disclosure.veteran_status),
      // "Yes" last: it can only match a yes/no "Are you Hispanic/Latino?" question, never a race list.
      ethnicity: options([
        disclosure.ethnicity_preferred,
        disclosure.user_directed_fallback_when_hispanic_latino_unavailable,
        ...(/hispanic|latin/i.test(String(disclosure.ethnicity_preferred ?? '')) ? ['Yes'] : [])
      ].filter(Boolean))
    },
    companyHistory: {
      previouslyWorked: answer(history.previously_worked_for_employer_or_affiliate_or_as_contractor),
      relativesEmployed: answer(history.relatives_employed_by_employer_or_holding_pending_offers),
      restrictiveAgreement: answer(history.signed_non_compete_non_solicitation_confidentiality_or_similar_agreement),
      governmentEntityWork: answer(history.worked_for_or_with_government_entity_within_past_two_years)
    },
    attachments: structuredClone(policy.attachments),
    credentials: structuredClone(policy.credentials),
    submissionPreferences: {
      requestedEmailTracks: [track],
      initialFinalReviewRequired: policy.submission_preferences.initial_final_review_required
    },
    unresolved: [...policy.unresolved]
  };
  const recorded = compileRecordedAnswers(policy);
  if (recorded) compiled.recorded = recorded;
  copyOptional(compiled.identity, policy.identity, { full_name: "fullName", preferred_first_name: "preferredFirstName" });
  copyOptional(compiled.education, education, { gpa_text: "gpa" });
  const endDate = selectedEndDate(education, jobContext?.resume);
  if (endDate !== undefined) compiled.education.endDate = endDate;
  copyOptional(compiled.identity, policy.identity, { birthdate: "birthDate" });
  copyOptional(compiled.identity, policy.identity, { age_at_least_18: "ageAtLeast18" }, true);
  copyOptional(compiled.education, education, {
    full_time_enrolled_at_us_accredited_institution: "fullTimeEnrollment",
    enrolled_full_time_semester_after_internship: "postInternshipEnrollment",
    rising_class_status: "classStanding",
    anticipated_degree_post_graduation: "postGraduationDegree"
  }, true);
  copyOptional(compiled.disclosures, disclosure, { sex: "sex" }, true);
  copyOptional(compiled.companyHistory, history, { relatives_or_existing_friends_employed_or_contracted: "relativesOrFriends" }, true);
  for (const [key, source, mappings, wrapped] of [
    ["phone", policy.identity.phone, { number: "number", device_type: "deviceType", country_code: "countryCode", country: "country" }, false],
    ["profiles", policy.identity.profiles, { linkedin: "linkedin", github: "github", portfolio: "portfolio" }, false],
    ["workEligibility", policy.work_eligibility, { legally_authorized_to_work_in_united_states: "authorizedUS", requires_current_or_future_employment_sponsorship: "sponsorship" }, true],
    ["internshipAvailability", policy.internship_availability, { can_complete_10_to_12_weeks_between_may_and_august: "weeks10to12MayAugust", gpa_at_least_2_8: "gpaAtLeast2_8" }, true]
  ]) {
    const group = {};
    copyOptional(group, source, mappings, wrapped);
    if (Object.keys(group).length) compiled[key] = group;
  }
  // A dial code alone ("+1") matches every country that shares it (US, Canada, ...). Lead
  // with the country name so dropdowns pick the right entry; keep the code last.
  if (typeof compiled.phone?.countryCode === "string" && typeof compiled.phone?.country === "string") {
    const code = compiled.phone.countryCode.trim();
    const country = compiled.phone.country.trim();
    const short = country.replace(/\s+of America$/i, "");
    compiled.phone.countryCode = [...new Set([`${country} (${code})`, `${short} (${code})`, `${short} ${code}`, `${short}${code}`, country, short, code])];
  }
  if (Array.isArray(policy.languages) && policy.languages.length > 0 && policy.languages.length <= 32) {
    const seenLanguages = new Set();
    const fluency = [];
    let validLanguages = true;
    for (const item of policy.languages) {
      const language = optionalText(item?.language)?.trim();
      const value = optionalText(item?.fluent)?.trim();
      const normalized = language?.normalize("NFKC").toLowerCase();
      if (!language || language.length > 120 || !value || seenLanguages.has(normalized)) {
        validLanguages = false;
        break;
      }
      seenLanguages.add(normalized);
      fluency.push({ language, value });
    }
    if (validLanguages) compiled.languages = { fluency };
  }
  return deepFreeze(compiled);
}
