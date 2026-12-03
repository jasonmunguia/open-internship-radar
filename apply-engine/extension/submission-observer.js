(function installSubmissionObserver(api) {
"use strict";

if (typeof api?.classifyAction !== "function") throw new Error("CONTENT_DEPENDENCY_MISSING");
const ACTION_SELECTOR = "button, input[type='button'], input[type='submit'], input[type='image'], [role='button']";
let reported = false;
let sending = false;
let attempts = 0;
let pendingMessage = null;
let armedBinding = null;

function compact(value, limit = 160) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function deliver() {
  if (reported || sending || !pendingMessage || attempts >= 3) return;
  sending = true;
  void chrome.runtime.sendMessage(pendingMessage).then(() => {
    reported = true;
    pendingMessage = null;
  }, () => {
    attempts += 1;
  }).finally(() => {
    sending = false;
    if (!reported && pendingMessage && attempts < 3) deliver();
  });
}

function armSubmissionObserver(binding) {
  const keys = binding && typeof binding === "object" && !Array.isArray(binding)
    ? Object.keys(binding).sort().join(",") : "";
  const currentEpoch = compact(document.documentElement?.getAttribute?.("data-internship-apply-document-epoch"), 128);
  if (keys !== "documentEpoch,employerHost,label,runId,token,track"
      || !/^[A-Za-z0-9._:-]{1,256}$/.test(binding.runId ?? "")
      || !["edu", "personal"].includes(binding.track)
      || !/^[a-z0-9.-]+$/.test(binding.employerHost ?? "")
      || !/^[A-Fa-f0-9]{64}$/.test(binding.token ?? "")
      || !/^[A-Za-z0-9_-]{32,128}$/.test(binding.documentEpoch ?? "")
      || binding.documentEpoch !== currentEpoch
      || !compact(binding.label) || compact(binding.label) !== binding.label) {
    throw new Error("INVALID_SUBMISSION_OBSERVER_BINDING");
  }
  const next = Object.freeze({ ...binding });
  if (armedBinding) {
    if (JSON.stringify(armedBinding) !== JSON.stringify(next)) throw new Error("SUBMISSION_OBSERVER_ALREADY_ARMED");
    return Object.freeze({ armed: true });
  }
  armedBinding = next;
  return Object.freeze({ armed: true });
}

function onClick(event) {
  if (reported || !armedBinding || event?.isTrusted !== true) return;
  const target = event.target?.closest?.(ACTION_SELECTOR);
  if (!target || target.disabled === true || target.getAttribute?.("aria-disabled") === "true") return;
  const classification = api.classifyAction(target);
  if (classification?.kind !== "final-submit") return;
  const label = compact(classification.signals?.join(" | "));
  const documentEpoch = compact(document.documentElement?.getAttribute?.("data-internship-apply-document-epoch"), 128);
  if (label !== armedBinding.label || documentEpoch !== armedBinding.documentEpoch) return;
  pendingMessage ??= {
    type: "SUBMISSION_CLICK_OBSERVED",
    runId: armedBinding.runId,
    track: armedBinding.track,
    employerHost: armedBinding.employerHost,
    token: armedBinding.token,
    documentEpoch,
    label
  };
  deliver();
}

document.addEventListener("click", onClick, { capture: true, passive: true });
api.armSubmissionObserver = armSubmissionObserver;

})(globalThis.InternshipApply ??= {});
