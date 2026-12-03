#!/usr/bin/env node
import { createHash, createPublicKey } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, chmod, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeNativeMessage } from '../src/controller/native-framing.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const ARC_NATIVE_HOST_DIRECTORY = join(homedir(), 'Library', 'Application Support', 'Arc', 'User Data', 'NativeMessagingHosts');
export const ARC_COMPATIBLE_NATIVE_HOST_DIRECTORIES = Object.freeze([
  ARC_NATIVE_HOST_DIRECTORY,
  join(homedir(), 'Library', 'Application Support', 'Dia', 'User Data', 'NativeMessagingHosts'),
  join(homedir(), 'Library', 'Application Support', 'Chromium', 'NativeMessagingHosts'),
  join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'),
  join(homedir(), 'Library', 'Application Support', 'Arc', 'NativeMessagingHosts')
]);
export function validateExtensionId(id) {
  if (typeof id !== 'string' || !/^[a-p]{32}$/.test(id)) throw new TypeError('Extension id must contain 32 letters a-p.');
  return id;
}
export function deriveExtensionId(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) throw new TypeError('Manifest public key is invalid.');
  const der = Buffer.from(key, 'base64');
  if (der.toString('base64') !== key) throw new TypeError('Manifest public key is invalid.');
  createPublicKey({ key: der, format: 'der', type: 'spki' });
  return [...createHash('sha256').update(der).digest('hex').slice(0, 32)]
    .map(digit => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
}

async function probeNativeHost(nodePath, hostPath) {
  await new Promise((resolveProbe, rejectProbe) => {
    // Absolute runtime and a minimal environment reproduce GUI launch conditions.
    const child = spawn(nodePath, [hostPath], {
      env: { PATH: '/usr/bin:/bin' }, shell: false, stdio: ['pipe', 'pipe', 'pipe']
    });
    const chunks = [];
    let size = 0;
    let failed = false;
    function fail() {
      failed = true;
      child.kill();
      rejectProbe(new Error('Native host PING probe failed.'));
    }
    const timeout = setTimeout(fail, 5000);
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stderr.on('data', fail);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 4096) fail();
      else chunks.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timeout);
      if (failed) return;
      const expected = encodeNativeMessage({ id: 'installer-probe', result: { pong: true }, error: null });
      if (code !== 0 || !Buffer.concat(chunks).equals(expected)) {
        rejectProbe(new Error('Native host PING probe failed.'));
      } else resolveProbe();
    });
    child.stdin.end(encodeNativeMessage({ id: 'installer-probe', type: 'PING', payload: {} }));
  });
  return { passed: true, nodePath, hostPath };
}

function shellQuote(path) {
  // Single-quote literals; never interpolate runtime paths as shell syntax.
  return `'${path.replaceAll("'", "'\\''")}'`;
}

export async function installNativeHost({ dryRun = false, extensionId, root = ROOT, targetDirectory, targetDirectories } = {}) {
  if (targetDirectory && targetDirectories) throw new Error('Choose targetDirectory or targetDirectories, not both.');
  const registrationDirectories = targetDirectories ?? (targetDirectory
    ? [targetDirectory]
    : ARC_COMPATIBLE_NATIVE_HOST_DIRECTORIES);
  if (!Array.isArray(registrationDirectories) || registrationDirectories.length === 0 ||
      registrationDirectories.some(directory => typeof directory !== 'string' || !isAbsolute(directory))) {
    throw new Error('Native host target directories must be non-empty absolute paths.');
  }
  if (new Set(registrationDirectories).size !== registrationDirectories.length) {
    throw new Error('Native host target directories must be unique.');
  }
  if (extensionId !== undefined) validateExtensionId(extensionId);
  let manifest;
  try { manifest = JSON.parse(await readFile(join(root, 'extension', 'manifest.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (manifest) {
    const derived = deriveExtensionId(manifest.key);
    if (extensionId && extensionId !== derived) throw new Error('Extension id does not match manifest public key.');
    extensionId = derived;
  } else if (!dryRun || !extensionId) {
    throw new Error('Extension manifest required; dry-run may use --extension-id.');
  }
  const hostPath = await realpath(resolve(root, 'src/controller/native-host.js'));
  const nodePath = await realpath(process.execPath);
  if (!isAbsolute(nodePath) || !isAbsolute(hostPath)) throw new Error('Native paths must be absolute.');
  if (![nodePath, hostPath].every(path => !/[\u0000\r\n]/.test(path))) throw new Error('Native paths contain invalid characters.');
  if (!(await stat(nodePath)).isFile() || !(await stat(hostPath)).isFile()) throw new Error('Native runtime and host must be files.');
  await access(nodePath, constants.X_OK);
  await access(hostPath, constants.R_OK);
  const probe = await probeNativeHost(nodePath, hostPath);
  const launcherPath = join(registrationDirectories[0], 'com.internship_radar.apply.sh');
  const launcher = `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(hostPath)} "$@"\n`;
  const template = JSON.parse(await readFile(join(root, 'native/com.internship_radar.apply.json.template'), 'utf8'));
  const nativeManifest = { ...template, path: launcherPath, allowed_origins: [`chrome-extension://${validateExtensionId(extensionId)}/`] };
  if (nativeManifest.name !== 'com.internship_radar.apply' || nativeManifest.type !== 'stdio') throw new Error('Native host template is invalid.');
  const targetPaths = registrationDirectories.map(directory => join(directory, 'com.internship_radar.apply.json'));
  if (!dryRun) {
    await mkdir(dirname(launcherPath), { recursive: true, mode: 0o700 });
    await writeFile(launcherPath, launcher, { mode: 0o755 });
    await chmod(launcherPath, 0o755);
    for (const targetPath of targetPaths) {
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
      await writeFile(targetPath, `${JSON.stringify(nativeManifest, null, 2)}\n`, { mode: 0o644 });
      await chmod(targetPath, 0o644);
    }
  }
  return { dryRun, targetPath: targetPaths[0], targetPaths, launcherPath, manifest: nativeManifest, probe };
}
function parseArguments(args) {
  const options = {};
  while (args.length) {
    const arg = args.shift();
    if (arg === '--dry-run' && options.dryRun === undefined) options.dryRun = true;
    else if (arg === '--extension-id' && options.extensionId === undefined && args.length) options.extensionId = args.shift();
    else throw new Error('Usage: install-native-host.mjs [--dry-run] [--extension-id <id>]');
  }
  return options;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(`${JSON.stringify(await installNativeHost(parseArguments(process.argv.slice(2))), null, 2)}\n`); }
  catch { process.stderr.write('Native host installation failed: check extension key/id and executable host.\n'); process.exitCode = 1; }
}
