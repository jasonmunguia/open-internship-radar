"""Real-browser check for extension/content/sections.js.

Usage: python3 test/browser/check-sections.py <plan.json> [--live]

Without --live it replays the recorded Workday My Experience pages (static DOM: text,
textarea, checkbox and spinbutton fills are exercised; popup widgets cannot open).
With --live it fills the public Coinbase Greenhouse form's Employment and Education
sections end to end, including "Add another", and never submits.
"""
import glob, json, os, pathlib, sys
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
CAPTURES = pathlib.Path.home() / "Desktop/Applications for workday extension to learn from/captures"
FILES = ["field-model.js", "matcher.js", "dom.js", "widgets.js", "no-submit.js", "engine.js", "sections.js", "runtime.js"]
SCRIPTS = [(ROOT / "extension/content" / f).read_text() for f in FILES]
LIVE = "https://job-boards.greenhouse.io/embed/job_app?token=8168322&for=coinbase&gh_jid=8168322"
failures = []


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (f"  [{detail}]" if detail and not condition else ""))
    if not condition:
        failures.append(name)


ROUND = """async plan => {
  const api = globalThis.InternshipApply;
  const out = [];
  for (let round = 0; round < 8; round += 1) {
    const s = await api.fillSections(plan, document);
    out.push({ scanned: s.scanned, filled: s.filled, verified: s.verified, changed: s.changed, residual: s.residual.map(r => r.label + ':' + r.reason) });
    if (!s.changed) break;
    await new Promise(r => setTimeout(r, 600));
  }
  return out;
}"""

READ = """kind => {
  const api = globalThis.InternshipApply;
  const read = c => api.widgetKind(c) ? api.widgetValue(c) : (c.type === 'checkbox' ? c.checked : c.value);
  const byId = (prefixes, sep) => {
    const out = [];
    for (let index = 0; index < 12; index += 1) {
      const entry = {};
      for (const prefix of prefixes) {
        const node = document.getElementById(`${prefix}${sep}${index}_1`) ?? document.getElementById(`${prefix}${sep}${index}`);
        if (node) entry[`${prefix}${sep}${index}`] = read(node);
      }
      if (Object.keys(entry).length) out.push(entry);
    }
    return out;
  };
  if (document.querySelector('[role=group][aria-labelledby$="-section"]')) {
    const sections = api.workdaySections(document).filter(s => s.kind === kind);
    return sections.flatMap(section => section.entries.map(entry => Object.fromEntries([...entry.node.querySelectorAll('input, textarea, button[aria-haspopup]')].map(c => [c.id || c.name, read(c)]))));
  }
  return kind === 'experience'
    ? byId(['company-name', 'title', 'start-date-month', 'start-date-year', 'end-date-month', 'end-date-year', 'current-role'], '-')
    : byId(['school', 'degree', 'discipline', 'start-year', 'end-month', 'end-year'], '--');
}"""


def main():
    plan = json.load(open(sys.argv[1]))
    rows = plan["resume"]["structured"]["experience"]
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        if "--live" not in sys.argv:
            page = browser.new_page()
            pages = []
            for session in sorted(os.listdir(CAPTURES)):
                for path in sorted(glob.glob(str(CAPTURES / session / "*.json"))):
                    capture = json.load(open(path))
                    if "myworkdayjobs" in capture["url"] and capture.get("activeStep") == "My Experience" and "Work-Experience-section" in " ".join(capture.get("headings", [])) + capture["html"][:200000]:
                        pages.append((session, os.path.basename(path), capture))
                        break
            check("found recorded Workday My Experience pages", len(pages) >= 3, str(len(pages)))
            for session, name, capture in pages:
                page.set_content(capture["html"], wait_until="domcontentloaded")
                for script in SCRIPTS:
                    page.add_script_tag(content=script)
                rounds = page.evaluate(ROUND, plan)
                entries = page.evaluate(READ, "experience")
                titles = [next((v for k, v in e.items() if k.endswith("--jobTitle")), None) for e in entries]
                expected = [row["title"] for row in rows][:len(titles)]
                check(f"{session[:16]} {name[:3]}: titles typed from the resume into {len(titles)} Workday entries", titles[:len(expected)] == expected, json.dumps([titles, expected])[:300])
                descriptions = [next((v for k, v in e.items() if k.endswith("--roleDescription")), "") for e in entries]
                check(f"{session[:16]} {name[:3]}: bullets keep their marks", all(d.startswith("• ") for d in descriptions if d), json.dumps(descriptions)[:200])
                locations = [next((v for k, v in e.items() if k.endswith("--location")), "") for e in entries]
                check(f"{session[:16]} {name[:3]}: locations have commas", all("," in loc for loc in locations if loc), json.dumps(locations))
                print(f"      rounds={json.dumps(rounds)[:400]}")
        else:
            page = browser.new_page()
            page.goto(LIVE, wait_until="networkidle")
            for script in SCRIPTS:
                page.add_script_tag(content=script)
            rounds = page.evaluate(ROUND, plan)
            print(f"      rounds={json.dumps(rounds)[:600]}")
            entries = page.evaluate(READ, "experience")
            check("live Greenhouse: one employment entry per resume row after Add another", len(entries) == len(rows), str(len(entries)))
            for index, row in enumerate(rows[:len(entries)]):
                e = entries[index]
                check(f"live Greenhouse employment {index + 1}: company/title/start match", e.get(f"company-name-{index}") == row["organization"] and e.get(f"title-{index}") == row["title"]
                      and e.get(f"start-date-year-{index}") == str(row["start"]["year"]) and e.get(f"start-date-month-{index}", "").startswith(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][row["start"]["month"] - 1]),
                      json.dumps(e)[:300])
                check(f"live Greenhouse employment {index + 1}: current-role matches", bool(e.get(f"current-role-{index}")) == bool(row["current"]), json.dumps(e.get(f"current-role-{index}_1")))
            edu = page.evaluate(READ, "education")
            check("live Greenhouse: education filled (school/degree/discipline)", len(edu) == 1 and "Los Angeles" in edu[0].get("school--0", "") and edu[0].get("degree--0") == "Bachelor's Degree" and "Economics" in edu[0].get("discipline--0", ""), json.dumps(edu)[:300])
            check("live Greenhouse: not submitted", "confirmation" not in page.url)
        browser.close()
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
