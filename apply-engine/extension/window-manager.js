const WINDOW_KEY = 'applicationWindow';

export function createWindowManager(chrome) {
  let moving = Promise.resolve();
  async function ensureUnqueued(tab) {
    const stored = (await chrome.storage.local.get(WINDOW_KEY))[WINDOW_KEY];
    let target;
    if (Number.isInteger(stored?.id) && stored.incognito === Boolean(tab.incognito)) {
      try {
        const candidate = await chrome.windows.get(stored.id);
        if (candidate.type === 'normal' && Boolean(candidate.incognito) === Boolean(tab.incognito)) target = candidate;
      } catch { /* Closed application window: create a replacement. */ }
    }
    // Window focus belongs to the user. Chromium may focus a moved tab despite
    // focused:false; there is no reliable way to attribute that change to us.
    if (target) {
      if (tab.windowId !== target.id) await chrome.tabs.move(tab.id, { windowId: target.id, index: -1 });
    } else {
      target = await chrome.windows.create({ tabId: tab.id, type: 'normal', focused: false });
      if (!Number.isInteger(target?.id) || target.type !== 'normal') throw new Error('APPLICATION_WINDOW_INVALID');
      await chrome.storage.local.set({ [WINDOW_KEY]: { id: target.id, incognito: Boolean(tab.incognito) } });
    }
    // The run's tab must be the window's visible tab: Chromium throttles timers in hidden tabs
    // to about once a minute and Workday stops rendering steps there. This selects the tab
    // inside the application window only; it never focuses the window.
    if (typeof chrome.tabs.update === 'function') await chrome.tabs.update(tab.id, { active: true });
    return target;
  }
  function queue(tabId) {
    const result = moving.then(async () => ensureUnqueued(await chrome.tabs.get(tabId)));
    moving = result.catch(() => {});
    return result;
  }
  return { ensureApplicationWindow: tab => queue(tab.id), moveToApplicationWindow: queue };
}
