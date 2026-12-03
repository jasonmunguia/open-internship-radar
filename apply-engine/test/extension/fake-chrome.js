export function event() {
  const listeners = new Set();
  return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn), emit: (...args) => [...listeners].map(fn => fn(...args)) };
}
export function fakeChrome(data = {}) {
  const calls = [], ports = [], windows = new Map([[1, { id: 1, type: 'normal', focused: true, incognito: false }]]);
  const tabs = new Map([[42, { id: 42, windowId: 1, url: 'https://jobs.example/123', title: 'Intern', incognito: false }], [43, { id: 43, windowId: 1, url: 'https://other.example/' }]]);
  let active = 42, focused = 1, lastFocused = 1, nextWindow = 7;
  const focus = id => { focused = id; if (id !== -1) lastFocused = id; chrome.windows.onFocusChanged.emit(id); };
  const chrome = {
    storage: { local: { get: async key => ({ [key]: structuredClone(data[key]) }), set: async values => { calls.push(['storage.set', structuredClone(values)]); Object.assign(data, structuredClone(values)); }, remove: async key => { delete data[key]; } } },
    tabs: {
      onRemoved: event(),
      query: async options => { calls.push(['tabs.query', options]); return tabs.has(active) ? [{ ...tabs.get(active) }] : []; },
      get: async id => { if (!tabs.has(id)) throw Error('No tab'); return { ...tabs.get(id) }; },
      update: async (id, options) => { calls.push(['tabs.update', id, options]); Object.assign(tabs.get(id), options); return { ...tabs.get(id) }; },
      move: async (id, options) => { calls.push(['tabs.move', id, options]); tabs.get(id).windowId = options.windowId; if (chrome.stealFocus) focus(options.windowId); return { ...tabs.get(id) }; }
    },
    windows: {
      onFocusChanged: event(),
      get: async id => { if (!windows.has(id)) throw Error('No window'); return { ...windows.get(id), focused: focused === id }; },
      getLastFocused: async () => ({ ...windows.get(lastFocused), focused: focused === lastFocused }),
      create: async options => { calls.push(['windows.create', options]); const window = { id: nextWindow++, type: 'normal', incognito: false }; windows.set(window.id, window); tabs.get(options.tabId).windowId = window.id; if (chrome.stealFocus) focus(window.id); return window; },
      update: async (id, options) => { calls.push(['windows.update', id, options]); if (!windows.has(id)) throw Error('No window'); if (options.focused) focus(id); return windows.get(id); }
    },
    scripting: { executeScript: async options => { calls.push(['scripting', options.target]); return [{ result: { title: 'Intern', description: 'Fixture description', requisition: '123' } }]; } },
    runtime: {
      id: 'fixture-extension', getURL: path => `chrome-extension://fixture-extension/${path}`, onMessage: event(),
      connectNative: host => {
        calls.push(['connectNative', host]); if (chrome.connectError) throw Error('SECRET native detail');
        const port = { onMessage: event(), onDisconnect: event(), messages: [], disconnected: false, postMessage(message) { if (this.disconnected) throw Error('Port disconnected'); this.messages.push(message); if (chrome.respond) queueMicrotask(() => chrome.respond(message, this)); }, disconnect() { this.disconnected = true; }, remoteDisconnect(message) { this.disconnected = true; if (message) chrome.runtime.lastError = { message }; this.onDisconnect.emit(); delete chrome.runtime.lastError; } };
        ports.push(port); return port;
      }
    }
  };
  return { chrome, data, calls, ports, tabs, windows, setActive: id => { active = id; }, setFocus: focus, focused: () => focused, closeTab: id => { tabs.delete(id); return chrome.tabs.onRemoved.emit(id); } };
}
export const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
