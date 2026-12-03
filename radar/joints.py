"""THE REGISTRY OF LLM JOINTS — every place this system exercises model judgment.

"Deterministic spine, LLM at the joints" is the system's most important architectural
rule, and until 2026-08-09 it lived only as prose in TOOLS.md and METHODOLOGY.md. This
file IS the rule, encoded: every model call reads its config from here and goes through
run_joint(), and tests/test_joints.py fails the moment a CLI call appears that is not
registered. A new joint requires a deliberate entry in this dict — it cannot appear by
accident. (The registry earned its keep the day it was written: building it surfaced a
fifth joint, source_heal, that the original prose inventory had forgotten.)

Model selection rule, with its incident: MATCH THE MODEL TO THE JOB. Scoring rows
against a fixed profile is a small-model task; invoking a frontier model made it slower
than its own timeout, so every batch failed, every failure silently fell back to keyword
scores, and the feature had NEVER run across 1,313 rows while looking implemented.
Fixed schema + mechanical judgment -> small model. Open-ended research, disambiguation,
or writing -> larger model. ALWAYS set the model explicitly; never inherit a default.

Timeouts are a real parameter, not a constant: set them from observed batch time (~30x),
and cap rather than disable — an uncapped hang costs the whole day's run, because the
digest's sent-today guard blocks every hourly retry too.
"""
import os, shutil, subprocess

CLAUDE = os.path.expanduser("~/.local/bin/claude")
if not os.path.exists(CLAUDE):
    CLAUDE = shutil.which("claude") or "claude"

JOINTS = {
    "eligibility": {
        "model": os.environ.get("IR_ELIGIBILITY_MODEL", "opus"),
        "timeout": 1800, "batch": 10,
        "argv_extra": ["--output-format", "text"],
        "contract": "returns {eligible, why}; may ONLY remove the impossible; defaults "
                    "to eligible when unsure; never expresses preference",
    },
    "slug_resolve": {
        "model": "opus", "timeout": 900,
        "argv_extra": ["--permission-mode", "bypassPermissions"],
        "contract": "returns {company: slug}; every answer re-verified through the same "
                    "gates as a guessed slug; omission is correct, guessing is not",
    },
    "discovery": {
        "model": "opus", "timeout": 900,
        "argv_extra": ["--permission-mode", "bypassPermissions"],
        "contract": "returns postings actually seen; never constructs plausible URLs; "
                    "empty array is a valid answer",
    },
    "calendar": {
        "model": "opus", "timeout": 1800,
        "argv_extra": ["--permission-mode", "bypassPermissions"],
        "contract": "may revise dates with a cited evidence URL; may not invent "
                    "programs; malformed output is a no-op, never a partial write",
    },
    # Weekly verdict-pattern analysis (2026-08-15): reads a week of 👍/👎 digest taps
    # joined to row facts and proposes what they imply. Needs web search for company
    # context, so it gets exactly the two web tools and nothing else — narrower than
    # the research joints above. Output is PROPOSALS ONLY; applying any of them to
    # profile.yaml is the operator's call, made in conversation, never here.
    "feedback_patterns": {
        "model": "opus", "timeout": 900,
        "argv_extra": ["--allowedTools", "WebSearch,WebFetch"],
        "contract": "reads verdict rows joined to queue facts; returns pattern proposals "
                    "as JSON, each citing its evidence rows; may web-search company "
                    "context; never edits any file; malformed output is a no-op",
    },
    # Liveness verdict on ambiguous posting pages (2026-08-22 per the operator): the last
    # resort after the GET and render layers, so it may OPEN the page itself with
    # WebFetch rather than judge a stale excerpt. Opus per the operator (2026-08-22): this
    # joint's mistakes ship expired roles into the email, so it gets the strong model.
    "liveness": {
        "model": os.environ.get("IR_LIVENESS_MODEL", "opus"),
        "timeout": 900, "batch": 5,
        "argv_extra": ["--allowedTools", "WebFetch"],
        "contract": "returns {i, status: live|dead|unsure} per row; may WebFetch each "
                    "url to check it directly; dead requires explicit closed/filled/"
                    "expired/not-found evidence; never infers from posting age; unsure "
                    "only when the page cannot be reached at all",
    },
    # Not in the original four-joint sketch — found while building this registry, which is the point.
    "source_heal": {
        "model": "opus", "timeout": 900,
        "argv_extra": ["--permission-mode", "acceptEdits"],
        "contract": "may edit ONLY the failed source's entry in sources.yaml (or remove "
                    "it and note the gap in README); must verify the fix returns jobs; "
                    "never commits",
    },
}


def run_joint(name, prompt, timeout=None, model=None, **run_kw):
    """The ONLY door to the CLI. Every model invocation in radar/ builds its argv here,
    so the registry above is the complete inventory of judgment in this system —
    tests/test_joints.py enforces that by counting call sites.

    Returns the CompletedProcess: callers parse stdout and judge output quality
    themselves, because degrading gracefully without REPORTING quality is how the
    eligibility filter died silently for days."""
    j = JOINTS[name]
    # --strict-mcp-config with no --mcp-config = load ZERO MCP servers, so headless calls
    # never boot a user-scope browser MCP (visible Chrome windows). Joints only need WebFetch/WebSearch.
    argv = ([CLAUDE, "-p", prompt, "--strict-mcp-config"] + list(j.get("argv_extra", []))
            + ["--model", model or j["model"]])
    return subprocess.run(argv, capture_output=True, text=True,
                          timeout=timeout or j["timeout"], **run_kw)


def extract_json_array(text):
    """Pull the model's JSON array out of CLI stdout.

    Slicing first-'[' .. last-']' (the old idiom) breaks whenever the model adds anything
    bracketed after the array — a second array, a "[note]" — and json.loads raises
    "Extra data". That deferred the 2026-11-15 and 11-17 digests on otherwise-good
    replies. raw_decode parses ONE value at each '[' and ignores whatever follows.
    Prefers the first array whose items are all objects (the reply shape every joint
    asks for); falls back to the first array of any shape; raises ValueError if none."""
    import json, re
    dec = json.JSONDecoder()
    first = None
    for m in re.finditer(r"\[", text or ""):
        try:
            val, _end = dec.raw_decode(text, m.start())
        except ValueError:
            continue
        if not isinstance(val, list):
            continue
        if all(isinstance(v, dict) for v in val):
            return val
        if first is None:
            first = val
    if first is not None:
        return first
    raise ValueError("no JSON array in model output: " + (text or "<empty>").strip()[:80])


def llm_available(timeout=45):
    """ACTUALLY invoke the CLI. An earlier version returned `shutil.which("claude") is
    not None` — true whenever the binary is on disk, i.e. always — so the digest's defer
    guard never fired once and degraded digests shipped for days. A capability check
    must exercise the capability, not assert its existence.

    Pins the eligibility joint's model (2026-09-02): the probe used to inherit the CLI
    default, and when that default moved to a model the installed CLI was too old for,
    the probe failed every hour while the opus joints it guards ran fine — a full day of
    "LLM unavailable" deferrals with nothing actually unavailable. Probe what you gate."""
    try:
        r = subprocess.run([CLAUDE, "-p", "Reply with exactly: OK",
                            "--model", JOINTS["eligibility"]["model"]],
                           capture_output=True, text=True, timeout=timeout, check=False)
        return "OK" in (r.stdout or "")
    except Exception:
        return False
