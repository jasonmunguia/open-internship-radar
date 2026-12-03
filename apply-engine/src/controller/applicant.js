// Everything about the person applying lives in ONE file: config/applicant.json.
// Identity (which email is which track), resume naming, the employer codes the resume
// pipeline orders by, and the paths to the applicant's own answer policy and transcript.
// No other module may hardcode a name, an email, or a personal path: read them from here.
//
// Lookup order: $APPLY_ENGINE_CONFIG, then config/applicant.json, then
// config/applicant.example.json (so a fresh clone runs its tests before anyone fills it in).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export function expandHome(path) {
  return typeof path === "string" && (path === "~" || path.startsWith("~/")) ? join(homedir(), path.slice(1)) : path;
}

export function applicantConfigPath(environment = process.env) {
  if (environment.APPLY_ENGINE_CONFIG) return expandHome(environment.APPLY_ENGINE_CONFIG);
  const own = join(ROOT, "config", "applicant.json");
  return existsSync(own) ? own : join(ROOT, "config", "applicant.example.json");
}

export function loadApplicant(path = applicantConfigPath()) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const tracks = {};
  for (const track of ["edu", "personal"]) {
    const row = raw.tracks?.[track];
    if (!row || typeof row.resumeEmail !== "string") throw new TypeError(`applicant config: tracks.${track}.resumeEmail is required`);
    tracks[track] = Object.freeze({
      resumeEmail: row.resumeEmail.toLowerCase(),
      identityEmails: Object.freeze([...(row.identityEmails ?? [row.resumeEmail])].map(email => email.toLowerCase()))
    });
  }
  return Object.freeze({
    fileNamePrefix: raw.fileNamePrefix,
    tracks: Object.freeze(tracks),
    eduEmailPattern: new RegExp(raw.eduEmailPattern, "i"),
    resumeOrgs: Object.freeze({
      experience: Object.freeze([...(raw.resumeOrgs?.experience ?? [])]),
      projects: Object.freeze([...(raw.resumeOrgs?.projects ?? [])])
    }),
    organizationAliases: Object.freeze((raw.organizationAliases ?? []).map(pair => Object.freeze([...pair]))),
    paths: Object.freeze({
      answerPolicy: expandHome(raw.paths?.answerPolicy),
      transcript: expandHome(raw.paths?.transcript)
    }),
    resume: loadResumeMode(raw.resume)
  });
}

// How the resume for a run is produced. "tailor" (default) runs the JD-tailoring pipeline,
// which needs a resume system on disk (see apply-engine/README.md). "file" attaches the
// applicant's own one-page PDF per email track: no pipeline, works on a fresh clone.
function loadResumeMode(raw = {}) {
  const mode = raw?.mode ?? "tailor";
  if (mode === "tailor") return Object.freeze({ mode });
  if (mode !== "file") throw new TypeError(`applicant config: resume.mode must be "tailor" or "file", got ${JSON.stringify(mode)}`);
  const year = raw.graduationYear;
  if (!Number.isSafeInteger(year)) throw new TypeError("applicant config: resume.graduationYear is required in file mode");
  const files = {};
  for (const track of ["edu", "personal"]) {
    if (typeof raw.files?.[track] !== "string") throw new TypeError(`applicant config: resume.files.${track} is required in file mode`);
    files[track] = expandHome(raw.files[track]);
  }
  return Object.freeze({ mode, graduationYear: year, files: Object.freeze(files) });
}

export const APPLICANT_CONFIG_PATH = applicantConfigPath();
// True when no applicant has been configured (the example placeholders are in use). Tests
// that read the applicant's own files (resumes, transcript) skip then, even on a machine
// that happens to hold someone's real files at the default paths.
export const APPLICANT_IS_EXAMPLE = APPLICANT_CONFIG_PATH.endsWith("applicant.example.json");
export const APPLICANT = loadApplicant(APPLICANT_CONFIG_PATH);

// Which email track an address belongs to: the school pattern decides.
export function trackForEmail(email, applicant = APPLICANT) {
  return applicant.eduEmailPattern.test(String(email).trim()) ? "edu" : "personal";
}
