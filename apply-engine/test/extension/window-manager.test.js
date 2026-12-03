import test from 'node:test';
import assert from 'node:assert/strict';
import { createWindowManager } from '../../extension/window-manager.js';
import { fakeChrome } from './fake-chrome.js';

test('creates a tagged normal window with only the selected tab and no focus theft', async () => {
  const fake = fakeChrome(); const manager = createWindowManager(fake.chrome);
  assert.equal((await manager.moveToApplicationWindow(42)).id, 7);
  assert.deepEqual(fake.calls.find(c => c[0] === 'windows.create'), ['windows.create', { tabId: 42, type: 'normal', focused: false }]);
  assert.equal(fake.tabs.get(43).windowId, 1); assert.equal(fake.focused(), 1);
  assert.equal(fake.data.applicationWindow.id, 7);
  assert.equal(fake.calls.some(c => c[0] === 'windows.update'), false);
});
test('reuses a validated stored window, and replaces stale or non-normal IDs', async () => {
  for (const type of ['normal', 'popup', 'missing']) {
    const fake = fakeChrome({ applicationWindow: { id: 7, incognito: false } });
    if (type !== 'missing') fake.windows.set(7, { id: 7, type, incognito: false });
    await createWindowManager(fake.chrome).moveToApplicationWindow(42);
    assert.equal(fake.calls.some(c => c[0] === 'windows.create'), type !== 'normal');
    if (type === 'normal') assert.deepEqual(fake.calls.find(c => c[0] === 'tabs.move'), ['tabs.move', 42, { windowId: 7, index: -1 }]);
    assert.equal(fake.tabs.get(43).windowId, 1);
  }
});
test('never forces focus even when moving a tab changes browser focus', async () => {
  for (const reuse of [true, false]) {
    const fake = fakeChrome(reuse ? { applicationWindow: { id: 7, incognito: false } } : {});
    if (reuse) fake.windows.set(7, { id: 7, type: 'normal', incognito: false });
    fake.chrome.stealFocus = true;
    await createWindowManager(fake.chrome).moveToApplicationWindow(42);
    assert.equal(fake.focused(), 7);
    assert.deepEqual(fake.calls.filter(c => c[0] === 'windows.update'), []);
  }
});

test('last-focused window identity cannot steal focus back from another app', async () => {
  for (const initiallyOutside of [true, false]) {
    const fake = fakeChrome(); fake.chrome.stealFocus = true;
    if (initiallyOutside) fake.setFocus(-1);
    else { const create = fake.chrome.windows.create; fake.chrome.windows.create = async options => { const window = await create(options); fake.setFocus(-1); return window; }; }
    await createWindowManager(fake.chrome).moveToApplicationWindow(42);
    assert.equal(fake.calls.some(call => call[0] === 'windows.update'), false);
  }
});
test('delayed operations and intervening focus changes do not override deliberate destination focus', async () => {
  for (const change of ['50ms', 'delay', 'intervening']) {
    const fake = fakeChrome(), create = fake.chrome.windows.create;
    fake.chrome.windows.create = async options => {
      const window = await create(options);
      if (change === '50ms') await new Promise(resolve => setTimeout(resolve, 50));
      else if (change === 'delay') await new Promise(resolve => setTimeout(resolve, 125));
      else fake.setFocus(-1);
      fake.setFocus(window.id); return window;
    };
    await createWindowManager(fake.chrome).moveToApplicationWindow(42);
    assert.equal(fake.focused(), 7); assert.equal(fake.calls.some(call => call[0] === 'windows.update'), false);
  }
});
test('both public window methods share one queue and concurrent ensures create exactly one window', async () => {
  const fake = fakeChrome(), manager = createWindowManager(fake.chrome);
  const [a, b, c] = await Promise.all([manager.ensureApplicationWindow({ ...fake.tabs.get(42) }), manager.ensureApplicationWindow({ ...fake.tabs.get(43) }), manager.moveToApplicationWindow(42)]);
  assert.equal(a.id, b.id); assert.equal(b.id, c.id);
  assert.equal(fake.calls.filter(call => call[0] === 'windows.create').length, 1);
});

test('the moved tab becomes the visible tab of the application window without focusing it', async () => {
  const fake = fakeChrome({ applicationWindow: { id: 7, incognito: false } });
  fake.windows.set(7, { id: 7, type: 'normal', incognito: false });
  await createWindowManager(fake.chrome).moveToApplicationWindow(42);
  assert.deepEqual(fake.calls.find(c => c[0] === 'tabs.update'), ['tabs.update', 42, { active: true }]);
  assert.equal(fake.calls.some(c => c[0] === 'windows.update'), false);
});
