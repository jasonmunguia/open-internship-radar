import { explainStop } from "./stop-reasons.js";

const PREFIX = "internship-apply";
const NOTICES = Object.freeze({
  exception: run => {
    const { what, next } = explainStop(run.exception);
    return { title: "Application run stopped", message: `${run.job?.title ?? "Application"}: ${what} ${next} (${run.exception ?? "no code"})` };
  },
  ready_for_user_submit: run => ({ title: "Ready for you to submit", message: `${run.job?.title ?? "Application"}: review it and click Submit yourself.` }),
  reconciliation_required: run => ({ title: "Application needs a check", message: `${run.job?.title ?? "Application"}: confirm whether it was submitted.` })
});

export function runNotice(run) {
  return NOTICES[run?.state]?.(run) ?? null;
}

// Desktop notifications are best effort: a denied or missing API never affects a run.
export function createNotifier(chromeApi) {
  return async function notify({ tabId, title, message }) {
    if (typeof chromeApi?.notifications?.create !== "function") return false;
    try {
      await chromeApi.notifications.create(`${PREFIX}:${tabId}:${Date.now()}`, {
        type: "basic",
        iconUrl: chromeApi.runtime.getURL("icon-128.png"),
        title: String(title).slice(0, 120),
        message: String(message).slice(0, 240),
        priority: 2,
        requireInteraction: true
      });
      return true;
    } catch {
      return false;
    }
  };
}

export async function focusNotifiedTab(chromeApi, notificationId) {
  const match = /^internship-apply:(\d+):/.exec(String(notificationId));
  if (!match) return false;
  try {
    const tab = await chromeApi.tabs.get(Number(match[1]));
    await chromeApi.windows.update(tab.windowId, { focused: true });
    await chromeApi.tabs.update(tab.id, { active: true });
    return true;
  } catch {
    return false;
  }
}
