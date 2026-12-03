// When a run stops, save what the page looked like so the stop can become a test case.
// Read-only: it never clicks or types. No field values and no passwords are captured,
// only page structure (headings, automation ids, buttons, field labels, sanitized HTML).

// Runs inside the page via chrome.scripting.executeScript, so it must be self-contained.
function readFailurePage() {
  const text = (value, limit = 300) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";
  const shown = element => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const parentId = element => element.parentElement?.closest("[data-automation-id]")?.getAttribute("data-automation-id") ?? "";
  const clone = document.documentElement.cloneNode(true);
  clone.querySelectorAll("script, style, noscript, link, meta, svg").forEach(node => node.remove());
  clone.querySelectorAll("input, textarea").forEach(node => { node.removeAttribute("value"); node.textContent = ""; });
  clone.querySelectorAll("*").forEach(node => {
    for (const name of ["value", "style", "class", "srcdoc"]) node.removeAttribute(name);
  });
  const html = clone.outerHTML;
  return {
    url: location.href,
    title: document.title,
    capturedAt: new Date().toISOString(),
    trigger: "run-stopped",
    viewport: { width: innerWidth, height: innerHeight, scrollY: Math.round(scrollY) },
    headings: [...document.querySelectorAll("h1, h2, h3, legend, [role='heading']")].map(node => text(node.innerText)).filter(Boolean).slice(0, 40),
    automationIds: [...new Set([...document.querySelectorAll("[data-automation-id]")].map(node => node.getAttribute("data-automation-id")))].slice(0, 400),
    buttons: [...document.querySelectorAll("button, [role='button'], a, input[type='submit'], input[type='button']")]
      .filter(shown).slice(0, 150).map(node => ({
        tag: node.tagName.toLowerCase(),
        label: text(node.innerText || node.getAttribute("aria-label") || node.getAttribute("value") || "", 120),
        automationId: node.getAttribute("data-automation-id") ?? "",
        parentAutomationId: parentId(node),
        href: node.tagName === "A" ? text(node.getAttribute("href") ?? "", 300) : "",
        disabled: node.disabled === true || node.getAttribute("aria-disabled") === "true"
      })).filter(button => button.label),
    fields: [...document.querySelectorAll("input, select, textarea, [role='combobox'], [aria-haspopup='listbox']")]
      .filter(node => !["hidden", "submit", "button", "image", "reset", "password"].includes((node.getAttribute("type") ?? "").toLowerCase()))
      .slice(0, 200).map(node => ({
        tag: node.tagName.toLowerCase(),
        type: (node.getAttribute("type") ?? "").toLowerCase(),
        label: text(node.getAttribute("aria-label") || node.labels?.[0]?.innerText
          || node.closest("[data-automation-id^='formField'], fieldset")?.querySelector("label, legend")?.innerText || node.getAttribute("name") || ""),
        automationId: node.closest("[data-automation-id]")?.getAttribute("data-automation-id") ?? "",
        required: node.required === true || node.getAttribute("aria-required") === "true",
        visible: shown(node)
      })),
    html: html.slice(0, 500000),
    truncated: html.length > 500000
  };
}

const CODE = /^[A-Z][A-Z0-9_]{0,127}$/;

// Best effort: a closed tab or a page that blocks scripts just means no capture.
export async function captureFailure(chromeApi, { tabId, runId, code, detail, sendNative }) {
  if (!Number.isInteger(tabId) || typeof sendNative !== "function" || !CODE.test(code ?? "")) return false;
  try {
    const [frame] = await chromeApi.scripting.executeScript({ target: { tabId }, func: readFailurePage });
    const capture = frame?.result;
    if (!capture || typeof capture !== "object") return false;
    const reply = await sendNative("RECORD_FAILURE", {
      runId: String(runId ?? "").slice(0, 128),
      code,
      ...(typeof detail === "string" && detail ? { detail: detail.slice(0, 900) } : {}),
      capture
    });
    return reply?.saved === true;
  } catch {
    return false;
  }
}

export const FAILURE_PAGE_READER = readFailurePage;
