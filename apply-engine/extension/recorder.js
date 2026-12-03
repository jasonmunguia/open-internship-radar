// Passive capture of manual applications. Recording never reads or drives runs.
export const RECORDER_FILES = Object.freeze(["content/recorder.js"]);
const KEY = "applicationRecording";

function sessionName(time) {
  return new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
}

export function createRecorder(chrome, { sendNative, clock = Date.now } = {}) {
  let queue = Promise.resolve();
  const serial = task => (queue = queue.then(task, task));
  const load = async () => (await chrome.storage.local.get(KEY))[KEY] ?? null;
  const save = state => chrome.storage.local.set({ [KEY]: state });
  const inject = tabId => chrome.scripting.executeScript({ target: { tabId }, files: [...RECORDER_FILES] }).catch(() => []);

  return {
    start: tabId => serial(async () => {
      if (!Number.isInteger(tabId)) return { error: "INVALID_MESSAGE" };
      const state = { tabId, session: sessionName(clock()), pages: 0 };
      await save(state);
      await inject(tabId);
      return { recording: true, tabId, pages: 0 };
    }),
    stop: () => serial(async () => {
      const state = await load();
      await chrome.storage.local.remove(KEY);
      return { recording: false, pages: state?.pages ?? 0 };
    }),
    status: async () => {
      const state = await load();
      return state ? { recording: true, tabId: state.tabId, pages: state.pages } : { recording: false, pages: 0 };
    },
    // After a worker or extension restart, reattach to the tab still being recorded.
    resume: async () => {
      const state = await load();
      if (state) await inject(state.tabId);
    },
    tabUpdated: async (tabId, change) => {
      const state = await load();
      if (state?.tabId === tabId && change?.status === "complete") await inject(tabId);
    },
    capture: (capture, sender) => serial(async () => {
      const state = await load();
      if (!state) return { error: "NOT_RECORDING" };
      if (sender?.id !== chrome.runtime.id || sender?.frameId !== 0 || sender?.tab?.id !== state.tabId) return { error: "UNAUTHORIZED_SENDER" };
      if (!capture || typeof capture !== "object" || Array.isArray(capture)) return { error: "INVALID_MESSAGE" };
      const sequence = state.pages + 1;
      const reply = await sendNative("RECORD_PAGE", { session: state.session, sequence, capture });
      if (reply?.saved !== true) return { error: "RECORDING_NOT_SAVED" };
      await save({ ...state, pages: sequence });
      return { saved: true, sequence };
    })
  };
}
