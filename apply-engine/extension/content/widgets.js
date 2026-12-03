(function installWidgets(api) {
"use strict";
// Drivers for custom form widgets the native-input engine cannot set directly.
// Every driver follows the same contract: open, pick the one matching option, read the
// displayed value back, and report verified only when the readback matches.
const { contentFailure, normalizeQuestion, isVisibleControl } = api;
if (typeof contentFailure !== "function" || typeof normalizeQuestion !== "function" || typeof isVisibleControl !== "function") {
  throw new Error("CONTENT_DEPENDENCY_MISSING");
}

const OPTION_SELECTOR = "[role='option'], [role='menuitem'], [role='treeitem'], [data-automation-id='menuItem'], [data-automation-id='promptOption']";
const EMPTY_VALUE = /^(?:select one|select\.{0,3}|choose one|please select|none selected|search|type here\.{0,3}|)$/i;
const NEGATIVE_OPTION = /^(?:no\b|none\b|i (?:have )?(?:never|not|do not|don t|am not|have not)\b|not applicable\b|n a$)/;
const LOADING = /\b(?:loading|searching)\b/i;

function compact(value, limit = 400) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function wait(root, ms) {
  if (typeof api.pageDelay === "function") return api.pageDelay(root, ms);
  const schedule = root?.defaultView?.setTimeout ?? globalThis.setTimeout;
  return new Promise(resolve => schedule(resolve, ms));
}

function firePointer(target, type) {
  const view = target?.ownerDocument?.defaultView ?? globalThis;
  if (typeof view.PointerEvent !== "function") return;
  target.dispatchEvent?.(new view.PointerEvent(type, { bubbles: true, cancelable: true, composed: true, button: 0, pointerType: "mouse", isPrimary: true }));
}

function fire(target, type, init = {}) {
  const view = target?.ownerDocument?.defaultView ?? globalThis;
  const Constructor = type.startsWith("key") ? view.KeyboardEvent : type.startsWith("mouse") || type === "click" ? view.MouseEvent : type.startsWith("focus") && typeof view.FocusEvent === "function" ? view.FocusEvent : view.Event;
  const event = typeof Constructor === "function"
    ? new Constructor(type, { bubbles: true, cancelable: true, composed: true, ...init })
    : { type, bubbles: true, ...init };
  target.dispatchEvent?.(event);
}

function setNativeValue(control, value) {
  let prototype = control;
  while ((prototype = Object.getPrototypeOf(prototype))) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (typeof descriptor?.set === "function") { descriptor.set.call(control, value); break; }
  }
  if (control.value !== value) control.value = value;
}

function typeInto(control, value) {
  control.focus?.();
  setNativeValue(control, "");
  fire(control, "input", { inputType: "deleteContentBackward" });
  // Typeahead widgets debounce on per-character key events, so type one character at a time.
  let typed = "";
  for (const character of value) {
    typed += character;
    fire(control, "keydown", { key: character, code: /[a-z]/i.test(character) ? `Key${character.toUpperCase()}` : "Unidentified" });
    setNativeValue(control, typed);
    fire(control, "input", { inputType: "insertText", data: character });
    fire(control, "keyup", { key: character, code: /[a-z]/i.test(character) ? `Key${character.toUpperCase()}` : "Unidentified" });
  }
  fire(control, "change");
}

function pressKey(control, key) {
  const code = key === "Enter" ? "Enter" : key === "ArrowDown" ? "ArrowDown" : key;
  fire(control, "keydown", { key, code, keyCode: key === "Enter" ? 13 : 40, which: key === "Enter" ? 13 : 40 });
  fire(control, "keyup", { key, code, keyCode: key === "Enter" ? 13 : 40, which: key === "Enter" ? 13 : 40 });
}

function clickLikeUser(target) {
  // Newer react-select builds (Greenhouse's Remix boards) open only on pointer events.
  firePointer(target, "pointerdown");
  fire(target, "mousedown", { button: 0 });
  firePointer(target, "pointerup");
  fire(target, "mouseup", { button: 0 });
  if (typeof target.click === "function") target.click(); else fire(target, "click", { button: 0 });
}

function text(node) {
  return compact(node?.innerText ?? node?.textContent ?? node?.getAttribute?.("aria-label"));
}

// Option matching: exact normalized text, then a unique prefix match, then a unique
// containing match, then the one refusal-shaped option when the sentinel allows it.
// Answers name a country the short way; option lists use the long form plus a dial code
// ("United States of America (+1)"). Expand the short forms before matching.
const COUNTRY_ALIASES = new Map([
  ["united states", "united states of america"], ["usa", "united states of america"], ["us", "united states of america"],
  ["uk", "united kingdom"], ["south korea", "korea republic of"]
]);

// A date answer also names its academic term and month forms: "2028 06 12" -> "spring 2028",
// "june 2028", "06 2028". (Values arrive normalized: lowercase, punctuation as spaces.)
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
function termForms(value) {
  let year;
  let month;
  let match = value.match(/^(\d{4}) (\d{1,2})(?: \d{1,2})?$/);
  if (match) { year = match[1]; month = Number(match[2]); }
  match = match ?? value.match(/^(\d{1,2})(?: \d{1,2})? (\d{4})$/);
  if (!year && match) { month = Number(match[1]); year = match[2]; }
  const named = value.match(/^([a-z]+) (\d{4})$/);
  if (!year && named && MONTHS.includes(named[1])) { month = MONTHS.indexOf(named[1]) + 1; year = named[2]; }
  if (!year || !(month >= 1 && month <= 12)) return [];
  const term = month <= 2 ? "winter" : month <= 6 ? "spring" : month <= 8 ? "summer" : "fall";
  // The bare year last: "When do you graduate?" lists "December 2027 / 2028" (Scale AI).
  return [`${term} ${year}`, `${MONTHS[month - 1]} ${year}`, `${String(month).padStart(2, "0")} ${year}`, year];
}

// The first calendar date written in an option ("Monday, January 4, 2027", "1/4/2027",
// "2027-01-04"), as a UTC timestamp; null when the option names no full date.
function firstDateIn(text) {
  const value = String(text ?? "");
  const found = [];
  const named = value.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s*(\d{4})\b/i);
  if (named) {
    const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(named[1].toLowerCase().slice(0, 3));
    found.push({ at: named.index, time: Date.UTC(Number(named[3]), month, Number(named[2])) });
  }
  const slashed = value.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (slashed) found.push({ at: slashed.index, time: Date.UTC(Number(slashed[3]), Number(slashed[1]) - 1, Number(slashed[2])) });
  const isoDate = value.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (isoDate) found.push({ at: isoDate.index, time: Date.UTC(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3])) });
  found.sort((a, b) => a.at - b.at);
  return found.length && Number.isFinite(found[0].time) ? found[0].time : null;
}

function pickOption(rawOptions, preferred) {
  // Workday renders each prompt row twice (row + inner promptOption); identical texts are one
  // option, so uniqueness rules below see each choice once.
  const seenText = new Set();
  const options = rawOptions.filter(option => {
    const key = normalizeQuestion(String(option?.text ?? ""));
    if (seenText.has(key)) return false;
    seenText.add(key);
    return true;
  });
  // Both directions: "United States" -> "United States of America" and back ("United
  // States +1" on Greenhouse names the short form).
  const shortForms = new Map([...COUNTRY_ALIASES].filter(([short]) => short.length > 3).map(([short, long]) => [long, short]));
  const groups = preferred.filter(value => value !== "__negative__" && value !== "__shortest__").map(raw => {
    const value = normalizeQuestion(String(raw));
    return { raw, forms: [...new Set([value, COUNTRY_ALIASES.get(value), shortForms.get(value), ...termForms(value)].filter(Boolean))] };
  }).filter(group => group.forms.length);
  // "United States of America (+1)" matches "united states of america" once the dial code is set aside.
  const normalized = options.map(option => ({ option, key: normalizeQuestion(option.text), bare: normalizeQuestion(String(option.text ?? "").replace(/\([^)]*\)/g, " ").replace(/\+\s*\d[\d\s-]*$/, " ")) }));
  // Names joined by "/" or "or" ("Hispanic/Latino", "Latinx / Hispanic", "Hispanic or Latino")
  // match on any shared part once parentheticals ("(Not Hispanic or Latino)") are set aside.
  const parts = value => String(value ?? "").replace(/\([^)]*\)/g, " ").split(/\/|\bor\b/i)
    .map(part => normalizeQuestion(part)).filter(part => part.length >= 3);
  const optionParts = normalized.map(item => ({ option: item.option, parts: new Set(parts(item.option.text)) }));
  // Strong matches are tried in the applicant's preference order first, so a last-resort preference
  // ("Black") can never beat the preferred answer ("Hispanic/Latino") on a looser rule
  // (Samsara and Notion, 2026-10-02).
  for (const { raw, forms } of groups) {
    for (const value of forms) {
      const bare = normalized.filter(item => item.bare === value);
      if (bare.length >= 1 && new Set(bare.map(item => item.key)).size === 1) return bare[0].option;
    }
    for (const value of forms) {
      // Identical option texts (a geocoder listing the same city twice) are one answer, not ambiguity.
      const exact = normalized.filter(item => item.key === value);
      if (exact.length >= 1) return exact[0].option;
    }
    // An ISO date picks the one date-window option that starts within a week of it
    // ("Monday, January 4, 2027- March 26,2027" for 2027-01-04: a quarter-system winter term start).
    const iso = String(raw).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) {
      const target = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
      const near = options.filter(option => {
        const start = firstDateIn(option.text);
        return start !== null && Math.abs(start - target) <= 7 * 86_400_000;
      });
      if (near.length === 1) return near[0];
    }
    const wantedParts = parts(raw);
    if (wantedParts.length > 1 || /\//.test(String(raw))) {
      const shared = optionParts.filter(item => wantedParts.some(part => item.parts.has(part)));
      if (shared.length === 1) return shared[0].option;
    }
  }
  for (const { forms } of groups) {
    for (const value of forms) {
      const prefixed = normalized.filter(item => item.key.startsWith(`${value} `) || item.key.startsWith(value));
      if (prefixed.length === 1) return prefixed[0].option;
    }
  }
  for (const { forms } of groups) {
    for (const value of forms) {
      if (value.length < 4) continue;
      const containing = normalized.filter(item => item.key.includes(value));
      if (containing.length === 1) return containing[0].option;
    }
  }
  // A number answer (GPA 3.58) picks the one range option that contains it ("3.5 - 3.9").
  for (const raw of preferred) {
    const number = Number(String(raw).trim());
    if (!Number.isFinite(number) || !/^\d+(?:\.\d+)?$/.test(String(raw).trim())) continue;
    const ranges = options.filter(option => {
      const match = String(option.text ?? "").match(/(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)/);
      return match && number >= Number(match[1]) && number <= Number(match[2]) + (match[2].includes(".") ? 0.0999 : 0.999);
    });
    if (ranges.length === 1) return ranges[0];
  }
  // "__shortest__": the option with the smallest leading number ("12" of 12 / 13 / ... / 17+ weeks;
  // The applicant 2026-10-02: durations are always as short as possible).
  if (preferred.includes("__shortest__")) {
    const numbered = options.map(option => ({ option, value: Number((String(option.text ?? "").match(/\d+(?:\.\d+)?/) ?? [])[0]) }))
      .filter(item => Number.isFinite(item.value));
    if (numbered.length) return numbered.sort((a, b) => a.value - b.value)[0].option;
  }
  // A GPA with no exact option picks the closest one on the same 4.0 scale ("3.6 out of 4.0" for
  // 3.58; the applicant 2026-10-02). Ties go to the lower value, so a rounding never inflates the GPA.
  for (const raw of preferred) {
    const text = String(raw).trim();
    if (!/^\d\.\d{1,2}$/.test(text)) continue;
    const gpa = Number(text);
    const scaled = options.map(option => {
      const match = String(option.text ?? "").match(/^\s*(\d(?:\.\d{1,2})?)\s*(?:out of|\/)\s*(\d(?:\.\d)?)\b/i)
        ?? String(option.text ?? "").match(/^\s*(\d\.\d{1,2})\s*$/);
      if (!match) return null;
      const scale = match[2] === undefined ? 4 : Number(match[2]);
      return scale === 4 ? { option, value: Number(match[1]) } : null;
    }).filter(Boolean);
    if (!scaled.length || gpa > 4) continue;
    scaled.sort((a, b) => Math.abs(a.value - gpa) - Math.abs(b.value - gpa) || a.value - b.value);
    if (Math.abs(scaled[0].value - gpa) <= 0.1) return scaled[0].option;
  }
  if (preferred.includes("__negative__")) {
    // "I don't wish to answer" / "I prefer not to say" decline the question; they are not its No.
    const DECLINE = /\b(?:wish to (?:answer|disclose|self identify)|prefer not|decline|self describe|rather not|not to (?:say|answer|disclose))\b/;
    const negatives = normalized.filter(item => NEGATIVE_OPTION.test(item.key) && !DECLINE.test(item.key));
    if (negatives.length === 1) return negatives[0].option;
  }
  return null;
}

function listedOptions(root, container) {
  const scope = container ?? root;
  let nodes;
  try { nodes = [...scope.querySelectorAll(OPTION_SELECTOR)]; } catch { return []; }
  return nodes
    .filter(node => isVisibleControl(node, root) || node.getAttribute?.("role") === "option")
    .map(node => ({ node, text: text(node) }))
    .filter(item => item.text && !LOADING.test(item.text) && !/^select one$/i.test(item.text))
    .slice(0, 400);
}

function controlledListbox(control, root) {
  const ids = [control.getAttribute?.("aria-controls"), control.getAttribute?.("aria-owns")].filter(Boolean);
  for (const id of ids) {
    const node = root.getElementById?.(id);
    if (node) return node;
  }
  const own = control.id ? root.getElementById?.(`react-select-${control.id}-listbox`) : null;
  if (own) return own;
  const open = [...root.querySelectorAll("[role='listbox'], [role='menu'], [data-automation-id='datePicker']")]
    .filter(node => node !== control && !node.closest?.("[data-automation-id='selectedItemList']")
      && !node.querySelector?.("[data-dial-code]") && isVisibleControl(node, root));
  // Prefer a list rendered next to this control over any other open list on the page.
  const nearby = open.filter(node => control.closest?.("form, [role='group'], fieldset, div")?.contains?.(node)
    || node.previousElementSibling?.contains?.(control) || node.parentElement?.contains?.(control));
  return nearby.at(-1) ?? open.at(-1) ?? null;
}

// Workday prompt popups carry no listbox role; fall back to any visible menu items on the page.
function looseOptions(control, root) {
  const container = control.closest?.("[data-automation-id='multiSelectContainer'], [data-uxi-widget-type='multiselect']");
  return listedOptions(root, root).filter(item => !container?.contains?.(item.node) && item.node.tagName !== "OPTION");
}

async function waitForOptions(control, root, { attempts = 20, delay = 150, container, loose = false } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const listbox = container ?? controlledListbox(control, root);
    let options = listbox ? listedOptions(root, listbox) : [];
    if (!options.length && loose) options = looseOptions(control, root);
    if (options.length) return { listbox, options };
    await wait(root, delay);
  }
  return { listbox: controlledListbox(control, root), options: [] };
}

// ---- kind detection -------------------------------------------------------------

function widgetKind(control) {
  if (!control || typeof control.getAttribute !== "function") return null;
  const role = compact(control.getAttribute("role")).toLowerCase();
  const tag = String(control.tagName ?? "").toLowerCase();
  const haspopup = compact(control.getAttribute("aria-haspopup")).toLowerCase();
  if (control.closest?.("[data-automation-id='multiSelectContainer'], [data-uxi-widget-type='multiselect']")
      && (tag === "input" || role === "combobox")) return "workday-multiselect";
  if (tag === "input" && (control.getAttribute("data-qa") === "location-input" || /\blocation-input\b/.test(String(control.getAttribute("class") ?? "")))) return "lever-location";
  if (tag === "button" && ["listbox", "menu", "true"].includes(haspopup)) return "workday-select";
  if (role === "combobox" && tag === "input") return "react-select";
  if (role === "combobox" && tag !== "select") return "aria-combobox";
  if (role === "spinbutton") return "spinbutton";
  if (role === "radio" && tag !== "input") return "aria-radio";
  if (role === "checkbox" && tag !== "input") return "aria-checkbox";
  if (role === "switch") return "aria-checkbox";
  return null;
}

// ---- displayed value -------------------------------------------------------------

function reactSelectValueText(control) {
  const valueContainer = control.closest?.("[data-value]")?.parentElement;
  if (!valueContainer) return compact(control.value);
  const placeholderId = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).find(id => /placeholder/.test(id));
  const parts = [...valueContainer.children]
    .filter(child => !child.contains(control) && child.id !== placeholderId && !/placeholder/.test(child.id ?? ""))
    .map(child => text(child).replace(/\bRemove\b.*$/i, "").trim())
    .filter(Boolean);
  return compact(parts.join(" ")) || compact(control.value);
}

function workdayMultiselectValues(control) {
  const container = control.closest?.("[data-automation-id='multiSelectContainer'], [data-uxi-widget-type='multiselect']");
  if (!container) return [];
  const pills = [...container.querySelectorAll("[data-automation-id='promptOption']")];
  const nodes = pills.length ? pills : [...container.querySelectorAll("[data-automation-id='selectedItem']")];
  return [...new Set(nodes.map(node => compact(node.getAttribute?.("data-automation-label")) || text(node)).filter(Boolean))];
}

function widgetValue(control) {
  switch (widgetKind(control)) {
    case "react-select": case "aria-combobox": return reactSelectValueText(control);
    case "workday-select": return EMPTY_VALUE.test(text(control)) ? "" : text(control);
    case "workday-multiselect": return workdayMultiselectValues(control).join(" | ");
    case "spinbutton": return compact(control.value ?? control.getAttribute("aria-valuenow"));
    case "lever-location": return leverLocationSelection(control) ? compact(control.value) : "";
    case "aria-radio": case "aria-checkbox": return control.getAttribute("aria-checked") === "true" ? "true" : "false";
    default: return "";
  }
}

function valueMatches(control, option) {
  const shown = normalizeQuestion(widgetValue(control));
  const wanted = normalizeQuestion(option);
  // Some widgets display an abbreviation of the chosen option (a flag plus "+1" for "United States +1").
  return Boolean(shown) && (shown === wanted || shown.split(" | ").includes(wanted) || shown.includes(wanted)
    || wanted.endsWith(` ${shown}`) || wanted.startsWith(`${shown} `));
}

// ---- drivers ---------------------------------------------------------------------

// Close whatever dropdown menu is open. A menu left open (Greenhouse's phone-country list
// after its pick) keeps the next dropdown from opening, and its rows answer the wrong question.
function closeOpenMenus(root, except) {
  // intl-tel-input (Greenhouse phone country) closes only by toggling its flag button.
  try {
    for (const dropdown of root.querySelectorAll(".iti__dropdown-content:not(.iti__hide)")) {
      const toggle = dropdown.closest(".iti")?.querySelector(".iti__selected-country");
      if (toggle && isVisibleControl(dropdown, root)) clickLikeUser(toggle);
    }
  } catch { /* not present */ }
  let open = [];
  try { open = [...root.querySelectorAll("[aria-expanded='true']")]; } catch { /* ignore */ }
  for (const node of open) {
    if (node === except) continue;
    fire(node, "keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
    fire(node, "keyup", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
    node.blur?.();
  }
}

function closeReactSelect(control) {
  fire(control, "keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
  fire(control, "keyup", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
  control.blur?.();
}

async function fillReactSelect(control, preferred, root, assertActive) {
  const result = await fillReactSelectOpen(control, preferred, root, assertActive);
  closeReactSelect(control);
  return result;
}

async function fillReactSelectOpen(control, preferred, root, assertActive) {
  if (preferred.some(value => valueMatches(control, value))) {
    return { written: false, verified: true, selected: widgetValue(control) };
  }
  closeOpenMenus(root, control);
  await wait(root, 80);
  // react-select opens on mousedown on its control box; the input itself ignores it.
  const container = control.closest?.("[class*='__control'], [class*='-control']")
    ?? control.closest?.("[data-value]")?.parentElement?.parentElement ?? control.parentElement;
  control.focus?.();
  clickLikeUser(container ?? control);
  assertActive();
  // Read only this control's own menu (react-select renders react-select-<id>-listbox).
  const ownMenu = () => (control.id ? root.getElementById?.(`react-select-${control.id}-listbox`) : null)
    ?? (control.getAttribute?.("aria-controls") ? root.getElementById?.(control.getAttribute("aria-controls")) : null);
  const scoped = async attempts => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const menu = ownMenu();
      if (menu) return waitForOptions(control, root, { attempts: 1, delay: 0, container: menu });
      await wait(root, 150);
    }
    return { listbox: null, options: [] };
  };
  let { options } = await scoped(6);
  let sawRows = options.length > 0;
  // A menu that did not open (another field still held focus, or the click toggled it shut):
  // drop focus, then press the control box again, up to three times.
  for (let retry = 0; !options.length && !ownMenu() && retry < 3; retry += 1) {
    root.activeElement?.blur?.();
    await wait(root, 300);
    control.focus?.();
    clickLikeUser(container ?? control);
    ({ options } = await scoped(6));
    sawRows = sawRows || options.length > 0;
  }
  let chosen = options.length ? pickOption(options, preferred) : null;
  if (!chosen) {
    // Async or long lists (Greenhouse's school search): type each preferred spelling in turn,
    // then its first words, and pick from what the search returns.
    const terms = [...new Set(preferred.filter(value => value && !String(value).startsWith("__")).map(String)
      .flatMap(term => {
        const query = term.length > 40 ? term.split(/[,(]/)[0].trim() : term.replace(/\s*\([^)]*\)\s*$/, "").trim();
        return [query];
      }))].slice(0, 5);
    for (const query of terms) {
      typeInto(control, query);
      assertActive();
      // Remote searches answer after a debounce: poll for a matching row for up to ~4 s.
      for (let poll = 0; poll < 20 && !chosen; poll += 1) {
        await wait(root, 200);
        ({ options } = await scoped(1));
        sawRows = sawRows || options.length > 0;
        chosen = options.length ? pickOption(options, preferred) : null;
      }
      if (chosen) break;
    }
  }
  if (!chosen) {
    // Leave no typed search text behind ("2027-06-12" sat in the box over "No options").
    if (compact(control.value)) typeInto(control, "");
    fire(control, "keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
    control.blur?.();
    return { written: false, verified: false, reason: options.length || sawRows ? "no-matching-option" : "options-unavailable" };
  }
  assertActive();
  clickLikeUser(chosen.node);
  await wait(root, 120);
  const verified = valueMatches(control, chosen.text);
  return { written: true, verified, selected: chosen.text, reason: verified ? undefined : "readback-failed" };
}

// The list this control opened, and only that one. Workday leaves earlier lists in the DOM;
// reading rows from one of those would answer a different question.
async function ownListbox(control, root, before) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = control.getAttribute?.("aria-controls") || control.getAttribute?.("aria-owns");
    const byId = id ? root.getElementById?.(id) : null;
    if (byId && isVisibleControl(byId, root)) return byId;
    let lists = [];
    try { lists = [...root.querySelectorAll("[role='listbox']")]; } catch { /* ignore */ }
    const fresh = lists.filter(list => !before.has(list) && isVisibleControl(list, root));
    if (fresh.length === 1) return fresh[0];
    await wait(root, 100);
  }
  return null;
}

async function fillWorkdaySelect(control, preferred, root, assertActive) {
  if (preferred.some(value => valueMatches(control, value))) return { written: false, verified: true, selected: widgetValue(control) };
  let before = new Set();
  try { before = new Set([...root.querySelectorAll("[role='listbox']")].filter(list => isVisibleControl(list, root))); } catch { /* ignore */ }
  clickLikeUser(control);
  assertActive();
  const container = await ownListbox(control, root, before);
  if (!container) {
    pressKey(control, "Escape");
    return { written: false, verified: false, reason: "options-unavailable" };
  }
  let { options } = await waitForOptions(control, root, { attempts: 15, delay: 120, container });
  let chosen = options.length ? pickOption(options, preferred) : null;
  // Workday fills the list in progressively: re-read until a match appears or the list
  // stops growing, instead of judging the first few rows.
  for (let settle = 0; !chosen && options.length && settle < 10; settle += 1) {
    await wait(root, 150);
    const next = (await waitForOptions(control, root, { attempts: 1, delay: 0, container })).options;
    chosen = next.length ? pickOption(next, preferred) : null;
    if (!chosen && next.length === options.length && settle >= 2) break;
    options = next.length ? next : options;
  }
  // Long lists (Workday's 180 languages) are virtualized: rows exist only once scrolled into
  // view. Scroll the open list a page at a time and look again.
  if (!chosen && options.length) {
    const list = container;
    const scroller = list && (list.scrollHeight > list.clientHeight ? list : list.parentElement);
    for (let page = 0; !chosen && scroller && page < 40; page += 1) {
      const top = scroller.scrollTop;
      scroller.scrollTop = top + Math.max(scroller.clientHeight - 20, 100);
      fire(scroller, "scroll", {});
      await wait(root, 120);
      const next = (await waitForOptions(control, root, { attempts: 1, delay: 0, container })).options;
      chosen = next.length ? pickOption(next, preferred) : null;
      if (scroller.scrollTop === top) break;
    }
  }
  if (!chosen) {
    pressKey(control, "Escape");
    return { written: false, verified: false, reason: options.length ? "ambiguous-option" : "options-unavailable" };
  }
  assertActive();
  clickLikeUser(chosen.node);
  await wait(root, 150);
  const verified = valueMatches(control, chosen.text);
  return { written: true, verified, selected: chosen.text, reason: verified ? undefined : "readback-failed" };
}

async function fillWorkdayMultiselect(control, preferred, root, assertActive) {
  const current = workdayMultiselectValues(control);
  // Already answered: a chip equal to a preference, or the one the option picker would choose
  // anyway ("Recruiter Email" for "Recruiter", picked on an earlier pass; Target 2026-10-02).
  if (current.some(value => preferred.some(option => normalizeQuestion(option) === normalizeQuestion(value)))
      || (current.length && pickOption(current.map(value => ({ text: value })), preferred))) {
    return { written: false, verified: true, selected: current.join(" | ") };
  }
  // Search each preferred term in turn (a specific major may have no exact entry, the
  // answer bank's "Economics" does), and close the popup if nothing fits: a list left open
  // hijacks the next dropdown's clicks.
  const terms = [...new Set(preferred.filter(value => value && !String(value).startsWith("__")).map(String))].slice(0, 4);
  let options = [];
  let chosen = null;
  for (const term of terms) {
    const query = term.length > 40 ? term.split(/[,(]/)[0].trim() : term;
    typeInto(control, query);
    pressKey(control, "Enter");
    assertActive();
    ({ options } = await waitForOptions(control, root, { attempts: 30, delay: 200, loose: true }));
    chosen = options.length ? pickOption(options, preferred) : null;
    for (let settle = 0; !chosen && options.length && settle < 10; settle += 1) {
      await wait(root, 200);
      const next = (await waitForOptions(control, root, { attempts: 1, delay: 0, loose: true })).options;
      chosen = next.length ? pickOption(next, preferred) : null;
      if (!chosen && next.length === options.length && settle >= 2) break;
      options = next.length ? next : options;
    }
    if (!chosen && options.length) {
      // Search results may list a category first; one more level is allowed.
      const category = options.find(option => /\b(?:referral|recruit|career|university|school|event|website|job board|social)\b/i.test(option.text));
      if (category) {
        clickLikeUser(category.node);
        ({ options } = await waitForOptions(control, root, { attempts: 15, delay: 200, loose: true }));
        chosen = options.length ? pickOption(options, preferred) : null;
      }
    }
    if (chosen) break;
  }
  if (!chosen) {
    typeInto(control, "");
    fire(control, "keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
    fire(control, "keyup", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
    control.blur?.();
    return { written: false, verified: false, reason: options.length ? "ambiguous-option" : "options-unavailable" };
  }
  assertActive();
  // Workday search prompts select on the inner leaf node; the outer option row ignores clicks.
  clickLikeUser(chosen.node.querySelector?.("[data-automation-id='promptLeafNode']") ?? chosen.node);
  let verified = false;
  for (let poll = 0; poll < 8 && !verified; poll += 1) {
    await wait(root, 200);
    verified = workdayMultiselectValues(control).some(value => normalizeQuestion(value) === normalizeQuestion(chosen.text));
  }
  // Close the result list: left open, it leaks its rows into the next dropdown.
  fire(control, "keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
  fire(control, "keyup", { key: "Escape", code: "Escape", keyCode: 27, which: 27 });
  control.blur?.();
  return { written: true, verified, selected: chosen.text, reason: verified ? undefined : "readback-failed" };
}

async function fillSpinbutton(control, value, root, assertActive) {
  const digits = String(value).replace(/\D/g, "");
  if (!digits) return { written: false, verified: false, reason: "unresolved-answer" };
  // Workday date boxes commit to the form only on focusout after a value change: a box that
  // merely shows the right digits (left by the resume parse, or typed while the window had no
  // focus) can still fail "The field From is required" (3M, 2026-10-02). So always retype, and
  // end with focusout, which a background window never fires on its own.
  const workdayDate = /dateSection(?:Month|Day|Year)-input$/i.test(String(control.id ?? "")) || /^dateSection/i.test(String(control.getAttribute?.("data-automation-id") ?? ""));
  if (!workdayDate && (compact(control.value) === digits || Number(control.value) === Number(digits))) return { written: false, verified: true, selected: digits };
  assertActive();
  if (workdayDate) {
    // Live-verified sequence (3M): set the whole value, input, focusout. Clearing and typing per
    // character leaves the box showing the digits with no model value. A box already showing the
    // target is nudged to another value first, so the commit sees a change.
    const put = async value => {
      control.focus?.();
      fire(control, "focusin");
      setNativeValue(control, value);
      fire(control, "input", { inputType: "insertText", data: value });
      await wait(root, 60);
      // relatedTarget must name where focus went: Workday commits only when it is a real node
      // (null reads as "left the window"; live-verified on 3M rows 3-6).
      const body = control.ownerDocument?.body;
      fire(control, "focusout", body ? { relatedTarget: body } : {});
      await wait(root, 60);
    };
    if (Number(control.value) === Number(digits)) {
      const isMonth = /Month/i.test(String(control.id ?? "") + String(control.getAttribute?.("data-automation-id") ?? ""));
      const isDay = /Day/i.test(String(control.id ?? "") + String(control.getAttribute?.("data-automation-id") ?? ""));
      const n = Number(digits);
      await put(String(isMonth ? (n % 12) + 1 : isDay ? (n % 28) + 1 : n - 1));
    }
    await put(String(Number(digits)));
    // A row Workday has just added can drop the first write (Target row 6 came back "/2025"):
    // retry while the box does not hold the digits.
    for (let retry = 0; retry < 3 && Number(control.value) !== Number(digits); retry += 1) {
      await wait(root, 300);
      await put(String(Number(digits)));
    }
    fire(control, "blur");
  } else {
    control.focus?.();
    control.select?.();
    typeInto(control, digits);
    fire(control, "blur");
  }
  await wait(root, 100);
  const shown = compact(control.value ?? control.getAttribute("aria-valuenow"));
  const verified = Number(shown) === Number(digits);
  return { written: true, verified, selected: digits, reason: verified ? undefined : "readback-failed" };
}

async function fillAriaToggle(control, desired, root, assertActive) {
  const current = control.getAttribute("aria-checked") === "true";
  if (current === desired) return { written: false, verified: true, selected: String(desired) };
  assertActive();
  clickLikeUser(control);
  await wait(root, 80);
  const verified = (control.getAttribute("aria-checked") === "true") === desired;
  return { written: true, verified, selected: String(desired), reason: verified ? undefined : "readback-failed" };
}

// ---- Lever location typeahead -------------------------------------------------------
// Lever's "Current location" lists suggestions only for typed keystrokes, and the form takes
// the place stored in the hidden #selected-location (JSON {name, id}) by clicking one.
function leverLocationSelection(control) {
  const scope = control.closest?.(".application-question, .application-field") ?? control.parentElement;
  const hidden = scope?.querySelector?.("input[name='selectedLocation'], #selected-location");
  try {
    const parsed = JSON.parse(String(hidden?.value ?? ""));
    return typeof parsed?.name === "string" && parsed.name ? parsed.name : "";
  } catch { return ""; }
}

async function fillLeverLocation(control, preferred, root, assertActive) {
  const wanted = String(preferred.find(value => value && !value.startsWith("__")) ?? "").trim();
  if (!wanted) return { written: false, verified: false, reason: "unresolved-answer" };
  const city = wanted.split(",")[0].trim();
  const current = leverLocationSelection(control);
  if (current && normalizeQuestion(current).startsWith(normalizeQuestion(city))) return { written: false, verified: true };
  const view = control.ownerDocument?.defaultView ?? globalThis;
  const setter = Object.getOwnPropertyDescriptor(view.HTMLInputElement?.prototype ?? {}, "value")?.set;
  const write = value => { if (setter) setter.call(control, value); else control.value = value; };
  control.focus?.();
  write("");
  let typed = "";
  for (const character of city) {
    assertActive();
    const Key = view.KeyboardEvent ?? view.Event;
    const Input = view.InputEvent ?? view.Event;
    control.dispatchEvent(new Key("keydown", { key: character, bubbles: true }));
    typed += character;
    write(typed);
    control.dispatchEvent(new Input("input", { bubbles: true, data: character, inputType: "insertText" }));
    control.dispatchEvent(new Key("keyup", { key: character, bubbles: true }));
    await wait(root, 40);
  }
  const scope = control.closest?.(".application-question, .application-field") ?? control.parentElement;
  let items = [];
  for (let attempt = 0; attempt < 40 && !items.length; attempt += 1) {
    await wait(root, 200);
    items = [...(scope?.querySelectorAll?.(".dropdown-location") ?? [])].filter(item => text(item));
  }
  if (!items.length) return { written: true, verified: false, reason: "options-unavailable" };
  const key = normalizeQuestion(city);
  const starting = items.filter(item => normalizeQuestion(text(item)).startsWith(key));
  // Several places share a city name (Los Angeles, Chile): the US one unless the answer names another country.
  const usFirst = /\b(?:united states|usa|us)\b/i.test(wanted) || !/,.*,/.test(wanted);
  const chosen = (usFirst ? starting.find(item => /\b(?:USA|United States)\b/.test(text(item))) : null) ?? starting[0];
  if (!chosen) return { written: true, verified: false, reason: "no-matching-option" };
  clickLikeUser(chosen);
  await wait(root, 600);
  const stored = leverLocationSelection(control);
  const verified = Boolean(stored) && normalizeQuestion(stored) === normalizeQuestion(text(chosen));
  return { written: true, verified, reason: verified ? undefined : "readback-failed" };
}

async function fillWidget(control, answer, { root = control?.ownerDocument ?? globalThis.document, assertActive = () => {} } = {}) {
  const kind = widgetKind(control);
  if (!kind) return { kind: "unknown", written: false, verified: false, reason: "unsupported-control" };
  const preferred = Array.isArray(answer) ? answer.map(String) : [String(answer)];
  try {
    let result;
    if (kind === "react-select" || kind === "aria-combobox") result = await fillReactSelect(control, preferred, root, assertActive);
    else if (kind === "workday-select") result = await fillWorkdaySelect(control, preferred, root, assertActive);
    else if (kind === "workday-multiselect") result = await fillWorkdayMultiselect(control, preferred, root, assertActive);
    else if (kind === "spinbutton") result = await fillSpinbutton(control, preferred[0], root, assertActive);
    else if (kind === "lever-location") result = await fillLeverLocation(control, preferred, root, assertActive);
    else {
      const desired = typeof answer === "boolean" ? answer : ["yes", "true", "1"].includes(normalizeQuestion(preferred[0]));
      result = await fillAriaToggle(control, desired, root, assertActive);
    }
    return Object.freeze({ kind, ...result });
  } catch (error) {
    if (error?.code === "PAGE_BINDING_LOST") throw error;
    return Object.freeze({ kind, written: false, verified: false, reason: "write-failed" });
  }
}

Object.assign(api, { clickLikeUser, fillWidget, pickOption, widgetKind, widgetValue });
})(globalThis.InternshipApply ??= {});
