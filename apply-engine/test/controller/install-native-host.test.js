import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, copyFile, cp, readFile, writeFile, access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  installNativeHost,
  deriveExtensionId,
  validateExtensionId,
  ARC_NATIVE_HOST_DIRECTORY,
  ARC_COMPATIBLE_NATIVE_HOST_DIRECTORIES
} from '../../scripts/install-native-host.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "native-installer 'quote-$-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(new URL('../../src/', import.meta.url), join(root, 'src'), { recursive: true });
  await copyFile(new URL('../../package.json', import.meta.url), join(root, 'package.json'));
  // The host loads config/applicant*.json at startup; the example config is enough for a probe.
  await mkdir(join(root, 'config'));
  await copyFile(new URL('../../config/applicant.example.json', import.meta.url), join(root, 'config/applicant.example.json'));
  await mkdir(join(root, 'native'));
  await copyFile(new URL('../../native/com.internship_radar.apply.json.template', import.meta.url), join(root, 'native/com.internship_radar.apply.json.template'));
  return root;
}
test('native installer dry-run accepts explicit id and performs no disk mutation', async t => {
  const root = await fixture(t);
  const targetDirectory = join(root, 'not-created');
  const result = await installNativeHost({ root, targetDirectory, dryRun: true, extensionId: 'a'.repeat(32) });
  await assert.rejects(access(targetDirectory), { code: 'ENOENT' });
  assert.equal(result.manifest.path, join(targetDirectory, 'com.internship_radar.apply.sh'));
  assert.equal(result.probe.passed, true);
  assert.ok(result.probe.nodePath.startsWith('/'));
  assert.deepEqual(result.manifest.allowed_origins, [`chrome-extension://${'a'.repeat(32)}/`]);
  assert.equal(ARC_NATIVE_HOST_DIRECTORY, join(homedir(), 'Library', 'Application Support', 'Arc', 'User Data', 'NativeMessagingHosts'));
  await assert.rejects(installNativeHost({ root, targetDirectory, extensionId: 'a'.repeat(32) }), /manifest required/);
  assert.throws(() => validateExtensionId('z'.repeat(32)));
});
test('native installer derives manifest key id, rejects mismatch and writes only requested fixture target', async t => {
  const root = await fixture(t);
  const targetDirectory = join(root, 'installed');
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const expected = deriveExtensionId(key);
  assert.match(expected, /^[a-p]{32}$/);
  await mkdir(join(root, 'extension'));
  await writeFile(join(root, 'extension/manifest.json'), JSON.stringify({ key }));
  await assert.rejects(installNativeHost({ root, targetDirectory, dryRun: true, extensionId: 'a'.repeat(32) }), /does not match/);
  const result = await installNativeHost({ root, targetDirectory });
  assert.deepEqual(JSON.parse(await readFile(result.targetPath, 'utf8')), result.manifest);
  assert.equal(result.manifest.allowed_origins[0], `chrome-extension://${expected}/`);
  const launcher = await readFile(result.manifest.path, 'utf8');
  assert.ok(launcher.startsWith('#!/bin/sh\n'));
  assert.ok(launcher.includes(result.probe.nodePath));
  const { spawn } = await import('node:child_process');
  const { encodeNativeMessage, decodeNativeMessages } = await import('../../src/controller/native-framing.js');
  const child = spawn(result.manifest.path, [], { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  child.stderr.resume();
  child.stdin.end(encodeNativeMessage({ id: 'fixed-runtime', type: 'PING', payload: {} }));
  const replies = [];
  for await (const reply of decodeNativeMessages(child.stdout)) replies.push(reply);
  assert.equal(await closed, 0);
  assert.deepEqual(replies, [{ id: 'fixed-runtime', result: { pong: true }, error: null }]);
});

test('native installer writes the same allowed host manifest to every requested Arc-compatible directory', async t => {
  const root = await fixture(t);
  const targetDirectories = ['arc', 'chromium', 'chrome'].map(name => join(root, name, 'NativeMessagingHosts'));
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  await mkdir(join(root, 'extension'));
  await writeFile(join(root, 'extension/manifest.json'), JSON.stringify({ key }));

  const result = await installNativeHost({ root, targetDirectories });

  assert.deepEqual(result.targetPaths, targetDirectories.map(directory => join(directory, 'com.internship_radar.apply.json')));
  for (const targetPath of result.targetPaths) {
    assert.deepEqual(JSON.parse(await readFile(targetPath, 'utf8')), result.manifest);
  }
  assert.equal(result.manifest.path, join(targetDirectories[0], 'com.internship_radar.apply.sh'));
  assert.ok(ARC_COMPATIBLE_NATIVE_HOST_DIRECTORIES.includes(ARC_NATIVE_HOST_DIRECTORY));
  assert.ok(ARC_COMPATIBLE_NATIVE_HOST_DIRECTORIES.some(directory => directory.includes('/Chromium/NativeMessagingHosts')));
  assert.ok(ARC_COMPATIBLE_NATIVE_HOST_DIRECTORIES.some(directory => directory.includes('/Google/Chrome/NativeMessagingHosts')));
});

test('native installer fails closed when its actual host PING probe fails', async t => {
  const root = await fixture(t);
  const targetDirectory = join(root, 'not-created');
  await writeFile(join(root, 'src/controller/native-host.js'), 'process.exitCode = 0;\n');
  await assert.rejects(installNativeHost({ root, targetDirectory, dryRun: true, extensionId: 'a'.repeat(32) }), /PING probe failed/);
  await assert.rejects(access(targetDirectory), { code: 'ENOENT' });
});
