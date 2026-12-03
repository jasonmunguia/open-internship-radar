import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function executablePath({ environment = process.env, homeDirectory = homedir() } = {}) {
  const configured = environment?.APPLICATION_COMPOSIO_EXECUTABLE;
  const value = configured === undefined ? join(homeDirectory, ".composio", "composio") : configured;
  if (typeof value !== "string" || !value || value.length > 4096 || !isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError("Composio executable is invalid.");
  }
  return value;
}

function terminateProcessTree(child) {
  if (process.platform !== "win32" && Number.isSafeInteger(child?.pid) && child.pid > 0) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* The process may already have exited. */ }
  }
  try { child?.kill("SIGKILL"); } catch { /* The process may already have exited. */ }
}

function closePipes(child) {
  for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
    try { stream?.destroy(); } catch { /* Cleanup must stay redacted and best effort. */ }
  }
}

export function runComposioCommand({ executable, arguments: commandArguments, input, timeoutMs, maxOutputBytes }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, commandArguments, {
        detached: process.platform !== "win32",
        shell: false,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch {
      reject(new Error("Composio command failed."));
      return;
    }
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;

    let timer;
    const snapshot = code => ({
      code,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      overflow,
      timedOut
    });
    const abort = reason => {
      if (settled) return;
      if (reason === "overflow") overflow = true;
      if (reason === "timeout") timedOut = true;
      settled = true;
      clearTimeout(timer);
      const result = snapshot(null);
      closePipes(child);
      terminateProcessTree(child);
      resolve(result);
    };
    const collect = target => chunk => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        abort("overflow");
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closePipes(child);
      terminateProcessTree(child);
      reject(new Error("Composio command failed."));
    });
    child.once("close", code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(snapshot(code));
    });
    child.stdin.once("error", () => {});
    child.stdin.end(input);
    timer = setTimeout(() => abort("timeout"), timeoutMs);
  });
}

function safeString(value, label, pattern) {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value) || (pattern && !pattern.test(value))) {
    throw new TypeError(`Composio ${label} is invalid.`);
  }
  return value;
}

export async function executeComposio(tool, account, data, commandRunner = runComposioCommand, runtime) {
  safeString(tool, "tool", /^[A-Z][A-Z0-9_]+$/);
  safeString(account, "account");
  if (!plainObject(data)) throw new TypeError("Composio data must be an object.");
  if (typeof commandRunner !== "function") throw new TypeError("Composio command runner must be a function.");

  let input;
  try {
    input = JSON.stringify(data);
  } catch {
    throw new TypeError("Composio data must be JSON serializable.");
  }
  if (typeof input !== "string" || Buffer.byteLength(input) > MAX_OUTPUT_BYTES) {
    throw new TypeError("Composio data is too large.");
  }

  let result;
  try {
    result = await commandRunner({
      executable: executablePath(runtime),
      arguments: ["execute", tool, "--account", account, "--data", "-"],
      input,
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES
    });
  } catch {
    throw new Error("Composio command failed.");
  }
  if (!plainObject(result) || result.code !== 0 || result.overflow === true || result.timedOut === true
    || typeof result.stdout !== "string" || typeof result.stderr !== "string"
    || Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > MAX_OUTPUT_BYTES) {
    throw new Error("Composio command failed.");
  }

  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error("Composio command failed.");
  }
  if (!plainObject(parsed)) throw new Error("Composio command failed.");
  return parsed;
}

function unwrap(result) {
  if (!plainObject(result)) throw new Error("Composio command failed.");
  const value = plainObject(result.data) ? result.data : result;
  if (!plainObject(value)) throw new Error("Composio command failed.");
  return value;
}

export function createComposioMailboxProvider(execute = executeComposio) {
  if (typeof execute !== "function") throw new TypeError("Composio executor must be a function.");
  return Object.freeze({
    async list(account, data) {
      return unwrap(await execute("GMAIL_FETCH_EMAILS", account, data));
    },
    async get(account, messageId) {
      return unwrap(await execute("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", account, { message_id: messageId }));
    }
  });
}
