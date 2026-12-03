(function installEngine(api) {
"use strict";

const {
  contentFailure,
  controlKind,
  controlLabel,
  createNodeBinding,
  describeDomControl,
  findSafeAdvance,
  inspectFinalSubmit,
  isLikelyTrap,
  isVisibleControl,
  listControls,
  matchOption,
  matchRecordedAnswer,
  matchSemanticField,
  normalizeQuestion,
  pageInventory,
  resolveNodeBinding,
  fillWidget,
  widgetKind,
  widgetValue
} = api;

const dependencies = [
  contentFailure,
  controlKind,
  controlLabel,
  createNodeBinding,
  describeDomControl,
  findSafeAdvance,
  inspectFinalSubmit,
  isLikelyTrap,
  isVisibleControl,
  listControls,
  matchOption,
  matchRecordedAnswer,
  matchSemanticField,
  normalizeQuestion,
  pageInventory,
  resolveNodeBinding,
  fillWidget,
  widgetKind,
  widgetValue
];
if (dependencies.some(value => typeof value !== "function")) throw new Error("CONTENT_DEPENDENCY_MISSING");

const PREFERENCE_OPTION_KEYS = new Set(["major", "disclosures.ethnicity", "disclosures.veteranStatus"]);
const RESOLVABLE_RULE_KEYS = new Set(["compensation.rule"]);
const SUPPORTED_ENTRY_KINDS = new Set([
  "text", "email", "tel", "url", "number", "date", "month", "textarea", "password", "search"
]);
const UNSUPPORTED_WIDGET_KINDS = new Set(["listbox", "radiogroup", "select-multiple"]);

function compact(value, limit = 240) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function own(object, key) {
  return object !== null && typeof object === "object" && Object.prototype.hasOwnProperty.call(object, key);
}

function semanticValue(answers, key) {
  let value = answers;
  for (const part of key.split(".")) {
    if (!own(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

function scalar(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return value.trim() && value.length <= 8192 ? value : undefined;
  return undefined;
}

function validateResolved(plan) {
  if (!own(plan, "resolved") || plan.resolved === undefined) return;
  const resolved = plan.resolved;
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)
      || (Object.getPrototypeOf(resolved) !== Object.prototype && Object.getPrototypeOf(resolved) !== null)) {
    throw contentFailure("INVALID_RESOLVED_ANSWERS");
  }
  let entries;
  try { entries = Object.entries(resolved); } catch { throw contentFailure("INVALID_RESOLVED_ANSWERS"); }
  for (const [key, value] of entries) {
    if (!RESOLVABLE_RULE_KEYS.has(key) || scalar(value) === undefined) {
      throw contentFailure("INVALID_RESOLVED_ANSWERS");
    }
  }
}

function answersForPlan(plan) {
  const answers = plan?.answers && typeof plan.answers === "object" && !Array.isArray(plan.answers)
    ? plan.answers
    : {};
  const resume = plan?.resume;
  const hasPreparedResume = resume && typeof resume === "object"
    && /^[a-f\d]{64}$/.test(resume.sha256 ?? "")
    && Number.isSafeInteger(resume.sizeBytes) && resume.sizeBytes > 0
    && resume.pageCount === 1;
  return hasPreparedResume && !own(answers, "resume")
    ? Object.freeze({ ...answers, resume: Object.freeze({ available: true }) })
    : answers;
}

const NEGATIVE_OPTION = /^(?:no\b|none\b|i (?:have )?(?:never|not|do not|don t|am not|have not)\b|not applicable\b|n a$)/;

// Recorded entries carry the answer kind on themselves: a fixed value, an option
// preference list, or a checkbox state.
function recordedAnswer(plan, semanticKey) {
  const entry = semanticValue(plan?.answers, semanticKey);
  if (!entry || typeof entry !== "object") return null;
  if (entry.kind === "check") return typeof entry.value === "boolean" ? { kind: "check", value: entry.value } : null;
  if (entry.kind === "options") {
    const options = Array.isArray(entry.options) ? entry.options.map(scalar) : [];
    return options.length && options.every(value => typeof value === "string") ? { kind: "preferences", values: options } : null;
  }
  const value = scalar(entry.value);
  return value === undefined ? null : { kind: "value", value };
}

function resolvedAnswer(plan, semanticKey) {
  if (semanticKey.startsWith("recorded.")) return recordedAnswer(plan, semanticKey);
  if (RESOLVABLE_RULE_KEYS.has(semanticKey) && own(plan?.resolved, semanticKey)) {
    return { kind: "value", value: plan.resolved[semanticKey] };
  }
  if (RESOLVABLE_RULE_KEYS.has(semanticKey)) return null;
  const answer = semanticValue(plan?.answers, semanticKey);
  if (answer === undefined || answer === null) return null;
  if (semanticKey === "education.endDate") {
    const resume = plan?.resume;
    const value = typeof answer === "string" ? answer : answer?.value;
    if (!resume || typeof resume !== "object" || own(resume, "year")
      || ![2027, 2028].includes(resume.graduationYear) || resume.pageCount !== 1
      || !Number.isSafeInteger(resume.sizeBytes) || resume.sizeBytes <= 0
      || !/^[a-f\d]{64}$/.test(resume.sha256 ?? "")
      || typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)
      || Number(value.slice(0, 4)) !== resume.graduationYear) return null;
  }
  const direct = scalar(answer);
  if (direct !== undefined) return { kind: "value", value: direct };
  if (typeof answer !== "object" || Array.isArray(answer)) return null;
  if (own(answer, "value")) {
    const value = scalar(answer.value);
    return value === undefined ? null : { kind: "value", value };
  }
  if (Array.isArray(answer.options) && answer.options.length) {
    const options = answer.options.map(scalar);
    if (options.some(value => value === undefined)) return null;
    return PREFERENCE_OPTION_KEYS.has(semanticKey)
      ? { kind: "preferences", values: options }
      : options.length === 1 ? { kind: "value", value: options[0] } : null;
  }
  return null;
}

function eventFor(control, type) {
  const EventConstructor = control?.ownerDocument?.defaultView?.Event ?? globalThis.Event;
  return typeof EventConstructor === "function" ? new EventConstructor(type, { bubbles: true }) : { type, bubbles: true };
}

function setNative(control, property, value) {
  let prototype = control;
  while ((prototype = Object.getPrototypeOf(prototype))) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
    if (typeof descriptor?.set === "function") {
      descriptor.set.call(control, value);
      return;
    }
  }
  control[property] = value;
}

function dispatchChange(control) {
  control.dispatchEvent?.(eventFor(control, "input"));
  control.dispatchEvent?.(eventFor(control, "change"));
}

function optionText(option) {
  return compact(option?.label ?? option?.textContent ?? option?.text ?? option?.value);
}

// Preference lists may end with the sentinel "__negative__": accept the one option that
// reads as a refusal ("No", "I have never worked at Acme") when nothing matched exactly.
function chooseOption(labels, preferred) {
  const wanted = preferred.filter(value => value !== "__negative__");
  // "__shortest__" is resolved by the shared picker.
  const exact = wanted.length ? matchOption(labels, wanted) : null;
  if (exact !== null) return exact;
  // Same picker the dropdown widgets use: country aliases, academic terms, number ranges.
  if (wanted.length && typeof api.pickOption === "function") {
    const picked = api.pickOption(labels.map(text => ({ text })), wanted);
    if (picked) return picked.text;
  }
  if (!preferred.includes("__negative__")) return null;
  // "I don't wish to answer" declines the question; it is not its No.
  const decline = /\b(?:wish to (?:answer|disclose|self identify)|prefer not|decline|self describe|rather not|not to (?:say|answer|disclose))\b/;
  const negatives = labels.filter(label => NEGATIVE_OPTION.test(normalizeQuestion(label)) && !decline.test(normalizeQuestion(label)));
  return negatives.length === 1 ? negatives[0] : null;
}

function optionFor(control, preferred) {
  let options;
  try { options = [...(control?.options ?? [])]; } catch { return null; }
  const labels = options.map(optionText);
  if (labels.some(label => !label)) return null;
  const selected = chooseOption(labels, preferred);
  if (selected === null) return null;
  const normalizedSelected = normalizeQuestion(selected);
  if (labels.filter(label => normalizeQuestion(label) === normalizedSelected).length !== 1) return null;
  const matches = options.filter(option => optionText(option) === selected);
  return matches.length === 1 ? { option: matches[0], label: selected } : null;
}

function radioOption(control) {
  const ownLabel = (() => {
    try {
      return [...(control?.labels ?? [])]
        .map(label => compact(label?.innerText ?? label?.textContent))
        .filter(Boolean)
        .join(" ");
    } catch { return ""; }
  })();
  return ownLabel || compact(control?.getAttribute?.("aria-label"));
}

function booleanChoice(value) {
  if (typeof value === "boolean") return value;
  const normalized = normalizeQuestion(String(value));
  if (["yes", "true", "1"].includes(normalized)) return true;
  if (["no", "false", "0"].includes(normalized)) return false;
  return null;
}

function normalizedIdentityEmail(value) {
  return typeof value === "string" ? value.trim().normalize("NFKC").toLowerCase() : "";
}

function requiredControlValid(control, kind) {
  if (!control || control.getAttribute?.("aria-invalid") === "true" || control.validity?.valid === false) return false;
  const required = control.required === true || control.getAttribute?.("aria-required") === "true";
  if (!required) return true;
  if (kind === "checkbox" || kind === "radio") return control.checked === true;
  if (kind === "select-one") return control.selectedIndex >= 0 && String(control.value ?? "").trim() !== "";
  return String(control.value ?? "").trim() !== "";
}

async function readbackControl(controlOrGroup, expected) {
  if (Array.isArray(controlOrGroup)) {
    const checked = controlOrGroup.filter(control => control?.checked === true);
    const matches = checked.length === 1
      && normalizeQuestion(radioOption(checked[0])) === normalizeQuestion(String(expected));
    const valid = matches && checked.every(control => requiredControlValid(control, "radio"));
    return Object.freeze({ kind: "radio", matches, valid });
  }
  const control = controlOrGroup;
  const kind = controlKind(control);
  let matches;
  if (kind === "checkbox") {
    matches = control?.checked === booleanChoice(expected);
  } else if (kind === "select-one") {
    const option = control?.selectedIndex >= 0 ? control?.options?.[control.selectedIndex] : null;
    matches = optionText(option) === String(expected);
  } else {
    matches = String(control?.value ?? "") === String(expected);
    // Phone inputs reformat as you type ("2025550143" -> "(202) 555-0143"): same digits, same number.
    if (!matches && (kind === "tel" || /\bphone\b/i.test(`${control?.name ?? ""} ${control?.id ?? ""} ${control?.getAttribute?.("autocomplete") ?? ""}`))) {
      const digits = value => String(value ?? "").replace(/\D/g, "");
      const shown = digits(control?.value);
      const wanted = digits(expected);
      matches = wanted.length >= 7 && (shown === wanted || shown.endsWith(wanted) || wanted.endsWith(shown) && shown.length >= 7);
    }
  }
  return Object.freeze({ kind, matches, valid: matches && requiredControlValid(control, kind) });
}

function groupRoot(controlOrGroup) {
  const controls = Array.isArray(controlOrGroup) ? controlOrGroup : [controlOrGroup];
  const roots = [...new Set(controls.map(control => control?.ownerDocument).filter(Boolean))];
  if (roots.length !== 1) throw contentFailure("NODE_BINDING_FAILED");
  return { controls, root: roots[0] };
}

function bindControls(controlOrGroup, context) {
  const { controls, root } = groupRoot(controlOrGroup);
  return Object.freeze({
    controls: Object.freeze([...controls]),
    descriptors: Object.freeze(controls.map(control => JSON.stringify(describeDomControl(control)))),
    bindings: Object.freeze(controls.map(control => createNodeBinding(control, root))),
    context,
    root
  });
}

function resolveControls(bound) {
  const controls = bound.bindings.map(binding => resolveNodeBinding(bound.root, binding));
  for (const [index, control] of controls.entries()) {
    if (control !== bound.controls[index] || !isVisibleControl(control, bound.root)
      || isLikelyTrap(control)
      || JSON.stringify(describeDomControl(control)) !== bound.descriptors[index]) {
      throw contentFailure("STALE_NODE_BINDING");
    }
  }
  if (bound.context && bound.context.semanticKey !== undefined) {
    const descriptor = groupDescriptor(controls.length === 1 ? controls[0] : controls);
    // Re-match exactly the way the scan matched: radio groups on their question alone.
    const matchDescriptor = typeof bound.context.matchLabel === "string" && bound.context.matchLabel
      ? describeDomControl(controls[0], bound.context.matchLabel) : descriptor;
    const rematch = bound.context.engineKey === true ? bound.context.semanticKey
      : (matchSemanticField(matchDescriptor, bound.context.answers)
        ?? matchRecordedAnswer(matchDescriptor, bound.context.answers, employerContext(bound.root)));
    if (JSON.stringify(descriptor) !== bound.context.descriptor || rematch !== bound.context.semanticKey) {
      throw contentFailure("STALE_NODE_BINDING");
    }
  }
  return controls;
}

async function settle(root) {
  await Promise.resolve();
  const schedule = root?.defaultView?.setTimeout ?? globalThis.setTimeout;
  if (typeof api.pageDelay === "function") {
    await api.pageDelay(root, 0);
  } else if (typeof schedule === "function") {
    await new Promise(resolve => schedule(resolve, 0));
  } else {
    await Promise.resolve();
  }
  await Promise.resolve();
}

// The other boxes of a checkbox group: Workday wraps them in a "...CheckboxGroup" container.
function checkboxGroupMembers(control) {
  const group = control?.closest?.("[data-automation-id$='CheckboxGroup'], fieldset, [role='group'], .application-question");
  if (!group) return [];
  return [...group.querySelectorAll("input[type='checkbox']")];
}

async function stableReadback(bound, expected, grouped) {
  await settle(bound.root);
  const firstControls = resolveControls(bound);
  const first = await readbackControl(grouped ? firstControls : firstControls[0], expected);
  await settle(bound.root);
  const secondControls = resolveControls(bound);
  const second = await readbackControl(grouped ? secondControls : secondControls[0], expected);
  return first.matches && first.valid && second.matches && second.valid;
}

function writeFailure(controlOrGroup, reason) {
  return Object.freeze({
    kind: Array.isArray(controlOrGroup) ? "radio" : controlKind(controlOrGroup),
    written: false,
    verified: false,
    reason
  });
}

// Workday splits a date into MM / DD / YYYY boxes (ids ending dateSectionMonth-input etc.).
// A date answer ("2028-06", "2028-06-12", "06/12/2028") is written one segment per box;
// a missing day defaults to the 1st.
// A free-text date question that names its own format ("please enter in this format MM/YYYY")
// gets the date in that format, not the bank's ISO form.
function labelFormattedDate(label, value) {
  if (typeof value !== "string") return value;
  const match = value.trim().match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
  if (!match) return value;
  const text = String(label ?? "").toUpperCase();
  const [, year, month, day] = match;
  const mm = String(Number(month)).padStart(2, "0");
  const dd = String(Number(day ?? 1)).padStart(2, "0");
  if (/\bMM\s*\/\s*DD\s*\/\s*YYYY\b/.test(text)) return `${mm}/${dd}/${year}`;
  if (/\bMM\s*\/\s*YYYY\b/.test(text)) return `${mm}/${year}`;
  if (/\bMM\s*\/\s*YY\b/.test(text)) return `${mm}/${year.slice(2)}`;
  return value;
}

function dateSegmentValue(control, value) {
  if (typeof value !== "string") return value;
  const id = String(control?.id ?? "") + " " + String(control?.getAttribute?.("data-automation-id") ?? "");
  const segment = /dateSectionMonth/i.test(id) ? "month" : /dateSectionDay/i.test(id) ? "day" : /dateSectionYear/i.test(id) ? "year" : null;
  if (!segment) return value;
  let match = value.trim().match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
  let parts = match ? { year: match[1], month: match[2], day: match[3] } : null;
  if (!parts) {
    match = value.trim().match(/^(\d{1,2})\/(?:(\d{1,2})\/)?(\d{4})$/);
    parts = match ? { month: match[1], day: match[2], year: match[3] } : null;
  }
  if (!parts) return value;
  if (segment === "year") return parts.year;
  if (segment === "month") return String(Number(parts.month)).padStart(2, "0");
  return String(Number(parts.day ?? 1)).padStart(2, "0");
}

// A field showing "Example University" already holds "Example University (EU)": same value
// once a trailing abbreviation and punctuation are set aside.
// Resume-section fields (location, role description) must match character for character:
// Workday's own resume parser pre-fills them as "San Carlos CA" and as bullets with the
// first "•" lost and mid-sentence line breaks, which a loose comparison would accept.
function exactShownValue(shown, answer) {
  const plain = value => String(value ?? "").replace(/\r\n?/g, "\n").trim();
  return plain(shown) !== "" && plain(shown) === plain(answer);
}

function sameShownValue(shown, answer) {
  const plain = value => normalizeQuestion(String(value ?? "").replace(/\s*\([^)]{1,12}\)\s*$/, ""));
  const current = plain(shown);
  return current !== "" && current === plain(answer);
}

async function fillControl(controlOrGroup, answer, context) {
  try {
    const assertActive = typeof context?.assertActive === "function" ? context.assertActive : () => {};
    assertActive();
    const grouped = Array.isArray(controlOrGroup);
    // A text field that already shows its answer is done. Checked before binding: typeahead
    // boxes (Workday's school field) re-render under any touch and would read as stale.
    if (!grouped && typeof answer === "string" && answer.trim()
        && ["text", "textarea", "search", "email", "tel", "url"].includes(controlKind(controlOrGroup))
        && !widgetKind(controlOrGroup) && context?.semanticKey !== "identity.email"
        && controlOrGroup.getAttribute?.("aria-invalid") !== "true"
        && (context?.exact === true ? exactShownValue(controlOrGroup.value, answer) : sameShownValue(controlOrGroup.value, answer))) {
      return Object.freeze({ kind: controlKind(controlOrGroup), written: false, verified: true });
    }
    const bound = bindControls(controlOrGroup, context);
    const live = resolveControls(bound);
    if (grouped) {
      const labels = live.map(radioOption);
      const desired = chooseOption(labels, Array.isArray(answer) ? answer : [String(answer)]);
      if (desired === null) return writeFailure(controlOrGroup, "ambiguous-option");
      const targetIndex = live.findIndex(control => radioOption(control) === desired);
      if (targetIndex < 0) return writeFailure(controlOrGroup, "ambiguous-option");
      const target = live[targetIndex];
      if (target.checked !== true && typeof target.click === "function") {
        // A real click is what React-driven radios (Workday) listen for; it also unchecks the rest.
        assertActive();
        target.click();
        await settle(bound.root);
      }
      live.forEach((control, index) => {
        assertActive();
        resolveControls(bound);
        const desiredState = index === targetIndex;
        if (control.checked === desiredState) return;
        setNative(control, "checked", desiredState);
        dispatchChange(control);
        resolveControls(bound);
      });
      const verified = await stableReadback(bound, desired, true);
      return Object.freeze({ kind: "radio", written: true, verified, reason: verified ? undefined : "readback-failed" });
    }

    const control = live[0];
    const kind = controlKind(control);
    if (widgetKind(control)) {
      // Custom widgets drive themselves and report their own readback.
      const result = await fillWidget(control, answer, { root: bound.root, assertActive });
      assertActive();
      resolveControls(bound);
      return Object.freeze({ kind, written: result.written === true, verified: result.verified === true, reason: result.verified ? undefined : (result.reason ?? "readback-failed") });
    }
    if (kind === "file" || UNSUPPORTED_WIDGET_KINDS.has(kind)) return writeFailure(controlOrGroup, "unsupported-control");
    if (kind === "select-one") {
      const preferred = Array.isArray(answer) ? answer.map(String) : [String(answer)];
      const selected = optionFor(control, preferred);
      if (!selected || selected.option.disabled === true) return writeFailure(controlOrGroup, "ambiguous-option");
      assertActive();
      resolveControls(bound);
      setNative(control, "value", selected.option.value);
      dispatchChange(control);
      resolveControls(bound);
      const verified = await stableReadback(bound, selected.label, false);
      return Object.freeze({ kind, written: true, verified, reason: verified ? undefined : "readback-failed" });
    }
    if (kind === "checkbox" && context?.directCheck === true && typeof answer === "boolean") {
      // A recorded checkbox state (consent, "I currently work here") is set as-is.
      assertActive();
      resolveControls(bound);
      if (control.checked !== answer) {
        if (typeof control.click === "function") control.click();
        else { setNative(control, "checked", answer); dispatchChange(control); }
        await settle(bound.root);
        if (resolveControls(bound)[0]?.checked !== answer) { setNative(control, "checked", answer); dispatchChange(control); }
      }
      resolveControls(bound);
      await settle(bound.root);
      const after = resolveControls(bound)[0];
      // An intentionally unchecked box in a required group is not a validity failure.
      const verified = after?.checked === answer && (answer === false || requiredControlValid(after, "checkbox"));
      return Object.freeze({ kind, written: true, verified, reason: verified ? undefined : "readback-failed" });
    }
    if (kind === "checkbox") {
      const answerPolarity = booleanChoice(answer);
      // A checkbox represents its own option, not necessarily the question's Yes.
      const labels = [radioOption(control), control.getAttribute?.("aria-label")].filter(Boolean);
      const polarities = labels.map(label => {
        const option = normalizeQuestion(label);
        const tokens = option.match(/\b(?:yes|no)\b/g) ?? [];
        return tokens.length === 1 && /(?:^| )(?:yes|no)$/.test(option) ? tokens[0] : null;
      });
      // A checkbox group that offers its own "none" option (Adobe: Employee / Intern / ... /
      // "I have not worked for Adobe in the past"): a non-negative box is ticked only on an
      // explicit Yes, whatever the per-box answer resolved to.
      const ownNegative = labels.some(text => NEGATIVE_OPTION.test(normalizeQuestion(text)));
      const negativeSibling = !ownNegative && checkboxGroupMembers(control)
        .some(other => other !== control && NEGATIVE_OPTION.test(normalizeQuestion(radioOption(other) ?? "")));
      // An option-list answer to a checkbox group ("Degree Type": Undergraduate/Bachelors,
      // Master's, ...; "How did you hear": LinkedIn, Glassdoor, ...): tick the one box the
      // answer picks among the group's options, leave the others alone.
      const members = checkboxGroupMembers(control);
      const optionAnswer = answerPolarity === null && (typeof answer === "string" || Array.isArray(answer));
      let desired;
      const preferredList = optionAnswer ? (Array.isArray(answer) ? answer : [answer]).map(String) : [];
      const picked = optionAnswer && members.length > 1 && !preferredList.includes("__all__") && typeof api.pickOption === "function"
        ? api.pickOption(members.map(member => ({ text: radioOption(member) ?? "" })).filter(item => item.text), preferredList)
        : null;
      if (optionAnswer && members.length > 1 && preferredList.includes("__all__") && !negativeSibling && !ownNegative) {
        // "__all__": every option applies ("Please indicate all of the locations": open to any).
        desired = true;
      } else if (picked) {
        desired = normalizeQuestion(picked.text) === normalizeQuestion(radioOption(control) ?? "");
      } else if (optionAnswer && members.length > 1 && !negativeSibling && !ownNegative) {
        return writeFailure(controlOrGroup, "ambiguous-option");
      } else if (negativeSibling && polarities.includes(null)) {
        desired = answerPolarity === true;
      } else if (answerPolarity === false && polarities.includes(null)) {
        // A "No" answer to a checkbox-grid question (Adobe: Employee / Intern / ... / "I have not
        // worked for Adobe in the past"): tick only the option that itself says no/none/never.
        desired = labels.some(text => NEGATIVE_OPTION.test(normalizeQuestion(text)));
      } else {
        if (answerPolarity === null || !polarities.length || polarities.includes(null)
          || new Set(polarities).size !== 1) return writeFailure(controlOrGroup, "ambiguous-option");
        desired = answerPolarity === (polarities[0] === "yes");
      }
      assertActive();
      resolveControls(bound);
      if (control.checked !== desired) {
        if (typeof control.click === "function") control.click();
        if (control.checked !== desired) { setNative(control, "checked", desired); dispatchChange(control); }
      }
      resolveControls(bound);
      await settle(bound.root);
      const after = resolveControls(bound)[0];
      // A box left unticked on purpose in a required group is not a validity failure.
      const verified = desired === false ? after?.checked === false
        : await stableReadback(bound, desired, false);
      return Object.freeze({ kind, written: true, verified, reason: verified ? undefined : "readback-failed" });
    }
    if (!SUPPORTED_ENTRY_KINDS.has(kind)) return writeFailure(controlOrGroup, "unsupported-control");
    // A preference list typed into a plain text box uses its first, canonical entry.
    if (Array.isArray(answer)) {
      const canonical = String(context?.semanticKey ?? "").startsWith("recorded.") ? answer.find(value => !String(value).startsWith("__")) : undefined;
      if (typeof canonical !== "string" || !canonical.trim()) return writeFailure(controlOrGroup, "unresolved-answer");
      answer = canonical;
    }
    const assertIdentityEmail = () => {
      if (context?.semanticKey !== "identity.email") return;
      const currentEmail = normalizedIdentityEmail(control?.value);
      const selectedEmail = normalizedIdentityEmail(String(answer));
      if (currentEmail && currentEmail !== selectedEmail) throw contentFailure("IDENTITY_CONTEXT_CHANGED");
    };
    assertIdentityEmail();
    assertActive();
    resolveControls(bound);
    // Already holding the answer: re-typing makes typeahead fields (Workday's school box)
    // re-render and lose the binding, so verify instead of writing.
    // (A field the site flags invalid is re-typed even if it looks right: its form state is empty.)
    if (String(control.value ?? "").trim() === String(answer).trim() && control.getAttribute?.("aria-invalid") !== "true") {
      const verified = await stableReadback(bound, answer, false);
      return Object.freeze({ kind, written: false, verified, reason: verified ? undefined : "readback-failed" });
    }
    // Typed the way a person does: focus, set, input/change, then leave the field. Workday
    // text areas commit their value to the form only on blur.
    control.focus?.();
    control.dispatchEvent?.(eventFor(control, "focus"));
    setNative(control, "value", String(answer));
    dispatchChange(control);
    control.dispatchEvent?.(eventFor(control, "blur"));
    control.dispatchEvent?.(eventFor(control, "focusout"));
    control.blur?.();
    assertIdentityEmail();
    resolveControls(bound);
    const verified = await stableReadback(bound, answer, false);
    assertIdentityEmail();
    return Object.freeze({ kind, written: true, verified, reason: verified ? undefined : "readback-failed" });
  } catch (error) {
    if (["PAGE_BINDING_LOST", "IDENTITY_CONTEXT_CHANGED"].includes(error?.code)) throw error;
    const stale = ["STALE_DOCUMENT_BINDING", "STALE_NODE_BINDING", "INVALID_NODE_BINDING"].includes(error?.code);
    // Lever re-renders a question block after a change, replacing the node just written. Find
    // the control again by its name/id and accept the write if the fresh node shows the answer.
    if (stale) {
      const fresh = requeryControl(controlOrGroup);
      if (fresh) {
        const readback = await readbackControl(fresh, Array.isArray(fresh) ? radioChoiceFor(fresh, answer) : (Array.isArray(answer) ? answer[0] : answer));
        if (readback.matches) return Object.freeze({ kind: Array.isArray(fresh) ? "radio" : controlKind(fresh), written: true, verified: true });
      }
    }
    return writeFailure(controlOrGroup, stale ? "stale-control" : "write-failed");
  }
}

function requeryControl(controlOrGroup) {
  const first = Array.isArray(controlOrGroup) ? controlOrGroup[0] : controlOrGroup;
  const root = first?.ownerDocument;
  if (!root) return null;
  try {
    if (Array.isArray(controlOrGroup)) {
      const name = first?.name;
      if (!name) return null;
      const group = [...root.querySelectorAll(`input[name="${CSS.escape(name)}"]`)];
      return group.length ? group : null;
    }
    if (first?.id) return root.getElementById(first.id);
    if (first?.name) return root.querySelector(`[name="${CSS.escape(first.name)}"]`);
  } catch { /* unusual names */ }
  return null;
}

function radioChoiceFor(group, answer) {
  const labels = group.map(radioOption);
  return chooseOption(labels, Array.isArray(answer) ? answer : [String(answer)]) ?? String(answer);
}

function groupControls(controls) {
  const groups = [];
  const radios = new Map();
  const objectIds = new WeakMap();
  let nextObjectId = 1;
  const objectId = value => {
    if (!value || (typeof value !== "object" && typeof value !== "function")) return "none";
    if (!objectIds.has(value)) objectIds.set(value, nextObjectId++);
    return String(objectIds.get(value));
  };
  for (const control of controls) {
    if (controlKind(control) !== "radio") {
      groups.push(control);
      continue;
    }
    const name = compact(control?.name);
    if (!name) {
      groups.push([control]);
      continue;
    }
    const fieldset = control?.closest?.("fieldset");
    const form = control?.form ?? control?.closest?.("form");
    const key = [name, objectId(form), objectId(fieldset)].join("\u0000");
    if (!radios.has(key)) {
      const group = [];
      radios.set(key, group);
      groups.push(group);
    }
    radios.get(key).push(control);
  }
  return groups;
}

function groupDescriptor(group) {
  return describeDomControl(Array.isArray(group) ? group[0] : group);
}

function groupLabel(group) {
  return controlLabel(Array.isArray(group) ? group[0] : group);
}

// Workday marks required popup selects only in text: a "*" after the question label, or
// "Required" in the button's accessible name ("Language Select One Required").
function markedRequired(control) {
  // Only real input controls: the chip list inside a search prompt (selectedItemList) is
  // part of that prompt, not a question of its own.
  const tag = String(control?.tagName ?? "").toUpperCase();
  if (!["BUTTON", "INPUT", "SELECT", "TEXTAREA"].includes(tag)) return false;
  if (/\brequired\b/i.test(String(control?.getAttribute?.("aria-label") ?? ""))) return true;
  const field = control?.closest?.("[data-automation-id^='formField']");
  const label = field?.querySelector?.("label, legend");
  if (/\*\s*$/.test(String(label?.innerText ?? label?.textContent ?? "").trim())) return true;
  // Ashby marks a required question with a "_required_" class on its label (no "*", no
  // required attribute): the control's own label, or the heading label of its fieldset.
  const requiredClass = node => /(?:^|[\s_-])required(?:[\s_-]|$)/i.test(String(node?.getAttribute?.("class") ?? ""));
  let labels = [];
  try { labels = [...(control?.labels ?? [])]; } catch { labels = []; }
  if (labels.some(requiredClass)) return true;
  return requiredClass(typeof api.fieldsetHeading === "function" ? api.fieldsetHeading(control) : null);
}

function groupRequired(group) {
  const controls = Array.isArray(group) ? group : [group];
  return controls.some(control => control?.required === true || control?.getAttribute?.("aria-required") === "true"
    || markedRequired(control));
}

function attachmentDescriptor(control, semanticKey, root, { hiddenUpload = false } = {}) {
  const descriptor = describeDomControl(control);
  const binding = createNodeBinding(control, root, { hiddenUpload });
  // A hidden input has no accessible name of its own; its kind was decided from the upload
  // area around it, so it carries that decision as its label.
  const hiddenLabel = semanticKey === "resume" ? "Upload resume" : "Upload transcript";
  return Object.freeze({
    semanticKey,
    controlType: "file",
    ...(hiddenUpload ? { hiddenUpload: true } : {}),
    label: hiddenUpload ? hiddenLabel : controlLabel(control),
    ariaLabel: hiddenUpload ? "" : descriptor.ariaLabel,
    question: hiddenUpload ? hiddenLabel : descriptor.question,
    name: descriptor.name,
    id: descriptor.id,
    accept: compact(control?.accept ?? control?.getAttribute?.("accept"), 120),
    multiple: control?.multiple === true || control?.getAttribute?.("multiple") !== null,
    required: groupRequired(control),
    binding: Object.freeze(binding)
  });
}

const UPLOAD_BUTTON = /\b(?:select files?|attach|upload|browse|choose files?|drop file)\b/i;

// ATSs hide the real <input type=file> behind a styled button; CDP can still set its files.
function hiddenFileInputs(root, exclude) {
  let inputs;
  try { inputs = [...root.querySelectorAll("input[type='file']")]; } catch { return []; }
  return inputs.filter(input => {
    if (input.disabled === true || (exclude && exclude.has?.(input)) || isVisibleControl(input, root)) return false;
    // Start from the parent: the input's own automation id ("file-upload-input-ref") would
    // otherwise match and the wrapper would be the input itself, which has no button.
    const wrapper = input.parentElement?.closest?.("[data-automation-id*='pload'], [data-automation-id*='file'], [data-automation-id*='File'], [role='group'], form, div");
    if (!wrapper) return false;
    const actionable = [...wrapper.querySelectorAll("button, label, [role='button']")]
      .filter(node => isVisibleControl(node, root) && UPLOAD_BUTTON.test(compact(node.innerText ?? node.textContent ?? node.getAttribute?.("aria-label"), 200)));
    return actionable.length > 0;
  });
}

function fileKeyFromIdentity(input, answers) {
  const identity = `${compact(input?.id)} ${compact(input?.name)}`.toLowerCase();
  if (/\b(?:resume|cv)\b/.test(identity.replace(/[_-]/g, " ")) && semanticValue(answers, "resume")) return "resume";
  if (/\btranscript\b/.test(identity.replace(/[_-]/g, " ")) && semanticValue(answers, "attachments.transcript")) return "attachments.transcript";
  return null;
}

function uploadArea(input) {
  return input.parentElement?.closest?.("[data-automation-id*='FileUpload'], [data-automation-id*='fileUpload'], [data-automation-id*='attachments'], [role='group']")
    ?? input.parentElement?.closest?.("[data-automation-id*='pload'], [data-automation-id*='file'], [data-automation-id*='File']");
}

// The file names the resume tool produces: standing variants (PM.pdf, BA_27.pdf, GTM_p.pdf,
// PM_ps27.pdf ...) and tailored copies (<First>_<Last>_<Company>_<Role>_Resume.pdf, and the
// older <First>_<Last>_Resume.pdf). A listed one that is not this run's file is stale.
const RESUME_VARIANT_FILE = /^(?:(?:PM|BA|GTM)(?:_[a-z0-9]+)?|[A-Za-z]+_[A-Za-z]+(?:_[A-Za-z0-9._-]+)?_Resume)\.pdf$/i;
// Never this run's own file: only another resume-tool file listed on the form is removed.
function isStaleResumeFile(name, expectedName) {
  return typeof name === "string" && name !== expectedName && RESUME_VARIANT_FILE.test(name);
}

function removeListedFile(input, name) {
  const wanted = typeof name === "function" ? name : candidate => candidate === name;
  const area = uploadArea(input);
  if (!area) return false;
  let items;
  try { items = [...area.querySelectorAll("[data-automation-id='file-upload-item']")]; } catch { return false; }
  let removed = false;
  for (const item of items) {
    const label = item.querySelector?.("[data-automation-id$='name']");
    if (!wanted(compact(label?.innerText ?? label?.textContent, 300))) continue;
    const remove = item.querySelector?.("[data-automation-id='delete-file']");
    if (!remove) continue;
    remove.click?.();
    removed = true;
  }
  return removed;
}

function uploadAreaListsFile(input, name) {
  const area = input.parentElement?.closest?.("[data-automation-id*='FileUpload'], [data-automation-id*='fileUpload'], [data-automation-id*='attachments'], [role='group']")
    ?? input.parentElement?.closest?.("[data-automation-id*='pload'], [data-automation-id*='file'], [data-automation-id*='File']");
  if (!area) return false;
  let names;
  try { names = [...area.querySelectorAll("[data-automation-id$='name'], [data-automation-id*='file-name'], [data-automation-id*='fileName']")]; } catch { return false; }
  return names.some(node => compact(node?.innerText ?? node?.textContent, 300) === name);
}

function hiddenFileSemanticKey(input, root) {
  const wrapper = input.parentElement?.closest?.("[data-automation-id*='pload'], [data-automation-id*='file'], [data-automation-id*='File'], [role='group'], form, div");
  const signal = normalizeQuestion(`${compact(wrapper?.innerText ?? wrapper?.textContent, 300)} ${compact(input.getAttribute?.("aria-label"))} ${compact(wrapper?.getAttribute?.("aria-labelledby") ? root.getElementById?.(wrapper.getAttribute("aria-labelledby"))?.textContent : "")}`);
  if (/\btranscript\b/.test(signal)) return "attachments.transcript";
  if (/\b(?:resume|cv|curriculum vitae|upload a file|drop file|select files?)\b/.test(signal)) return "resume";
  return null;
}

function validationMessages(root) {
  let nodes;
  try {
    if (typeof root?.querySelectorAll !== "function") throw contentFailure("VALIDATION_SCAN_FAILED");
    nodes = [...root.querySelectorAll("[aria-invalid=\"true\"], [role=\"alert\"], .error, .validation-error")];
  } catch (error) {
    if (error?.code === "VALIDATION_SCAN_FAILED") throw error;
    throw contentFailure("VALIDATION_SCAN_FAILED");
  }
  // Live regions also announce good news ("GTM.pdf successfully uploaded"); an alert that
  // reports success and names no problem is not a validation error.
  const SUCCESS = /\b(?:successfully|uploaded|saved|added|complete[d]?)\b/i;
  const PROBLEM = /\b(?:error|errors|required|invalid|failed|must|cannot|can't|please (?:enter|select|fix|correct))\b/i;
  return nodes
    .filter(node => {
      if (String(node?.getAttribute?.("role") ?? "") !== "alert" || node?.getAttribute?.("aria-invalid") === "true") return true;
      const text = compact(node?.innerText ?? node?.textContent, 400);
      return !(SUCCESS.test(text) && !PROBLEM.test(text));
    })
    .slice(0, 20).map(node => Object.freeze({
      message: "Validation error",
      hidden: !isVisibleControl(node, root)
    }));
}

function scanPage(root = globalThis.document) {
  return pageInventory(root);
}

// A Yes/No button pair (Ashby "input-yesno"): a container holding buttons with
// data-option="yes" and data-option="no".
function yesNoContainerOf(node) {
  const container = node?.closest?.("[class*='yesno']");
  return container && container.querySelector?.("button[data-option='yes']") && container.querySelector?.("button[data-option='no']") ? container : null;
}

function yesNoContainers(root) {
  let nodes;
  try { nodes = [...root.querySelectorAll("[class*='yesno']")]; } catch { return []; }
  return nodes.filter(node => node.querySelector?.(":scope > button[data-option='yes']") && node.querySelector?.(":scope > button[data-option='no']"));
}

// Where employer-scoped answers look for the employer: the host, plus the board a hosted form
// names (Greenhouse embed "?for=coinbase"; Lever/Ashby "/palantir/..."). Coinbase's recorded
// "Referral" was skipped on job-boards.greenhouse.io and the generic how-heard won (2026-10-02).
function employerContext(root) {
  const location = root?.location ?? root?.defaultView?.location;
  const host = String(location?.hostname ?? "");
  let board = "";
  try { board = new URL(String(location?.href ?? "")).searchParams.get("for") ?? ""; } catch { board = ""; }
  const segment = String(location?.pathname ?? "").split("/").filter(Boolean)[0] ?? "";
  return [host, board, /greenhouse|lever|ashby/i.test(host) ? segment : ""].filter(Boolean).join(" ").toLowerCase();
}

async function scanAndFill(plan = {}, root = globalThis.document, options = {}) {
  validateResolved(plan);
  const assertActive = typeof options?.assertActive === "function" ? options.assertActive : () => {};
  assertActive();
  const answers = answersForPlan(plan);
  const matchingPlan = answers === plan?.answers ? plan : { ...(plan ?? {}), answers };
  const exclude = options?.exclude;
  const groups = groupControls(listControls(root).filter(control => !(exclude && typeof exclude.has === "function" && exclude.has(control))
    && !yesNoContainerOf(control)));
  const mappings = [];
  const residualRequired = [];
  const attachments = [];
  const verifiedKeys = [];
  let matched = 0;
  let filled = 0;
  let verified = 0;

  for (const group of groups) {
    assertActive();
    // A radio group is matched on its question alone ("What degree are you currently pursuing?"),
    // not "question + first option"; option labels are read when choosing.
    const groupQuestionText = Array.isArray(group) && group.length > 1 && typeof api.radioGroupQuestion === "function"
      ? api.radioGroupQuestion(group[0]) : "";
    const descriptor = groupDescriptor(group);
    const matchDescriptor = groupQuestionText ? describeDomControl(group[0], groupQuestionText) : descriptor;
    const label = groupLabel(group);
    const kind = Array.isArray(group) ? "radio" : controlKind(group);
    const required = groupRequired(group);
    if (UNSUPPORTED_WIDGET_KINDS.has(kind)) {
      if (required) residualRequired.push(Object.freeze({ label, kind, reason: "unsupported-control" }));
      continue;
    }
    const semanticKey = matchSemanticField(matchDescriptor, answers) ?? matchRecordedAnswer(matchDescriptor, answers, employerContext(root))
      ?? (kind === "file" ? fileKeyFromIdentity(group, answers) : null);
    // A bare "Date" / "Signature date" field (Lever disclosure forms) takes today's date.
    if (!semanticKey && /^(?:today s date|date|signature date|date signed)(?: mm dd yyyy| mm dd yy| yyyy mm dd)?$/.test(normalizeQuestion(descriptor.question ?? label ?? ""))
        && !Array.isArray(group) && ["text", "date"].includes(kind)) {
      const now = new Date();
      const today = kind === "date"
        ? now.toISOString().slice(0, 10)
        : `${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")}/${now.getFullYear()}`;
      matched += 1;
      mappings.push(Object.freeze({ label, kind, semanticKey: "signature.date" }));
      const dated = await fillControl(group, today, { answers, semanticKey: "signature.date", descriptor: JSON.stringify(descriptor), assertActive, engineKey: true });
      if (dated.written || dated.verified) filled += 1;
      if (dated.verified) { verified += 1; verifiedKeys.push("signature.date"); }
      else if (required) residualRequired.push(Object.freeze({ label, kind, reason: dated.reason ?? "readback-failed" }));
      continue;
    }
    // "If you selected Other, please specify" is required only when Other was chosen, and no
    // bank answer fits it (Samsara: the how-heard list once typed "Recruiter" into it).
    if (/^if you (?:selected|chose|answered|picked) ['"]?other\b/.test(normalizeQuestion(descriptor.question ?? label ?? ""))) continue;
    // A box of a checkbox group that offers its own "none" option (Adobe: Employee / Intern / ...
    // / "I have not worked for Adobe in the past") needs no answer: unticked is its default, and
    // the group's requirement is met by whichever box the bank does answer.
    if (!semanticKey && kind === "checkbox" && !Array.isArray(group) && !group.checked
      && !NEGATIVE_OPTION.test(normalizeQuestion(radioOption(group) ?? ""))
      && checkboxGroupMembers(group).some(other => other !== group && NEGATIVE_OPTION.test(normalizeQuestion(radioOption(other) ?? "")))) continue;
    if (!semanticKey) {
      if (required) {
        const options = Array.isArray(group) ? group.map(radioOption).filter(Boolean) : [...(descriptor.options ?? [])];
        residualRequired.push(Object.freeze({ label, kind, reason: "unmapped-required", question: compact(matchDescriptor.question, 500), options: Object.freeze(options.slice(0, 60)) }));
      }
      continue;
    }
    matched += 1;
    mappings.push(Object.freeze({ label, kind, semanticKey }));

    if (!Array.isArray(group) && kind === "file") {
      // Greenhouse's resume input is labelled only by its "Attach" button: identify it by id
      // and handle it like a site-styled upload (operable, classified on the content side).
      // A label that does not itself say "upload/attach <document>" (Ashby: "Resume"; Greenhouse:
      // "Attach") carries no affirmative intent for the attachment classifier.
      const vague = !/\b(?:upload|attach)\b.*\b(?:resume|cv|curriculum vitae|transcript)\b/i.test(label);
      attachments.push(attachmentDescriptor(group, semanticKey, root, { hiddenUpload: vague }));
      continue;
    }

    const resolved = resolvedAnswer(matchingPlan, semanticKey);
    if (!resolved) {
      if (required) residualRequired.push(Object.freeze({ label, kind, reason: "unresolved-answer" }));
      continue;
    }
    const value = labelFormattedDate(label, dateSegmentValue(Array.isArray(group) ? group[0] : group, resolved.kind === "preferences" ? resolved.values : resolved.value));
    const result = await fillControl(group, value, {
      answers, semanticKey, descriptor: JSON.stringify(descriptor), assertActive, directCheck: resolved.kind === "check",
      ...(groupQuestionText ? { matchLabel: groupQuestionText } : {})
    });
    assertActive();
    // A field that already held the right value is satisfied without a write.
    if (result.written || result.verified) filled += 1;
    if (result.verified) {
      verified += 1;
      verifiedKeys.push(semanticKey);
    } else if (required) {
      residualRequired.push(Object.freeze({
        label,
        kind,
        reason: result.reason ?? (result.written ? "readback-failed" : "write-failed")
      }));
    }
  }

  // Ashby Yes/No questions: two buttons (data-option yes/no, aria-pressed) over a hidden
  // checkbox, titled by the field entry's label. Answered by pressing the button.
  for (const container of yesNoContainers(root)) {
    assertActive();
    const entry = container.closest?.("[data-field-path], .ashby-application-form-field-entry") ?? container.parentElement;
    const title = entry?.querySelector?.("label");
    const question = compact(title?.innerText ?? title?.textContent, 500);
    if (!question) continue;
    const label = question.slice(0, 120);
    const required = /(?:^|[\s_-])required(?:[\s_-]|$)/i.test(String(title?.getAttribute?.("class") ?? ""));
    const hidden = container.querySelector?.("input[type='checkbox']") ?? container;
    const descriptor = describeDomControl(hidden, question);
    const semanticKey = matchSemanticField(descriptor, answers) ?? matchRecordedAnswer(descriptor, answers, employerContext(root));
    if (!semanticKey) {
      if (required) residualRequired.push(Object.freeze({ label, kind: "yesno", reason: "unmapped-required", question, options: Object.freeze(["Yes", "No"]) }));
      continue;
    }
    matched += 1;
    mappings.push(Object.freeze({ label, kind: "yesno", semanticKey }));
    const resolved = resolvedAnswer(matchingPlan, semanticKey);
    const raw = resolved?.kind === "preferences" ? resolved.values.find(value => value !== "__negative__") : resolved?.value;
    const choice = booleanChoice(raw);
    const target = choice === null ? null : container.querySelector?.(`button[data-option='${choice ? "yes" : "no"}']`);
    if (!target) {
      if (required) residualRequired.push(Object.freeze({ label, kind: "yesno", reason: "ambiguous-option" }));
      continue;
    }
    if (target.getAttribute?.("aria-pressed") !== "true") {
      if (typeof api.clickLikeUser === "function") api.clickLikeUser(target); else target.click?.();
      await settle(root);
    }
    filled += 1;
    if (target.getAttribute?.("aria-pressed") === "true") {
      verified += 1;
      verifiedKeys.push(semanticKey);
    } else if (required) {
      residualRequired.push(Object.freeze({ label, kind: "yesno", reason: "readback-failed" }));
    }
  }

  // Resume upload controls that are hidden behind a styled button.
  let uploadsRemoved = false;
  // (verifiedKeys: each semantic key whose value read back, for the review report.)
  if (!attachments.length) {
    for (const input of hiddenFileInputs(root, exclude)) {
      const semanticKey = hiddenFileSemanticKey(input, root);
      if (!semanticKey || !semanticValue(answers, semanticKey) || attachments.some(item => item.semanticKey === semanticKey)) continue;
      // Workday carries the file uploaded on an earlier step into later steps (My
      // Experience lists it under Resume/CV). Already there means already attached:
      // uploading again would add a duplicate.
      const expectedName = semanticKey === "resume" ? plan?.resume?.label : plan?.transcript?.label;
      // Another resume variant left by an earlier run (BA.pdf beside this run's GTM.pdf on
      // Salesforce): an application carries one resume, so the stale variant is removed.
      if (semanticKey === "resume" && typeof expectedName === "string" && expectedName
          && removeListedFile(input, name => isStaleResumeFile(name, expectedName))) { uploadsRemoved = true; continue; }
      if (typeof expectedName === "string" && expectedName && uploadAreaListsFile(input, expectedName)) {
        if (plan?.attachedThisRun?.[semanticKey] === true) continue;
        // A same-named file left by an earlier, unfinished attempt: remove it, then upload
        // this run's freshly tailored file on the rescan.
        if (removeListedFile(input, expectedName)) { uploadsRemoved = true; continue; }
      }
      matched += 1;
      mappings.push(Object.freeze({ label: controlLabel(input) || "Upload a file", kind: "file", semanticKey }));
      attachments.push(attachmentDescriptor(input, semanticKey, root, { hiddenUpload: true }));
    }
  }
  assertActive();
  return Object.freeze({
    counts: Object.freeze({ scanned: groups.length + attachments.filter(item => !groups.includes(item)).length, matched, filled, verified }),
    mappings: Object.freeze(mappings),
    residualRequired: Object.freeze(residualRequired),
    attachments: Object.freeze(attachments),
    verifiedKeys: Object.freeze([...new Set(verifiedKeys)]),
    ...(uploadsRemoved ? { rescanRequired: true } : {}),
    safeAdvance: findSafeAdvance(root),
    finalSubmit: inspectFinalSubmit(root),
    validationMessages: Object.freeze(validationMessages(root))
  });
}

Object.assign(api, { isStaleResumeFile,
  fillControl,
  findSafeAdvance,
  inspectFinalSubmit,
  readbackControl,
  scanAndFill,
  scanPage
});

})(globalThis.InternshipApply ??= {});
