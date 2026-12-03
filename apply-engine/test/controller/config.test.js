import test from 'node:test';
import assert from 'node:assert/strict';
import { credentialConfig } from '../../src/controller/config.js';
test('native credentials use stable Keychain defaults with optional environment overrides', () => {
  assert.deepEqual(credentialConfig({}), { stemService: 'internship-apply-password-stem', stemAccount: 'default', siteService: 'workday-autofill' });
  assert.deepEqual(credentialConfig({ APPLICATION_PASSWORD_STEM_SERVICE: 'fake-service', APPLICATION_PASSWORD_STEM_ACCOUNT: 'fake-account' }), { stemService: 'fake-service', stemAccount: 'fake-account', siteService: 'workday-autofill' });
});
