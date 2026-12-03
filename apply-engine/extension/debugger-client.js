const PROTOCOL_VERSION = "1.3";
const SAFE_FAILURE = Symbol("safeDebuggerFailure");

function failure(code, uncertain = false) {
  const error = new Error(code);
  error.name = "ApplicationAttachmentError";
  error.code = code;
  error.uncertain = uncertain;
  error[SAFE_FAILURE] = true;
  return error;
}

function safeFailure(error, fallback = "DEBUGGER_OPERATION_FAILED") {
  return error?.[SAFE_FAILURE] === true ? error : failure(fallback, true);
}

function isAlreadyAttached(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  return /(?:another debugger|debugger is|debugger already|already has a debugger).{0,40}attached|already attached/i.test(message);
}

export function assertPositiveId(value, code) {
  if (!Number.isSafeInteger(value) || value <= 0) throw failure(code);
  return value;
}

export function assertCanonicalRealpath(value) {
  if (
    typeof value !== "string"
    || value.length < 2
    || value.length > 8192
    || value[0] !== "/"
    || /[\u0000-\u001f\u007f]/.test(value)
    || value.includes("\\")
    || value.includes("//")
    || value.endsWith("/")
  ) {
    throw failure("INVALID_FILE_PATH");
  }

  const parts = value.split("/").slice(1);
  if (!parts.length || parts.some(part => !part || part === "." || part === "..")) {
    throw failure("INVALID_FILE_PATH");
  }
  return Object.freeze({ path: value, basename: parts.at(-1) });
}

export function attachmentFailure(code, uncertain = false) {
  return failure(code, uncertain);
}

export function createDebuggerClient(chromeApi) {
  const debuggerApi = chromeApi?.debugger;
  if (
    typeof debuggerApi?.attach !== "function"
    || typeof debuggerApi?.sendCommand !== "function"
    || typeof debuggerApi?.detach !== "function"
  ) {
    throw failure("INVALID_DEBUGGER_API");
  }

  async function withSession(tabId, operation) {
    assertPositiveId(tabId, "INVALID_TAB_ID");
    if (typeof operation !== "function") throw failure("INVALID_DEBUGGER_OPERATION");

    const target = Object.freeze({ tabId });
    let attached = false;
    let result;
    let operationFailure;

    try {
      try {
        await debuggerApi.attach(target, PROTOCOL_VERSION);
        attached = true;
      } catch (error) {
        throw failure(isAlreadyAttached(error) ? "DEBUGGER_ALREADY_ATTACHED" : "DEBUGGER_ATTACH_FAILED");
      }

      const session = Object.freeze({
        tabId,
        async sendCommand(method, params = {}, options = {}) {
          const code = typeof options.code === "string" && options.code
            ? options.code
            : "DEBUGGER_COMMAND_FAILED";
          try {
            return await debuggerApi.sendCommand(target, method, params);
          } catch {
            throw failure(code, options.uncertain === true);
          }
        }
      });
      result = await operation(session);
    } catch (error) {
      operationFailure = safeFailure(error);
    } finally {
      if (attached) {
        try {
          await debuggerApi.detach(target);
        } catch {
          operationFailure = failure("DEBUGGER_DETACH_FAILED", true);
        }
      }
    }

    if (operationFailure) throw operationFailure;
    return result;
  }

  return Object.freeze({ withSession });
}
