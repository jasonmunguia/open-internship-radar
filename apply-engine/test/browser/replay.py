"""Replay harness: run the content-script fill engine against recorded application pages.

Usage:
  node scripts/dump-replay-plan.mjs /tmp/plan.json
  python3 test/browser/replay.py /tmp/plan.json [--ats workday|greenhouse|ashby|lever|all] [--verbose]

For every captured page that has fillable fields, this loads the sanitized HTML into Chromium,
injects the content scripts, runs InternshipApply.scanAndFill(plan), and prints what the engine
mapped, filled, verified, and left unresolved. Exit code 1 if any page throws.
"""
import json, glob, os, pathlib, sys, collections
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
CAPTURES = pathlib.Path.home() / "Desktop/Applications for workday extension to learn from/captures"
FILES = ["field-model.js", "matcher.js", "dom.js", "widgets.js", "no-submit.js", "engine.js", "sections.js", "runtime.js"]
SCRIPTS = [(ROOT / "extension/content" / f).read_text() for f in FILES]


def ats(host):
    for key in ("workday", "greenhouse", "ashby", "lever", "smartrecruiters"):
        marker = {"workday": "myworkdayjobs"}.get(key, key)
        if marker in host:
            return key
    return host


def pages(selected):
    for session in sorted(os.listdir(CAPTURES)):
        files = sorted(glob.glob(str(CAPTURES / session / "*.json")))
        if not files:
            continue
        host = json.load(open(files[0]))["url"].split("/")[2]
        kind = ats(host)
        if selected != "all" and kind != selected:
            continue
        for path in files:
            capture = json.load(open(path))
            if not any(f["visible"] and f["label"] for f in capture["fields"]):
                continue
            yield session, kind, host, os.path.basename(path), capture


def main():
    plan = json.load(open(sys.argv[1]))
    selected = sys.argv[sys.argv.index("--ats") + 1] if "--ats" in sys.argv else "all"
    verbose = "--verbose" in sys.argv
    totals = collections.Counter()
    failures = []
    unmapped = collections.Counter()
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page()
        page.set_default_timeout(20000)
        for session, kind, host, name, capture in pages(selected):
            page.set_content(capture["html"], wait_until="domcontentloaded")
            for script in SCRIPTS:
                page.add_script_tag(content=script)
            try:
                result = page.evaluate(
                    "async plan => JSON.parse(JSON.stringify(await globalThis.InternshipApply.scanAndFill(plan)))",
                    plan,
                )
            except Exception as error:  # noqa: BLE001
                failures.append((session, name, str(error)[:200]))
                print(f"THROW {kind:11} {name} {str(error)[:120]}")
                continue
            counts = result["counts"]
            residual = result["residualRequired"]
            totals.update({"pages": 1, **counts, "residual": len(residual)})
            for item in residual:
                unmapped[(kind, item["label"][:60], item["reason"])] += 1
            step = capture.get("activeStep") or capture.get("headings", [""])[0]
            print(f"{kind:11} {name[:3]} {step[:26]:26} scanned={counts['scanned']:3} matched={counts['matched']:3} "
                  f"filled={counts['filled']:3} verified={counts['verified']:3} residual={len(residual):2}")
            if verbose:
                for m in result["mappings"]:
                    print(f"      map  {m['label'][:50]:50} -> {m['semanticKey']}")
                for r in residual:
                    print(f"      left {r['label'][:50]:50} {r['kind']:12} {r['reason']}")
        browser.close()
    print("\nTOTALS", dict(totals))
    print("\nMost common unresolved required fields:")
    for (kind, label, reason), n in unmapped.most_common(40):
        print(f"  {n:2}x {kind:11} {reason:20} {label}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
