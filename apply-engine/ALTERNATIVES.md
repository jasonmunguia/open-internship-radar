# Prior-art pass — multi-profile Workday autofill (2026-08-20)

## Expanded prior-art pass — autonomous cross-ATS applications (2026-09-12)

This pass supersedes the 2026-08-20 implementation recommendation. The earlier
recommendation to take the whole `ubangura/Workday-Application-Automator` engine is
withdrawn: its repository does not contain a license file, so its code is reference
material unless its licensing is resolved.

**Target:** from a user-selected job link, create or reuse an employer account, choose
or tailor the correct resume, complete every application page, verify the committed
values, submit only when all invariants pass, and retain confirmation evidence. A later
intake module may select links from Review & Apply and Apply Now emails without changing
the application engine.

### Surfaces searched

- GitHub repository and topic search, sorted by adoption and recent activity.
- Source, architecture documents, issues, and closed pull requests for the leading
  candidates.
- npm and existing local package/tool inventory.
- Open-web failure reports for Workday, cross-origin frames, virtualized controls,
  CAPTCHA, one-time-password, upload, and background-tab behavior.
- Existing local systems: Internship Radar, the resume variant/delivery system, the
  private application-answer policy, and an Avature pilot.

Star counts were treated only as adoption signals. The two most useful application
engines below currently have almost no stars but solve harder reliability problems than
the larger generic agents.

### Candidate decisions

| Candidate | License | Functional idea observed | Rejected or constrained |
|---|---|---|---|
| [Microsoft Playwright](https://github.com/microsoft/playwright) | Apache-2.0 | Mature browser contexts, frame handling, file uploads, accessibility locators, tracing, downloads, and Chrome DevTools Protocol access | Product runtime dependency; our extension uses platform APIs directly. Playwright remains optional development-only test tooling |
| [eran-broder/playwright-server](https://github.com/eran-broder/playwright-server) | MIT | A paired Manifest V3 extension can address a normal browser profile, window, and tab | Code reuse or a runtime dependency; our bridge and pairing protocol are independently implemented |
| [ChamPro/ats-autofill](https://github.com/ChamPro/ats-autofill) | MIT | Readback, virtualized scans, and bounded repair are necessary reliability requirements | Code, selector tables, taxonomy, and plugin shell reuse; our field model and implementation start from blank files |
| [shunsukefuruyama/ats-jobs](https://github.com/shunsukefuruyama/ats-jobs) | MIT | Public ATS endpoints can validate live job data without browser rendering | Library dependency or replacement of Internship Radar; any needed endpoint client is implemented independently |
| [muhammad-saadd/applyai](https://github.com/muhammad-saadd/applyai) | MIT | ATS-specific recognition is more reliable than one generic form walker | Extractor or selector reuse, LLM-first whole-form generation, plaintext extension storage, and manual file upload/submission |
| [browserbase/stagehand](https://github.com/browserbase/stagehand) | MIT | Recovery should be bounded and invoked only after deterministic failure | Runtime dependency and primary navigation; our model returns a structured proposal that our controller validates and executes |
| `17nbist/jobApplier` | No repository license found | Configuration taxonomy, fixture-matrix ideas, phone-widget cases, and monotonic submission-state ideas as patterns only | Copying code; broad ATS claims also exceed the repository's live-verification evidence |
| `Thesirloc/job-autofill` / JobFill | No repository license found | Multi-resume chooser and hidden-file-input test cases as patterns only | Copying code; Workday support is explicitly best-effort and the workflow stops before submission |
| Emplorio | Proprietary | Adapter/fallback layering as an architectural comparison | Copying or vendoring any code |
| `ubangura/Workday-Application-Automator` | No license file; package metadata says ISC | Historical Workday section decomposition and selector ideas as patterns only | The earlier “take the entire engine” recommendation, single-profile data model, hardcoded credentials, and source reuse without a clear license grant |

### What I took from prior art, and what I left

Built after reading the code or architecture and issue history for Playwright,
playwright-server, ats-autofill, ats-jobs, ApplyAI, Stagehand, jobApplier, JobFill,
Emplorio, and the earlier Workday automator.

**Took as requirements, not code:** control a dedicated window in the applicant's authenticated
Arc profile; use ATS-aware recognition, deterministic field mapping, write-then-readback,
virtualized scans, bounded repair, API-based live-job validation where useful, fixture
tests, append-only state, and submission receipts. Every source file, protocol, selector,
taxonomy, and adapter in our product is independently authored from blank files.

**Optimized:** the extension becomes a browser actuator rather than the durable scheduler;
the local controller owns the queue in SQLite so Manifest V3 suspension cannot lose a
run. Known fields never cross a model boundary. Unknown questions are batched once.
Resume choice uses metadata and role/grade rules before any model call. Every page is
checked using the employer form's own completeness signal plus explicit readback. A
failed or uncertain submit enters reconciliation instead of being retried.

**Left:** Playwright in the production runtime; all competitor dependencies and copied
code; extension-only scheduling; LLM-per-field interaction; generic computer vision as
the normal path; a separate automation browser; optimistic “filled” claims without
readback; and automatic retries after an uncertain submission.

**The gap nobody fills:** existing tools can fill fields, or control a browser, or select
one of several resumes. None combines the applicant's exact answer policies and resume evidence
with account creation, email verification, deterministic cross-page readback, safe
submission, receipts, learning, and a durable fifty-applications-per-day queue inside his
normal Arc profile.

**Core test for every candidate:** *If I select Profile B, will Company X's Workday
description field change from Profile A's bullets to Profile B's, automatically?*

## Verified findings

| Candidate | Stars/status | Multi-profile | Workday | Core test |
|---|---|---|---|---|
| **Simplify Copilot** | commercial, mature | ONE "Profile" + many "Resumes" (their own docs separate the two nouns) | Excellent | **NO** |
| **feder-cr/Jobs_Applier_AI_Agent_AIHawk** | 30,214★, active | single `plain_text_resume.yaml` | **ZERO** — code search: linkedin 9 hits, workday/greenhouse/lever **0** | **N/A** |
| **ubangura/Workday-Application-Automator** | 75★, 17f, push 2026-06-19, Puppeteer, ISC | single `information.js` | **Real** — `fillExperience()` loops `workExperience-${n}`, fills jobTitle/company/location/dates/**description** via `data-automation-id` | **NO today / YES after fork** |
| **amgenene/workday_auto** | 11★, stale 2025-03 | single `config/profile.yaml` | form_processor + question_matcher | NO |
| Lightning Autofill / AutoFill Forms | mature extensions | **YES** (real multi-profile) | Workday is custom React components, not standard HTML inputs — native-style autofill does not bind | UNCLEAR→likely NO |
| `jasonchen270/workday-autofill` | **404 — does not exist** | — | — | stale SEO result, verified absent |

## Superseded 2026-08-20 proposal — never implemented

No code was built from this recommendation. The following was the proposed direction at
the time and is retained only to explain why the 2026-09-12 pass changed course.

**Previously proposed** — from `ubangura/Workday-Application-Automator`: the entire Workday engine.
`data-automation-id` as the selector strategy; the `workExperience-${addedWorks}` index
pattern for repeated entries; the Add-Another button fallback chain (`*="add"` then
`*="Add"`); section decomposition (signIn / createAccount / startApp / fillBasicInfo /
fillExperience / fillVoluntaryDisclosures / fillSelfIdentify); `headless: false` so the
run is watchable. Its `WorkExperience` class already carries a free-text `description`,
which is exactly the field that must differ per profile.
From **AIHawk**: the flat YAML profile schema shape (personal_information / education_details
/ experience_details) — good structure, worth mirroring.

**Left** — AIHawk entirely: 30k stars but zero Workday code, LinkedIn-only, and it
AI-generates answers, violating the deterministic-exact-text requirement.
Simplify: architecture is one master profile; multiple resumes swap the PDF, not the
structured experience text.
`amgenene/workday_auto`: 17 months stale and its `learner.py` guesses at unknown questions
— nondeterministic, same objection as AIHawk.
General multi-profile form fillers: correct profile model, wrong DOM model — they bind to
standard HTML inputs, and Workday isn't that.
`ubangura`'s single-file `information.js` and its hardcoded account password constant.

**The gap nobody fills:** every tool has either true multi-profile *or* real Workday
component handling — none has both. The Workday engine is the hard, already-solved half;
profile selection is the easy, missing half.

## Notable safety property
`ubangura/apply.js` has NO submit function — it fills and stops for manual review. That is
the "test without accidentally submitting" requirement, already satisfied by design.

## Known risk
Workday `data-automation-id` values drift between tenants; selectors are a starting point,
not a guarantee. Expect per-employer patching. Repo has no LICENSE file though package.json
declares ISC.
