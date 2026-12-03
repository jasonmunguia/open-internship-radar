import { buildStartApplyMessage, canStartApply, pageHost, statusView } from "./shared.js";
import { stopMessage } from "./stop-reasons.js";

const controls = [...document.querySelectorAll("[data-track]")];
const fields = Object.fromEntries(["host", "track", "state", "stage", "resume", "verifiedFields", "exception"].map(name => [name, document.getElementById(name === "verifiedFields" ? "verified-fields" : name)]));
const availability = document.getElementById("availability");
const progress = document.getElementById("progress");
let activeTab;
let currentStatus = { state: "idle" };
let pending = true;
let statusInFlight = false;
let closed = false;
let pollTimer;
let statusGeneration = 0;

function pollDelay() {
  return ["ready_for_user_submit", "submitted", "receipt_confirmed", "exception", "reconciliation_required"].includes(currentStatus.state) ? 10000 : 1500;
}

function render() {
  const view = statusView(activeTab, currentStatus);
  for (const [name, element] of Object.entries(fields)) element.textContent = view[name];
  progress.dataset.active = String(view.active);
  progress.dataset.tone = view.tone;
  const enabled = !pending && canStartApply(activeTab, currentStatus);
  for (const control of controls) control.disabled = !enabled;
  const code = typeof currentStatus.exception === "string" && /^[A-Z][A-Z0-9_]*$/i.test(currentStatus.exception) ? currentStatus.exception : null;
  if (currentStatus.waitingFor === "LAUNCH_NEEDS_CLICK") availability.textContent = "Waiting for you: click Apply on the job page and it takes over from there.";
  else if (currentStatus.waitingFor === "CAPTCHA_REQUIRED") availability.textContent = "Paused on a CAPTCHA. Solve it in the application window and the run continues.";
  else if (code) availability.textContent = stopMessage(code, currentStatus.exceptionDetail);
  else if (currentStatus.exception) availability.textContent = currentStatus.exception;
  else if (enabled) availability.textContent = "Choose the identity for this application.";
  else if (!pageHost(activeTab)) availability.textContent = "Open an HTTP(S) application page to start a run.";
  else if (view.active) availability.textContent = `${view.stage} — working automatically.`;
  else if (view.tone === "review") availability.textContent = "Ready for your review.";
  else if (view.tone === "complete") availability.textContent = "Application receipt confirmed.";
  else if (view.tone === "stopped") availability.textContent = "Stopped. Check the exception below.";
  else availability.textContent = "A run is already active for this tab.";
}

async function refreshStatus(initial = false) {
  if (closed || statusInFlight || (pending && !initial)) return;
  const generation = statusGeneration;
  statusInFlight = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
    if (!closed && generation === statusGeneration) currentStatus = response?.status ?? response ?? { state: "idle" };
  } catch {
    if (!closed && generation === statusGeneration) currentStatus = { state: "idle", exception: "Status unavailable. Open the extension again after the controller is ready." };
  } finally {
    statusInFlight = false;
  }
  if (!closed && generation === statusGeneration) render();
}

function scheduleStatusRefresh() {
  if (closed || pending || pollTimer || statusInFlight) return;
  pollTimer = setTimeout(async () => {
    pollTimer = undefined;
    await refreshStatus();
    scheduleStatusRefresh();
  }, pollDelay());
}

function cancelScheduledStatusRefresh() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = undefined;
}

function stopStatusRefresh() {
  closed = true;
  cancelScheduledStatusRefresh();
}

async function initialize() {
  try {
    [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await refreshStatus(true);
  } catch {
    currentStatus = { state: "idle", exception: "Status unavailable. Open the extension again after the controller is ready." };
  } finally {
    pending = false;
    render();
    scheduleStatusRefresh();
  }
}

for (const control of controls) {
  control.addEventListener("click", async () => {
    if (pending || !canStartApply(activeTab, currentStatus)) return;
    pending = true;
    statusGeneration += 1;
    cancelScheduledStatusRefresh();
    render();
    try {
      [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!canStartApply(activeTab, currentStatus)) throw new TypeError("No selectable application tab.");
      render();
      const response = await chrome.runtime.sendMessage(buildStartApplyMessage(control.dataset.track, activeTab));
      currentStatus = response?.status ?? response ?? { state: "queued", track: control.dataset.track };
    } catch (error) {
      currentStatus = { state: "idle", exception: `Could not start the run: ${error?.message ?? error}` };
    } finally {
      pending = false;
      render();
      scheduleStatusRefresh();
    }
  });
}

// Recording captures a manual application page by page; it never drives the form.
const recordButton = document.getElementById("record");
function renderRecording(state) {
  if (!recordButton) return;
  // An error here usually means Arc is still running an older background worker.
  if (state?.error) { recordButton.textContent = "RECORDING UNAVAILABLE: reload the extension"; return; }
  recordButton.textContent = state?.recording ? `STOP RECORDING (${state.pages} pages saved)` : "RECORD MY APPLICATION";
  recordButton.dataset.recording = String(state?.recording === true);
}
if (recordButton) {
  chrome.runtime.sendMessage({ type: "RECORD_STATUS" }).then(renderRecording, () => {});
  recordButton.addEventListener("click", async () => {
    recordButton.disabled = true;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const message = recordButton.dataset.recording === "true" ? { type: "RECORD_STOP" } : { type: "RECORD_START", tabId: tab?.id };
      renderRecording(await chrome.runtime.sendMessage(message));
    } finally {
      recordButton.disabled = false;
    }
  });
}

addEventListener("pagehide", stopStatusRefresh);
addEventListener("unload", stopStatusRefresh);
initialize();
