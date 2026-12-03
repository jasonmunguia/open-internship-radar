"""Real-browser check for extension/content/recorder.js (run: python3 test/browser/check-recorder.py [--live]).

Loads the recorder into Chromium via Playwright, fills fields with fake values,
and asserts values are captured, secrets redacted, and nothing is submitted.
--live also checks Workday's real Create Account page (logged out, never submitted).
"""
import json, pathlib, sys
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
RECORDER = (ROOT / "extension/content/recorder.js").read_text()
STUB = "window.__sent=[]; try{Object.defineProperty(window,'chrome',{value:{runtime:{id:'test',sendMessage:async m=>{window.__sent.push(m)}}},configurable:true})}catch(e){}"
LIVE = "https://gilead.wd1.myworkdayjobs.com/gileadcareers/job/United-States---North-Carolina---Raleigh/Intern---Human-Resources---Strategy---Operations_R0054943"
failures = []

def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition: failures.append(name)

def field(capture, label):
    return next((f for f in capture["fields"] if label.lower() in f["label"].lower()), None)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page()
    page.add_init_script(STUB)
    page.goto((ROOT / "test/fixtures/forms/generic.html").as_uri())
    page.evaluate("""() => document.querySelector('form').insertAdjacentHTML('beforeend',
      '<label for=pw>Password</label><input id=pw type=password><label for=vc>Verification code</label><input id=vc>')""")
    page.evaluate("""() => document.querySelector('form').insertAdjacentHTML('beforeend',
      '<div class="file-upload__wrapper"><input id=up type=file hidden><span>Ada_Resume.pdf</span></div>' +
      '<label id=m-l>Start month</label><div class="select__value-container"><span>June</span><input role=combobox aria-labelledby=m-l></div>')""")
    page.add_script_tag(content=RECORDER)
    page.add_script_tag(content=RECORDER)
    check("a live recorder is not injected twice", page.evaluate("window.__sent.length") <= 1)
    page.click("#first-name"); page.keyboard.type("Ada"); page.select_option("#state", "California")
    page.check("input[name=relocate][value=yes]"); page.click("#pw"); page.keyboard.type("hunter2-secret")
    page.keyboard.press("Tab"); page.fill("#vc", "918273")
    page.evaluate("document.querySelector('form').addEventListener('submit', e => e.preventDefault())")
    page.click("text=Save and Continue")
    sent = page.evaluate("window.__sent")
    clicks = [m for m in sent if m["capture"]["trigger"]["kind"] == "click"]
    check("click on Save and Continue produced a capture", len(clicks) == 1 and clicks[0]["capture"]["trigger"]["label"] == "Save and Continue")
    cap = clicks[0]["capture"] if clicks else {"fields": [], "html": ""}
    check("text answer captured", (field(cap, "first name") or {}).get("value") == "Ada")
    check("select answer captured", (field(cap, "State") or {}).get("value") == ["California"])
    check("radio answer captured", any(f["optionValue"] == "yes" and f["value"] is True for f in cap["fields"]))
    check("custom dropdown answer captured", (field(cap, "Start month") or {}).get("value") == "June")
    check("uploaded filename captured", any(f["type"] == "file" and f["value"] == ["Ada_Resume.pdf"] for f in cap["fields"]))
    check("password marked for Keychain in fields", (field(cap, "Password") or {}).get("value") == "[saved to Keychain]")
    check("password handed off only in the credentials slot", cap.get("credentials") == [{"value": "hunter2-secret"}])
    check("verification code redacted", (field(cap, "Verification code") or {}).get("value") == "[redacted]")
    every = [a for m in sent for a in m["capture"]["actions"]]
    kinds = [(a["kind"], a.get("field", "")[:20]) for a in every]
    check("action log records typing, select change, radio click, and Tab in order",
          ("type", "Legal first name") in kinds and any(k == "change" and f.startswith("State") for k, f in kinds)
          and any(a["kind"] == "click" and a.get("type") == "radio" for a in every)
          and any(a["kind"] == "key" and a.get("key") == "Tab" for a in every))
    check("action log marks password typing as secret without text",
          any(a["kind"] == "type" and a["secret"] and a["text"] == "" for a in every))
    blob = json.dumps({k: v for k, v in cap.items() if k != "credentials"})
    check("no secret anywhere in capture", "hunter2-secret" not in blob and "918273" not in blob)
    check("capture fits the 1 MB native message limit", len(json.dumps({"capture": cap}).encode()) < 1_000_000)

    if "--live" in sys.argv:
        page = browser.new_page(); page.add_init_script(STUB)
        page.goto("https://job-boards.greenhouse.io/embed/job_app?token=8168322&for=coinbase&gh_jid=8168322", wait_until="networkidle")
        page.add_script_tag(content=RECORDER)
        page.click("#start-date-month-0"); page.wait_for_timeout(500); page.keyboard.press("Enter"); page.wait_for_timeout(500)
        page.click("#start-date-month-1") if page.locator("#start-date-month-1").count() else None
        page.click("#end-date-month-0"); page.wait_for_timeout(500)
        page.locator("[role=option]", has_text="March").first.click(); page.wait_for_timeout(500)
        cap = page.evaluate("globalThis.__internshipApplyRecorder.capture({kind:'check'})")
        month = next((f for f in cap["fields"] if f["id"] == "start-date-month-0"), {})
        check("live Greenhouse: dropdown answer captured", month.get("value") == "January")
        acts = [a for m in page.evaluate("window.__sent") for a in m["capture"]["actions"]] + cap["actions"]
        check("live Greenhouse: dropdown opened by click on its field is logged",
              any(a["kind"] == "click" and "Start date month" in a["field"] for a in acts))
        check("live Greenhouse: Enter key choice logged", any(a["kind"] == "key" and a["key"] == "Enter" for a in acts))
        check("live Greenhouse: option click logged with its text",
              any(a["kind"] == "click" and a["role"] == "option" and a["text"] == "March" and "End date month" in a["list"] for a in acts))
        print("sample live actions:", json.dumps(acts[-3:])[:600])

        page = browser.new_page(); page.add_init_script(STUB)
        page.goto(LIVE, wait_until="networkidle"); page.wait_for_timeout(1500)
        page.click("[data-automation-id='adventureButton']"); page.wait_for_timeout(2500)
        page.click("[data-automation-id='autofillWithResume']"); page.wait_for_timeout(5000)
        page.fill("[data-automation-id='email']", "fake.person@example.com")
        page.fill("[data-automation-id='password']", "Fake-Pass-123!")
        page.add_script_tag(content=RECORDER)
        cap = page.evaluate("globalThis.__internshipApplyRecorder.capture({kind:'check'})")
        check("live: active step read", cap["activeStep"] == "Create Account/Sign In")
        check("live: email captured", any(f["value"] == "fake.person@example.com" for f in cap["fields"]))
        check("live: password only in the Keychain handoff", "Fake-Pass-123!" not in json.dumps({k: v for k, v in cap.items() if k != "credentials"}) and cap["credentials"] == [{"value": "Fake-Pass-123!"}])
        check("live: capture under 1 MB", len(json.dumps({"capture": cap}).encode()) < 1_000_000)
        print(f"live capture: {len(cap['fields'])} fields, {len(cap['html'])} html chars")
    browser.close()

sys.exit(1 if failures else 0)
