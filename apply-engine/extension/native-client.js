const HOST = 'com.internship_radar.apply';
const TYPES = new Set(['PING', 'START_RUN', 'GET_RUN_STATUS', 'GET_PASSWORD', 'GET_VERIFICATION', 'GET_RECEIPT', 'BIND_APPLICATION_TARGET', 'PREPARE_PAGE', 'SAVE_PAGE_RESULT', 'READY_FOR_REVIEW', 'OBSERVE_SUBMISSION', 'STOP_RUN', 'RECORD_PAGE', 'RECORD_FAILURE', 'RESOLVE_QUESTIONS', 'WARM_RESUME']);
function failure(code, uncertain = false) {
  return Object.assign(new Error(code), { code, uncertain });
}

export function createNativeClient(chrome, {
  requestTimeoutMs = 30000, longRequestTimeoutMs = 240000, prepareRequestTimeoutMs = Infinity,
  reconnectBaseMs = 250, reconnectMaxMs = 10000,
  setTimer = setTimeout, clearTimer = clearTimeout,
  onConnect = () => {}, onDisconnect = () => {}
} = {}) {
  let port, needed = false, disposed = false, retryTimer, attempt = 0, sequence = 0;
  const session = crypto.randomUUID(), pending = new Map();
  // PREPARE_PAGE covers resume selection plus Opus tailoring, so it gets its own budget.
  const longRequests = new Set(['GET_VERIFICATION', 'GET_RECEIPT', 'RESOLVE_QUESTIONS']);
  function scheduleReconnect() {
    if (!needed || disposed || retryTimer) return;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(attempt++, 20));
    retryTimer = setTimer(() => {
      retryTimer = undefined;
      if (!needed || disposed) return;
      try { connect(); } catch { scheduleReconnect(); }
    }, delay);
  }
  function teardown(current, local = true, disconnectFailure = failure('NATIVE_DISCONNECTED', true)) {
    if (port !== current) return;
    port = undefined;
    for (const request of pending.values()) { if (request.timer !== undefined) clearTimer(request.timer); request.reject(disconnectFailure); }
    pending.clear();
    if (local) { try { current.disconnect(); } catch { /* Already closed. */ } }
    onDisconnect();
  }
  function closeIfIdle() { if (!needed && port && pending.size === 0) teardown(port); }
  function connect() {
    if (disposed) throw failure('NATIVE_UNAVAILABLE');
    if (port) return port;
    try { port = chrome.runtime.connectNative(HOST); } catch { scheduleReconnect(); throw failure('NATIVE_UNAVAILABLE'); }
    const current = port;
    current.onMessage.addListener(reply => {
      if (port !== current || !reply || typeof reply.id !== 'string') return;
      const request = pending.get(reply.id);
      if (!request) return;
      pending.delete(reply.id); if (request.timer !== undefined) clearTimer(request.timer);
      if (Object.keys(reply).sort().join(',') !== 'error,id,result' || (reply.error !== null && (!reply.error || typeof reply.error !== 'object'))) request.reject(failure('NATIVE_PROTOCOL_ERROR', true));
      else if (reply.error !== null) request.reject(failure('NATIVE_REJECTED'));
      else { attempt = 0; request.resolve(reply.result); }
      closeIfIdle();
    });
    current.onDisconnect.addListener(() => {
      // Classify only the browser's exact registration failure. Never retain or
      // log the raw diagnostic because other disconnect messages can contain
      // host-controlled details.
      const hostMissing = chrome.runtime.lastError?.message === 'Specified native messaging host not found.';
      if (port !== current) return;
      teardown(current, false, hostMissing
        ? failure('NATIVE_HOST_NOT_FOUND')
        : failure('NATIVE_DISCONNECTED', true));
      if (!hostMissing) scheduleReconnect();
    });
    queueMicrotask(() => { if (port === current && !disposed) onConnect(); });
    return current;
  }
  function sendNative(type, payload) {
    if (!TYPES.has(type) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return Promise.reject(failure('INVALID_NATIVE_REQUEST'));
    let current;
    try { current = connect(); } catch (error) { return Promise.reject(error); }
    const id = `${session}:${++sequence}`;
    return new Promise((resolve, reject) => {
      const timeoutMs = type === 'PREPARE_PAGE' ? prepareRequestTimeoutMs
        : longRequests.has(type) ? longRequestTimeoutMs : requestTimeoutMs;
      // PREPARE_PAGE (resume selection + tailoring) has no limit; the run waits for the model.
      const timer = Number.isFinite(timeoutMs)
        ? setTimer(() => { pending.delete(id); reject(failure('NATIVE_TIMEOUT', true)); closeIfIdle(); }, timeoutMs)
        : undefined;
      // Retain callbacks only; credentials and request bodies never enter a replay queue.
      pending.set(id, { resolve, reject, timer });
      try { current.postMessage({ id, type, payload }); } catch {
        if (timer !== undefined) clearTimer(timer); pending.delete(id); reject(failure('NATIVE_DISCONNECTED', true));
        teardown(current); scheduleReconnect();
      }
    });
  }
  function setNeeded(value) {
    needed = Boolean(value);
    if (!needed) {
      if (retryTimer) clearTimer(retryTimer);
      retryTimer = undefined;
      closeIfIdle();
    } else if (!port) { try { connect(); } catch { /* Reconnect timer is bounded. */ } }
  }
  function dispose() {
    disposed = true; setNeeded(false);
    if (port) teardown(port);
  }
  return { sendNative, setNeeded, dispose };
}
