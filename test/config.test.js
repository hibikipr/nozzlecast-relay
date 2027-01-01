const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config');

const FULL_ENV = {
  RELAY_AUTH_SECRET: 'secret123',
  APNS_KEY_PATH: '/secrets/AuthKey_TEST.p8',
  APNS_KEY_ID: 'ABC123',
  APNS_SANDBOX_KEY_PATH: '/secrets/AuthKey_SANDBOX_TEST.p8',
  APNS_SANDBOX_KEY_ID: 'DEF456',
  APNS_TEAM_ID: 'ABCDE12345',
  APNS_BUNDLE_ID: 'com.example.NozzleCast',
  BAMBUDDY_URL: 'https://bambuddy.example.com',
  BAMBUDDY_API_KEY: 'bb_test',
};

test('loadConfig returns normalized config when all vars present', () => {
  const config = loadConfig(FULL_ENV);
  assert.equal(config.relayAuthSecret, 'secret123');
  assert.equal(config.apnsKeyPath, '/secrets/AuthKey_TEST.p8');
  assert.equal(config.apnsKeyId, 'ABC123');
  assert.equal(config.apnsSandboxKeyPath, '/secrets/AuthKey_SANDBOX_TEST.p8');
  assert.equal(config.apnsSandboxKeyId, 'DEF456');
  assert.equal(config.apnsTeamId, 'ABCDE12345');
  assert.equal(config.apnsBundleId, 'com.example.NozzleCast');
  assert.equal(config.apnsTopic, 'com.example.NozzleCast.push-type.liveactivity');
  assert.equal(config.bambuddyUrl, 'https://bambuddy.example.com');
  assert.equal(config.bambuddyApiKey, 'bb_test');
  assert.equal(config.bambuddyPollIntervalMs, 15000);
  assert.equal(config.liveActivityCorrectionIntervalMs, 10 * 60 * 1000);
  assert.equal(config.dataDir, '/data');
});


test('loadConfig respects BAMBUDDY_POLL_INTERVAL_MS and LIVE_ACTIVITY_CORRECTION_INTERVAL_MS overrides', () => {
  const config = loadConfig({
    ...FULL_ENV,
    BAMBUDDY_POLL_INTERVAL_MS: '5000',
    LIVE_ACTIVITY_CORRECTION_INTERVAL_MS: '300000',
  });
  assert.equal(config.bambuddyPollIntervalMs, 5000);
  assert.equal(config.liveActivityCorrectionIntervalMs, 300000);
});


test('loadConfig strips a trailing slash from BAMBUDDY_URL', () => {
  const config = loadConfig({ ...FULL_ENV, BAMBUDDY_URL: 'https://bambuddy.example.com/' });
  assert.equal(config.bambuddyUrl, 'https://bambuddy.example.com');
});

test('loadConfig respects DATA_DIR override', () => {
  const config = loadConfig({ ...FULL_ENV, DATA_DIR: '/custom/data' });
  assert.equal(config.dataDir, '/custom/data');
});

test('loadConfig throws listing every missing required var', () => {
  const { BAMBUDDY_URL, RELAY_AUTH_SECRET, ...partial } = FULL_ENV;
  assert.throws(
    () => loadConfig(partial),
    /Missing required env vars: RELAY_AUTH_SECRET, BAMBUDDY_URL/
  );
});

test('cover settings are optional: no access codes and no separate cover key by default', () => {
  const config = loadConfig(FULL_ENV);
  assert.equal(config.printerAccessCodes.size, 0);
  assert.equal(config.coverApiKey, null);
});

test('loadConfig reads PRINTER_ACCESS_CODES and COVER_API_KEY', () => {
  const config = loadConfig({ ...FULL_ENV, PRINTER_ACCESS_CODES: '01P00A:1234abcd,Vic H2C:5678efgh', COVER_API_KEY: 'display' });
  assert.equal(config.printerAccessCodes.get('01p00a'), '1234abcd');
  assert.equal(config.printerAccessCodes.get('vich2c'), '5678efgh');
  assert.equal(config.coverApiKey, 'display');
});

test('loadConfig runs without Apple push keys when none is set', () => {
  const { APNS_KEY_PATH, APNS_KEY_ID, APNS_SANDBOX_KEY_PATH, APNS_SANDBOX_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID, ...withoutApns } = FULL_ENV;
  const config = loadConfig(withoutApns);
  assert.equal(config.apnsEnabled, false);
  assert.equal(config.apnsTopic, null);
  assert.equal(loadConfig(FULL_ENV).apnsEnabled, true);
});

test('loadConfig refuses Apple push keys set only in part', () => {
  const { APNS_SANDBOX_KEY_ID, APNS_TEAM_ID, ...partial } = FULL_ENV;
  assert.throws(() => loadConfig(partial), /missing APNS_SANDBOX_KEY_ID, APNS_TEAM_ID/);
});

test('control bridge settings are optional and normalized', () => {
  const defaults = loadConfig(FULL_ENV);
  assert.equal(defaults.controlBridgeUrl, null);
  assert.equal(defaults.controlBridgeSecret, null);
  assert.equal(defaults.controlBridgeTimeoutMs, 52000);

  const configured = loadConfig({
    ...FULL_ENV,
    CONTROL_BRIDGE_URL: 'http://tower.local:3004/',
    CONTROL_BRIDGE_SECRET: 'bridge-secret',
    CONTROL_BRIDGE_TIMEOUT_MS: '60000',
  });
  assert.equal(configured.controlBridgeUrl, 'http://tower.local:3004');
  assert.equal(configured.controlBridgeSecret, 'bridge-secret');
  assert.equal(configured.controlBridgeTimeoutMs, 60000);
});

test('CONTROL_BRIDGE_ACTIONS defaults to none and rejects unknown actions', () => {
  assert.deepEqual(loadConfig(FULL_ENV).controlBridgeActions, []);
  assert.deepEqual(
    loadConfig({ ...FULL_ENV, CONTROL_BRIDGE_ACTIONS: ' Pause, stop,pause ' }).controlBridgeActions,
    ['pause', 'stop'],
  );
  assert.throws(() => loadConfig({ ...FULL_ENV, CONTROL_BRIDGE_ACTIONS: 'pause,start' }), /unsupported action\(s\): start/);
});

test('loadConfig refuses partial or invalid control bridge settings', () => {
  assert.throws(
    () => loadConfig({ ...FULL_ENV, CONTROL_BRIDGE_URL: 'http://tower.local:3004' }),
    /missing CONTROL_BRIDGE_SECRET/,
  );
  assert.throws(
    () => loadConfig({ ...FULL_ENV, CONTROL_BRIDGE_SECRET: 'bridge-secret' }),
    /missing CONTROL_BRIDGE_URL/,
  );
  assert.throws(
    () => loadConfig({ ...FULL_ENV, CONTROL_BRIDGE_URL: 'ftp://tower.local:3004', CONTROL_BRIDGE_SECRET: 's' }),
    /must start with http:\/\/ or https:\/\//,
  );
});
