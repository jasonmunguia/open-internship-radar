import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, open, readFile, realpath, stat } from "node:fs/promises";
import { constants as fsConstants, existsSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { APPLICANT } from "./applicant.js";

const TRANSCRIPT_PATH = APPLICANT.paths.transcript;
const TRANSCRIPT_LABEL = "Current Transcript.pdf";
const MAX_PROBE_OUTPUT_BYTES = 8 * 1024 * 1024;
const PDF_PROBE = String.raw`
import json
import sys
import fitz

document = fitz.open(sys.argv[1])
try:
    if not document.is_pdf or document.page_count < 1:
        raise ValueError("not a readable PDF")
    text = "\n".join(page.get_text() for page in document)
    print(json.dumps({"pageCount": document.page_count, "text": text}))
finally:
    document.close()
`;

function failPdf(path, cause) {
  const error = new Error(`PDF inspection failed for ${basename(String(path))}.`);
  if (cause !== undefined) error.cause = cause;
  return error;
}

// The probe needs PyMuPDF, which only the framework Python has. Never rely on PATH: Arc launched
// from the Dock gives the native host the system PATH, whose python3 (3.9) lacks PyMuPDF, and a
// gated resume then failed "PDF inspection" (2026-10-02, Salesforce run).
const FRAMEWORK_PYTHON = "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3";
export function pdfProbePython(environment = process.env, exists = existsSync) {
  if (environment.APPLICATION_PYTHON_PATH) return environment.APPLICATION_PYTHON_PATH;
  return exists(FRAMEWORK_PYTHON) ? FRAMEWORK_PYTHON : "python3";
}

function runPdfProbe(path) {
  return new Promise((resolveProbe, rejectProbe) => {
    const child = spawn(pdfProbePython(), ["-c", PDF_PROBE, path], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout = [];
    let stdoutBytes = 0;
    let settled = false;

    function rejectOnce(cause) {
      if (settled) return;
      settled = true;
      rejectProbe(failPdf(path, cause));
    }

    child.once("error", rejectOnce);
    child.stdout.on("data", chunk => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_PROBE_OUTPUT_BYTES) {
        child.kill();
        rejectOnce(new Error("PDF probe output exceeded its limit."));
        return;
      }
      stdout.push(chunk);
    });
    child.once("close", code => {
      if (settled) return;
      if (code !== 0) {
        rejectOnce(new Error(`PDF probe exited ${code}.`));
        return;
      }
      try {
        const result = JSON.parse(Buffer.concat(stdout).toString("utf8"));
        if (!Number.isInteger(result.pageCount) || result.pageCount < 1 || typeof result.text !== "string") {
          throw new TypeError("PDF probe returned invalid metadata.");
        }
        settled = true;
        resolveProbe(result);
      } catch (error) {
        rejectOnce(error);
      }
    });
  });
}

export async function inspectPdf(path) {
  if (typeof path !== "string" || extname(path).toLowerCase() !== ".pdf") {
    throw failPdf(path);
  }

  const absolutePath = resolve(path);
  try {
    await access(absolutePath, fsConstants.R_OK);
    const canonicalPath = await realpath(absolutePath);
    const metadata = await stat(canonicalPath);
    if (!metadata.isFile()) throw new TypeError("PDF path is not a file.");

    const handle = await open(canonicalPath, "r");
    try {
      const signature = Buffer.alloc(5);
      const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
      if (bytesRead !== signature.length || signature.toString("ascii") !== "%PDF-") {
        throw new TypeError("File does not have a PDF signature.");
      }
    } finally {
      await handle.close();
    }

    const [contents, probe] = await Promise.all([
      readFile(canonicalPath),
      runPdfProbe(canonicalPath)
    ]);
    return Object.freeze({
      path: canonicalPath,
      label: basename(canonicalPath),
      sha256: createHash("sha256").update(contents).digest("hex"),
      sizeBytes: contents.length,
      pageCount: probe.pageCount,
      text: probe.text
    });
  } catch (error) {
    if (error?.message?.startsWith("PDF inspection failed")) throw error;
    throw failPdf(absolutePath, error);
  }
}

export async function prepareCanonicalTranscript() {
  const inspected = await inspectPdf(TRANSCRIPT_PATH);
  if (inspected.label !== TRANSCRIPT_LABEL) throw new Error("Canonical transcript label changed.");
  return Object.freeze({
    path: inspected.path,
    canonicalRealpath: inspected.path,
    label: TRANSCRIPT_LABEL,
    sha256: inspected.sha256,
    sizeBytes: inspected.sizeBytes,
    pageCount: inspected.pageCount,
    immutable: true
  });
}

function attachmentDescriptors(job) {
  const groups = [
    ["field", job?.fields],
    ["question", job?.questions],
    ["fileControl", job?.fileControls]
  ];
  return groups.flatMap(([kind, items]) => {
    if (!Array.isArray(items)) return [];
    return items.map(item => {
      if (typeof item === "string") return { kind, text: item };
      if (item === null || typeof item !== "object") return { kind, text: "" };
      const text = [item.label, item.name, item.question, item.semanticKey]
        .filter(value => typeof value === "string")
        .join(" ");
      return { kind, text };
    });
  });
}

function affirmativelyRequestsTranscript(descriptor) {
  const clauses = descriptor.text.replace(/[_-]+/g, " ").split(/[.;!?]+/);
  return clauses.some(rawClause => {
    const clause = rawClause.trim();
    if (!/\btranscript\b/i.test(clause)) return false;
    if (/\b(?:no|without)\b.{0,35}\btranscript\b|\bdo\s+not\b.{0,35}\btranscript\b|\btranscript\b.{0,35}\bnot\s+required\b/i.test(clause)) {
      return false;
    }
    if (descriptor.kind === "fileControl") return true;
    if (/^(?:academic\s+|official\s+|unofficial\s+)?transcript$/i.test(clause)) return true;
    return /\b(?:upload|attach|provide|submit)\b.{0,50}\btranscript\b|\btranscript\b.{0,50}\b(?:required|requested|upload|attach|provide|submit)\b/i.test(clause);
  });
}

export function attachmentPlan(policy, job) {
  const transcriptRequested = attachmentDescriptors(job)
    .some(affirmativelyRequestsTranscript);
  if (!transcriptRequested) return { transcript: null };

  if (policy?.attachments?.transcript === undefined) {
    throw new Error("Transcript was requested but no transcript policy is configured.");
  }
  if (!existsSync(TRANSCRIPT_PATH) || !statSync(TRANSCRIPT_PATH).isFile()) {
    throw new Error("Transcript was requested but the canonical transcript file is unavailable.");
  }

  return {
    transcript: {
      path: TRANSCRIPT_PATH,
      label: TRANSCRIPT_LABEL
    }
  };
}
