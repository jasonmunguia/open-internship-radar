import { spawn } from "node:child_process";

import { assertEmailTrack } from "../shared/protocol.js";

export class SecretNotFoundError extends Error {
  constructor() { super("Keychain command failed."); this.name = "SecretNotFoundError"; }
}

const SECURITY_EXECUTABLE = "/usr/bin/security";
const CREDENTIAL_NAMESPACE = "workday-autofill";

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
}

function normalizeHost(host) {
  assertNonEmptyString(host, "Employer host");
  const candidate = host.includes("://") ? host : `https://${host}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new TypeError("Employer host must be a valid hostname.");
  }
  if (url.hostname === "") {
    throw new TypeError("Employer host must be a valid hostname.");
  }
  return url.hostname.toLowerCase();
}

function defaultCommandRunner({ executable, arguments: commandArguments, input }) {
  return new Promise((resolve, reject) => {
    const argumentsWithSecret = input === undefined
      ? commandArguments
      : [...commandArguments, "-w", input];
    const child = spawn(executable, argumentsWithSecret, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];

    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.once("error", () => reject(new Error("Keychain command failed.")));
    child.once("close", code => resolve({
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
      code
    }));
  });
}

async function runKeychain(argumentsForCommand, input, commandRunner) {
  let result;
  try {
    result = await commandRunner({
      executable: SECURITY_EXECUTABLE,
      arguments: argumentsForCommand,
      ...(input === undefined ? {} : { input })
    });
  } catch {
    throw new Error("Keychain command failed.");
  }
  if (result?.code === 44 && argumentsForCommand[0] === "find-generic-password") {
    throw new SecretNotFoundError();
  }
  if (result === null || typeof result !== "object" || result.code !== 0) {
    throw new Error("Keychain command failed.");
  }
  return result.stdout ?? "";
}

export function credentialAccount(host, track) {
  assertEmailTrack(track);
  return `${CREDENTIAL_NAMESPACE}:${track}:${normalizeHost(host)}`;
}

export async function readSecret(service, account, commandRunner = defaultCommandRunner) {
  assertNonEmptyString(service, "Keychain service");
  assertNonEmptyString(account, "Keychain account");
  if (typeof commandRunner !== "function") {
    throw new TypeError("Keychain command runner must be a function.");
  }

  const value = await runKeychain([
    "find-generic-password", "-s", service, "-a", account, "-w"
  ], undefined, commandRunner);
  return value.endsWith("\n") ? value.slice(0, -1) : value;
}

export async function writeSecret(service, account, value, commandRunner = defaultCommandRunner) {
  assertNonEmptyString(service, "Keychain service");
  assertNonEmptyString(account, "Keychain account");
  assertNonEmptyString(value, "Keychain value");
  if (typeof commandRunner !== "function") {
    throw new TypeError("Keychain command runner must be a function.");
  }

  await runKeychain([
    "add-generic-password", "-U", "-s", service, "-a", account
  ], value, commandRunner);
}
