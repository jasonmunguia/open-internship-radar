# Internship Apply Engine

Original Arc extension and local controller for completing a user-selected
internship application with one explicit identity. The operator opens a supported job,
clicks **EDU APPLY** or **PERSONAL APPLY**, and keeps working while the application runs in
a separate Arc window. During calibration, the engine stops at the final review page and
never clicks the employer's final submission control.

The shipped runtime has no third-party npm dependencies and does not use Playwright. The
Arc extension drives the live page with Manifest V3 APIs; a Node controller owns policy,
credentials, resume preparation, mailbox verification, and the append-only run journal.

## Quick start: bring your own config (15 minutes)

1. **Who you are.** `cp config/applicant.example.json config/applicant.json` and fill in your
   resume email per track (`edu` = school address, `personal` = everything else), the
   school-email pattern, and your resume PDF path per track. Leave `resume.mode` as `"file"`:
   the engine attaches your own one-page PDF, no resume pipeline needed.
2. **Your answers.** `mkdir -p ~/.internship-apply && cp config/answers.example.json
   ~/.internship-apply/answers.json`, then replace every placeholder with your real answers
   (contact details, education, work authorization, disclosure preferences). Anything you leave
   out, the engine stops and asks instead of guessing.
3. **Your password stem.** One Keychain entry (see *Configure secrets*). Each site's password is
   derived from it and stored in Keychain per site; nothing is written to disk.
4. **Your model (optional).** `{ "provider": "claude" }` in
   `~/Library/Application Support/InternshipApply/model.json` uses your Claude Code
   subscription for the questions the answer bank can't settle. No model = those questions stop
   for you.
5. **Install.** `npm test`, then `node scripts/install-native-host.mjs`, then load `extension/`
   unpacked in Dia, Arc, or Chrome and restart the browser once (see *Verify and install*).
6. **Apply.** Open any posting, click the extension, tap **APPLY**.

`resume.mode: "tailor"` swaps step 1's PDF for per-job tailoring. It needs a resume system on
disk (`~/Desktop/Resumes/` with `variants/bullets.md`, the `scripts/` gate scripts, and a
`resume-delivery` skill); see *Resume decisions*.

## Current boundary

- One click starts one identity-specific application. A second application requires a
  separate click with the other identity.
- Recognized ATS (applicant tracking system) families are Workday, Greenhouse, Lever,
  Ashby, and SmartRecruiters.
- All five families have synthetic adapter and workflow coverage. The observed Workday
  flow also has recording-derived fixtures. Every ATS remains in live calibration until
  it has completed enough real review-mode runs without a material correction.
- The engine can create or reuse an account, handle a matching email link or code, fill
  known fields, upload the selected resume and requested transcript, traverse pages, and
  produce a bounded review report.
- CAPTCHA, SMS codes, authenticator codes, unsupported questions, ambiguous controls, and
  missing evidence stop the run with a typed exception.
- Final submission is user-only during the first 15–20 accepted runs. The passive
  observer records a user click and confirmation evidence; extension code has no path
  that actuates the final Submit control in review mode.

## Runtime shape

```text
Arc popup (EDU APPLY / PERSONAL APPLY)
                 |
                 v
Manifest V3 background worker ---- dedicated Arc application window
                 |                              |
                 |                              v
                 |                 deterministic DOM field engine
                 |                 + exact file attachment over CDP
                 v
Node native-messaging controller
  |-- private answer policy
  |-- macOS Keychain credentials
  |-- resume selection and evidence-bound tailoring
  |-- Composio Gmail verification
  `-- SQLite application journal
```

CDP (Chrome DevTools Protocol) is used only for a browser-owned operation that ordinary
page JavaScript cannot perform safely: binding an exact local file to the already proven
file input. Normal field work uses the page DOM (Document Object Model) and verifies each
committed value by reading it back after the page settles.

## Prerequisites

- macOS with Arc and Node.js 24 or newer.
- `config/applicant.json`: who is applying. Copy `config/applicant.example.json` and fill in
  the resume file-name prefix, the resume email per track (`edu`, `personal`) plus every
  spelling of it a form may carry, the school-email pattern that marks the `edu` track, the
  resume org codes in page order, organization aliases, and the two paths below. The file is
  git-ignored; `$APPLY_ENGINE_CONFIG` points elsewhere. Without it the engine runs on the
  example placeholders (enough for the test suite, not for a real application).
- The private application policy at `paths.answerPolicy` (or `$APPLICATION_POLICY_PATH`).
- `resume.mode: "file"`: one one-page resume PDF per track at `resume.files`.
- `resume.mode: "tailor"` only: resume sources in `~/Desktop/Resumes/variants/src/`, rendered
  PDFs in `~/Desktop/Resumes/variants/rendered/`, and the evidence inventory at
  `~/.agents/skills/resume-system/context/master_experience.json`.
- Transcript at `paths.transcript` (only used when a form asks for one).
- Optional: authenticated Composio Gmail connections, so the engine can read verification
  codes and links itself. Without them, a run stops at an email-verification step.

No applicant secret belongs in this repository, extension storage, or `model.json`.

## Configure secrets

Store the approved password stem in Keychain. Passing `-w` as the last option makes the
`security` command prompt for the value instead of writing it into shell history:

```bash
/usr/bin/security add-generic-password -U \
  -s internship-apply-password-stem -a default -w
```

When a site requires a longer password, the controller appends `1`, then `2`, then `3`,
and so on through `0`, repeating the sequence until the live minimum length is satisfied.
Each accepted site password is stored separately by employer host and identity track.

For high-volume use, store an OpenAI API key in Keychain:

```bash
/usr/bin/security add-generic-password -U \
  -s internship-apply-model -a openai-api-key -w
```

Then create `~/Library/Application Support/InternshipApply/model.json`:

```json
{
  "provider": "openai",
  "selectionModel": "gpt-5.6-luna",
  "selectionEffort": "low",
  "tailoringModel": "gpt-5.6-sol",
  "tailoringEffort": "medium"
}
```

The direct API route is billed to the API account and does not consume the Codex
five-hour allowance. Requests use strict JSON-schema output, disable tools, set
`store: false`, and send only the bounded job and resume evidence needed for the decision.
Deterministic applications make no model request.

One tool-free local command adapter is also available:

```json
{ "provider": "claude" }
```

When `model.json` is absent, the provider defaults to `none`, so every ambiguous resume
decision stops rather than calling a model. The OpenAI API route supplies the Codex-family
model option without exposing local filesystem tools or consuming the Codex five-hour
allowance. Configuration may also
come from `APPLICATION_MODEL_PROVIDER`, `APPLICATION_SELECTION_MODEL`,
`APPLICATION_TAILORING_MODEL`, `APPLICATION_SELECTION_EFFORT`, and
`APPLICATION_TAILORING_EFFORT`, though a GUI-launched native host should use the file and
Keychain because it does not inherit an interactive shell reliably.

## Verify and install

From this repository:

```bash
npm test
npm run check
node scripts/install-native-host.mjs --dry-run
node scripts/install-native-host.mjs
```

The installer derives the stable extension ID from the public key in
`extension/manifest.json`, probes the native host with its exact GUI launch environment,
and writes the same restricted native-messaging manifest to Arc's application directory
plus the Chromium and Chrome compatibility directories Arc checks on macOS. Every copy
allows only this extension's stable ID and launches the same local controller.

In Arc:

1. Open `arc://extensions`.
2. Enable Developer mode.
3. Choose **Load unpacked** and select this repository's `extension/` directory.
4. Pin **Internship Apply Engine** if desired.
5. Fully quit and reopen Arc once after the native host is installed. Arc discovers a
   newly installed native-messaging host only when the browser process starts.

The manifest key keeps the extension ID stable across reloads. If the extension is loaded
from a different copy of the repository, rerun the native-host installer from that copy.

## How answers are decided (v2, 2026-10-01)

Every field goes through three tiers, in order, and the first tier that produces one
unambiguous answer wins. Nothing is ever guessed.

1. **Semantic vocabulary** (`extension/content/field-model.js`): identity, address, phone,
   education, disclosures, eligibility — compiled from the private answer policy.
2. **Recorded answers** (`recorded_answers` in the policy file, compiled to
   `answers.recorded`): the applicant's actual responses from 23 recorded applications, each with
   the exact question text it was seen under plus bounded patterns and guards. Employer-
   scoped entries beat global ones. Recorded answers win over inferred ones.
3. **Question resolver** (`src/controller/question-resolver.js`): required questions that
   neither tier covers are batched into one Haiku call per page, grounded only in the answer
   bank. A proposal is accepted at ≥0.9 confidence and, for choice controls, only when it is
   one of the page's options. Accepted answers become employer-scoped recorded entries.
   Essays are never answered.

Work history and education are typed from the structured resume profile
(`plan.resume.structured`, parsed from the same `.tex` that produced the PDF) by
`extension/content/sections.js`: titles, companies, "City, ST" locations, month/year dates,
current flags, and bullet descriptions with their "•" marks. Entries are added or removed to
match the resume. Workday's parser output is overwritten, never trusted.

Custom widgets (`extension/content/widgets.js`): react-select comboboxes (Greenhouse),
Workday popup selects and prompt multiselects, date spinbuttons, and ARIA toggles are
opened, selected by exact option text, and read back.

### Recording manual applications

**RECORD MY APPLICATION** in the popup captures each page of an application you fill by
hand (fields, answers, options, action log, sanitized HTML; passwords go to Keychain) into
`~/Desktop/Applications for workday extension to learn from/captures/<session>/`. Recordings
are the ground truth for every rule above.

### Verification tools

```bash
npm test                                            # 519 unit and fixture tests
node scripts/dump-replay-plan.mjs /tmp/plan.json    # real compiled plan + structured resume
python3 test/browser/replay.py /tmp/plan.json --ats workday   # replay all recorded pages
python3 test/browser/check-widgets.py --live        # widget drivers; live Greenhouse form
python3 test/browser/check-sections.py /tmp/plan.json --live  # work history fill, live
python3 test/browser/check-recorder.py --live       # recorder capture and redaction
```

The `--live` checks use the public Coinbase Greenhouse form and a logged-out Workday page;
they fill fields and never submit.

### Reloading the extension in Arc (read this before trusting any fix)

Arc keeps executing the **old background worker** after a file change, even though it serves
the new files. `chrome.runtime.reload()` from an extension page and the arc://extensions
reload button do not reliably replace the running worker. What works: call
`chrome.runtime.reload()` **inside the service worker** over CDP, then prove it by reading the
running script source, not the served file:

```bash
python3 ~/.claude/skills/arc-browser/arc.py ensure          # once per Arc session
python3 scripts/arc-reload-extension.py                     # reloads and verifies
```

A fix is not live until that script prints `running worker has new code: True`.

## Pre-fetched form questions (2026-11-29)

When a run starts, the controller reads the application form's questions from the ATS's public
data while the resume is being tailored: Greenhouse (`boards-api ... ?questions=true`), Ashby
(the hosted page's own GraphQL form query) and Workable (`/api/v1/jobs/<shortcode>/form`).
Lever's public API publishes no questions, and Workday shows them only after sign-in, so those
record `questions: unknown` and the run continues as before.

Each question is answered from the recorded answer bank, then the compiled policy, through the
same matcher the page uses. Written prompts the bank cannot settle get one batched draft on the
tailoring model (`question_drafting`), grounded only in `bullets.md`: at most 150 words, no
semicolons, no stated weakness, no links the evidence lacks. Pronouns, internship counts, role
preferences and other facts are never drafted; they are listed as unanswered.

The result is written to `questions.json` in the run's `applications/<date>-<company>-<role>/`
folder, with each answer's source (`bank`, `policy`, `drafted`, `unanswered`). The review page
lists every question, marks drafts, and names the unanswered ones. To answer or change one before
the form is reached, edit its `answer` (and set `source` to anything but `unanswered`) in
`questions.json`: when the page cannot place a question, the controller re-reads that file and
uses its answer, by exact normalized label, before asking the model. Drafts are also typed on the
first pass. Final submission stays with the applicant.

Standalone check: `node src/controller/form-questions.js <posting url> [...]`.

## Run an application

1. Open a supported HTTPS job posting or its application page in the everyday Arc profile.
2. Open the extension and click exactly one of **EDU APPLY** or **PERSONAL APPLY**.
3. The current tab moves into the durable application window. The window is created with
   `focused: false`; the engine does not deliberately focus it while the main Arc window
   is in use.
4. Reopen the popup for compact progress. Its ring rotates while the engine is working
   and the stage label advances through **Starting**, **Checking**, **Account Ready**,
   **Resume Ready**, **Filling Form**, and **Verifying**. When proof is complete, the
   extension shows **Review Ready**, opens a review report, and leaves the employer page
   on its final review step.
5. Inspect the employer form, then click Submit yourself during calibration.

The review report lists the bound job, identity track, exact resume filename and SHA-256
hash, transcript proof when requested, verified semantic fields, residual count, and the
single enabled final action. A run with any unresolved required field never reaches this
state.

## Resume decisions

Standing variants are chosen first by graduation-year requirement, identity track, and
role family; ambiguous selection uses the cheap configured model. **Every run is then
tailored** by the stronger configured model (Opus 5.5, `tailoringEffort` medium) — a
decisive role match only picks the variant, it never skips tailoring. Tailoring starts the
moment EDU/PERSONAL APPLY is tapped (`WARM_RESUME`, while the posting is still on screen) so
the PDF is ready by the upload step; `PREPARE_PAGE` awaits the same preparation. Measured on
a real HP posting: Opus ~30–55 s, whole preparation ~55 s.

Tailoring contract (grounded rewrite, `src/controller/tailoring.js`): the model receives
the posting, each editable experience bullet as plain text (with its `start`/`end`/`expected`
span and any hyperlinked phrases), and the `complete` entries of the private evidence
inventory. It returns plain-prose replacements, which the controller accepts only if:

- no LaTeX, backslashes, braces, or first person ("I", "me", "my");
- every number already appears in that bullet or in verified evidence for the same
  organization, and every capitalized name already appears on the resume or in evidence
  (no new facts, no rounding, no funnel-stage escalation);
- each hyperlinked phrase survives verbatim (the link is re-attached at apply time);
- the replacement is no longer than the original (the standing resumes already fill the
  page; +3.5% measured as a second page);
- the compiled snapshot is one page, shows the selected email and graduation year, and
  contains each tailored claim exactly once (matched on letters and digits, because PDF text
  extraction loses ligatures, hyphenation, and dash/quote forms).

A two-page compile is retried once with a 90% length budget. Organization names on
`\orgline` are canonicalized without descriptors ("Acme (\$8M raised) -- …" → `acme`).
Snapshots live in `~/Desktop/Resumes/applications/<date>-<company>-<title>/<track>-<variant>-<year>[-N]/`;
a retry the same day gets `-2`, `-3`, … instead of failing.

## Persistence and recovery

The controller stores run state in
`~/Library/Application Support/InternshipApply/journal.sqlite`. Arc storage keeps bounded
tab/window bindings and the passive user-submit latch. Passwords and API keys remain in
Keychain. A disconnect after the user clicks Submit enters reconciliation instead of
retrying the submission.

## Development rules

- Run `npm test` for the full behavior suite and `npm run check` for syntax validation.
- Keep live trials in review mode. Never add a final-submit actuator before the calibration
  gate and its evidence are explicitly accepted.
- Add an ATS behavior from observed requirements and original fixtures. Do not import
  competitor source, selector tables, taxonomies, or generated files.
- `ALTERNATIVES.md` records the prior-art evaluation and the requirements learned from it.

## License

Part of open-internship-radar and released under its Apache-2.0 license (see the
repository root `LICENSE` and `NOTICE`).
