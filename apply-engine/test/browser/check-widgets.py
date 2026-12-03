"""Real-browser check for extension/content/widgets.js against synthetic widgets, plus the
live Greenhouse form when --live is passed (read/select only; never submits).

Usage: python3 test/browser/check-widgets.py [--live]
"""
import json, pathlib, sys
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
FILES = ["field-model.js", "matcher.js", "dom.js", "widgets.js", "no-submit.js", "engine.js", "sections.js", "runtime.js"]
SCRIPTS = [(ROOT / "extension/content" / f).read_text() for f in FILES]
FIXTURE = (ROOT / "test/fixtures/widgets/custom-widgets.html").as_uri()
LIVE = "https://job-boards.greenhouse.io/embed/job_app?token=8168322&for=coinbase&gh_jid=8168322"
failures = []


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (f"  [{detail}]" if detail and not condition else ""))
    if not condition:
        failures.append(name)


FILL = """async ([selector, answer]) => {
  const control = document.querySelector(selector);
  const result = await globalThis.InternshipApply.fillWidget(control, answer);
  return { ...result, value: globalThis.InternshipApply.widgetValue(control), kind: globalThis.InternshipApply.widgetKind(control) };
}"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page()
    page.goto(FIXTURE)
    for script in SCRIPTS:
        page.add_script_tag(content=script)

    r = page.evaluate(FILL, ["#sponsor", ["No"]])
    check("react-select: picks No and reads it back", r["verified"] and r["value"] == "No", json.dumps(r))
    check("react-select: never pressed Enter (would submit the form)", page.evaluate("document.getElementById('f').dataset.submitted") is None)
    r = page.evaluate(FILL, ["#sponsor", ["No"]])
    check("react-select: already-selected value verifies without rewriting", r["verified"] and not r["written"], json.dumps(r))
    r = page.evaluate(FILL, ["#school--0", ["Example State University", "Example State University (ESU)", "ESU"]])
    check("react-select async: types to filter, waits, picks the exact school", r["verified"] and r["value"] == "Example State University", json.dumps(r))
    r = page.evaluate(FILL, ["#education-1--degree", ["Bachelor's Degree", "Bachelor of Arts", "Bachelors", "Bachelor's", "BA"]])
    check("workday select: opens popup and picks the tenant's wording", r["verified"] and r["value"] == "Bachelor's", json.dumps(r))
    r = page.evaluate(FILL, ["#source--source", ["Recruiter", "Career Fair/Event", "LinkedIn"]])
    check("workday multiselect: searches, picks exact option, pill appears", r["verified"] and r["value"] == "Recruiter", json.dumps(r))
    r = page.evaluate(FILL, ["#we-1--startDate-dateSectionMonth-input", ["7"]])
    r2 = page.evaluate(FILL, ["#we-1--startDate-dateSectionYear-input", ["2025"]])
    check("spinbuttons: month and year typed and read back", r["verified"] and r2["verified"] and r2["value"] == "2025", json.dumps([r, r2]))
    r = page.evaluate(FILL, ["#consent", True])
    check("aria checkbox: toggled on and read back", r["verified"] and r["value"] == "true", json.dumps(r))
    kinds = page.evaluate("() => [...document.querySelectorAll('#sponsor, #education-1--degree, #source--source')].map(c => globalThis.InternshipApply.controlKind(c))")
    check("scanner classifies all three dropdown shapes as combobox", kinds == ["combobox", "combobox", "combobox"], json.dumps(kinds))
    r = page.evaluate(FILL, ["#sponsor", ["Maybe"]])
    check("react-select: unknown answer stays unresolved, not guessed", not r["written"] and not r["verified"], json.dumps(r))

    if "--live" in sys.argv:
        page = browser.new_page()
        page.goto(LIVE, wait_until="networkidle")
        for script in SCRIPTS:
            page.add_script_tag(content=script)
        r = page.evaluate(FILL, ["#start-date-month-0", ["June"]])
        check("live Greenhouse: month react-select picks June", r["verified"] and r["value"] == "June", json.dumps(r))
        r = page.evaluate(FILL, ["#school--0", ["Example State University", "Example State University (ESU)", "ESU"]])
        check("live Greenhouse: async school search picks ESU", r["verified"] and "Los Angeles" in r["value"], json.dumps(r))
        r = page.evaluate(FILL, ["#degree--0", ["Bachelor's Degree", "Bachelor of Arts", "Bachelors", "BA"]])
        check("live Greenhouse: degree picks Bachelor's Degree", r["verified"] and r["value"] == "Bachelor's Degree", json.dumps(r))
        r = page.evaluate(FILL, ["#discipline--0", ["Business Economics", "Economics"]])
        check("live Greenhouse: discipline falls back to Economics", r["verified"] and "Economics" in r["value"], json.dumps(r))
        r = page.evaluate(FILL, ["#candidate-location", ["Los Angeles, California, United States"]])
        check("live Greenhouse: location typeahead picks Los Angeles", r["verified"] and r["value"].startswith("Los Angeles"), json.dumps(r))
        r = page.evaluate(FILL, ["#country", ["United States +1", "United States"]])
        check("live Greenhouse: phone country picks United States +1", r["verified"] and r["selected"] == "United States +1" and "+1" in r["value"], json.dumps(r))
        check("live Greenhouse: form was not submitted", "confirmation" not in page.url)
    browser.close()

sys.exit(1 if failures else 0)
