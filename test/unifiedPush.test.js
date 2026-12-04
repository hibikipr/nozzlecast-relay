const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { UnifiedPushStore, isValidEndpoint } = require('../src/unifiedPushStore');
const {
  UnifiedPushClient,
  mapPrintState,
  buildUnifiedPushAlertPayload,
  buildUnifiedPushPrintUpdatePayload,
  buildUnifiedPushPrintEndPayload,
} = require('../src/unifiedPushClient');
const {
  isValidP256dh,
  isValidAuthSecret,
  encryptAes128Gcm,
  decryptAes128Gcm,
} = require('../src/webPushCrypto');

async function freshStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'up-store-'));
  const filePath = path.join(dir, 'unifiedpush-devices.json');
  const store = new UnifiedPushStore(filePath);
  await store.load();
  return { store, filePath, dir };
}

test('UnifiedPushStore validates http/https URLs strictly', () => {
  assert.equal(isValidEndpoint('https://ntfy.sh/up-topic'), true);
  assert.equal(isValidEndpoint('http://192.168.1.50:8080/up'), true);
  assert.equal(isValidEndpoint('ftp://example.com/up'), false);
  assert.equal(isValidEndpoint('javascript:alert(1)'), false);
  assert.equal(isValidEndpoint('not-a-url'), false);
  assert.equal(isValidEndpoint(''), false);
  assert.equal(isValidEndpoint(`https://example.com/${'a'.repeat(2040)}`), false);
});

test('UnifiedPushStore loads missing, persists upserts preserving registeredAt, removes, and recovers corrupt JSON', async () => {
  const { store, filePath } = await freshStore();
  assert.deepEqual(store.list(), []);

  await store.upsert({ deviceKey: 'dev-1', endpoint: 'https://ntfy.sh/t1' });
  const first = store.get('dev-1');
  assert.equal(first.endpoint, 'https://ntfy.sh/t1');
  assert.ok(first.registeredAt);

  await new Promise((r) => setTimeout(r, 10));
  await store.upsert({ deviceKey: 'dev-1', endpoint: 'https://ntfy.sh/t2', p256dh: 'k1', auth: 'a1' });
  const updated = store.get('dev-1');
  assert.equal(updated.endpoint, 'https://ntfy.sh/t2');
  assert.equal(updated.p256dh, 'k1');
  assert.equal(updated.auth, 'a1');
  assert.equal(updated.registeredAt, first.registeredAt);

  const reloaded = new UnifiedPushStore(filePath);
  await reloaded.load();
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.get('dev-1').endpoint, 'https://ntfy.sh/t2');

  assert.equal(await reloaded.remove('missing'), false);
  assert.equal(await reloaded.remove('dev-1'), true);
  assert.deepEqual(reloaded.list(), []);

  // Corrupt primary with no .bak recovers to an empty list cleanly
  const corruptDir = await fs.mkdtemp(path.join(os.tmpdir(), 'up-corrupt-'));
  const corruptPath = path.join(corruptDir, 'unifiedpush-devices.json');
  await fs.writeFile(corruptPath, '{not valid json', 'utf8');
  const corrupt = new UnifiedPushStore(corruptPath);
  await corrupt.load();
  assert.deepEqual(corrupt.list(), []);
});

test('UnifiedPushClient sends JSON payload with TTL and Urgency headers and flags 404/410 as dead', async () => {
  const calls = [];
  const client = new UnifiedPushClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/ok')) return new Response('queued', { status: 202 });
      if (url.endsWith('/gone')) return new Response('gone', { status: 410 });
      if (url.endsWith('/missing')) return new Response('missing', { status: 404 });
      return new Response('err', { status: 500 });
    },
  });

  const ok = await client.send({
    endpoint: 'https://push.example/ok',
    payload: { type: 'alert', title: 'Hi' },
    ttlSeconds: 86400,
    urgency: 'high',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 202);
  assert.equal(ok.shouldRemoveEndpoint, false);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].init.headers.TTL, '86400');
  assert.equal(calls[0].init.headers.Urgency, 'high');
  assert.deepEqual(JSON.parse(calls[0].init.body), { type: 'alert', title: 'Hi' });

  const gone = await client.send({ endpoint: 'https://push.example/gone', payload: {} });
  assert.equal(gone.ok, false);
  assert.equal(gone.shouldRemoveEndpoint, true);

  const missing = await client.send({ endpoint: 'https://push.example/missing', payload: {} });
  assert.equal(missing.shouldRemoveEndpoint, true);

  const serverErr = await client.send({ endpoint: 'https://push.example/500', payload: {} });
  assert.equal(serverErr.ok, false);
  assert.equal(serverErr.shouldRemoveEndpoint, false);
});

test('UnifiedPush payload builders match NozzleCast Android PushEventPayload contract', () => {
  assert.equal(mapPrintState('Printing'), 'PRINTING');
  assert.equal(mapPrintState('Paused'), 'PAUSED');
  assert.equal(mapPrintState('Complete'), 'FINISHED');
  assert.equal(mapPrintState('Failed'), 'FAILED');
  assert.equal(mapPrintState('Stopped'), 'STOPPED');
  assert.equal(mapPrintState('Disconnected'), 'DISCONNECTED');

  assert.deepEqual(
    buildUnifiedPushAlertPayload({
      id: 'id-1',
      title: 'HMS Error',
      body: 'Nozzle clogged',
      event: 'print_failed',
      printer: 'Lab H3C',
      photoID: 'p-1',
      timeSensitive: true,
      receivedAt: '2026-12-03T12:00:00.000Z',
    }),
    {
      type: 'alert',
      id: 'id-1',
      title: 'HMS Error',
      body: 'Nozzle clogged',
      event: 'print_failed',
      printer: 'Lab H3C',
      photoID: 'p-1',
      timeSensitive: true,
      receivedAt: '2026-12-03T12:00:00.000Z',
    },
  );

  assert.deepEqual(
    buildUnifiedPushPrintUpdatePayload({
      printerId: 'bb-1',
      printerName: 'Lab H3C',
      stateLabel: 'Printing',
      jobName: 'Bracket.3mf',
      progressFraction: 0.644,
      currentLayer: 80,
      totalLayers: 125,
      remainingMinutes: 24,
      hmsCount: 1,
      hmsSeverity: 'warning',
      coverAvailable: true,
    }),
    {
      type: 'print_update',
      printerId: 'bb-1',
      printerName: 'Lab H3C',
      state: 'PRINTING',
      jobName: 'Bracket.3mf',
      progress: 64,
      currentLayer: 80,
      totalLayers: 125,
      remainingMinutes: 24,
      hmsCount: 1,
      hmsSeverity: 'warning',
      coverAvailable: true,
    },
  );

  assert.deepEqual(
    buildUnifiedPushPrintEndPayload({
      printerId: 'bb-1',
      printerName: 'Lab H3C',
      stateLabel: 'Complete',
      jobName: 'Bracket.3mf',
    }),
    {
      type: 'print_end',
      printerId: 'bb-1',
      printerName: 'Lab H3C',
      state: 'FINISHED',
      jobName: 'Bracket.3mf',
    },
  );
});

test('RFC 8291 webPushCrypto matches Section 5 test vector and validates P-256 keys', () => {
  const expectedBodyB64 =
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';
  const expectedBody = Buffer.from(expectedBodyB64, 'base64url');
  const salt = expectedBody.subarray(0, 16);
  const p256dh = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
  const auth = 'BTBZMqHH6r4Tts7J_aSIgg';

  assert.equal(isValidP256dh(p256dh), true);
  assert.equal(isValidP256dh('bad-key'), false);
  assert.equal(isValidAuthSecret(auth), true);
  assert.equal(isValidAuthSecret('short'), false);

  const encrypted = encryptAes128Gcm({
    plaintext: 'When I grow up, I want to be a watermelon',
    p256dh,
    auth,
    salt,
    localPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    recordSize: 4096,
  });
  assert.equal(encrypted.toString('base64url'), expectedBodyB64);

  const decrypted = decryptAes128Gcm({
    body: encrypted,
    privateKey: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
    auth,
  });
  assert.equal(decrypted.toString('utf8'), 'When I grow up, I want to be a watermelon');
});

test('UnifiedPushClient encrypts payload with aes128gcm when p256dh and auth are registered', async () => {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const p256dh = ecdh.getPublicKey(null, 'uncompressed').toString('base64url');
  const privateKey = ecdh.getPrivateKey().toString('base64url');
  const auth = crypto.randomBytes(16).toString('base64url');

  const requests = [];
  const client = new UnifiedPushClient({
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response('accepted', { status: 202 });
    },
  });

  const payload = { type: 'print_update', printerId: 'bb-1', progress: 42 };
  const result = await client.send({
    endpoint: 'https://ntfy.example/up-e2e',
    payload,
    p256dh,
    auth,
    ttlSeconds: 300,
    urgency: 'normal',
  });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.headers['Content-Type'], 'application/octet-stream');
  assert.equal(requests[0].init.headers['Content-Encoding'], 'aes128gcm');
  assert.ok(Buffer.isBuffer(requests[0].init.body));

  const plain = decryptAes128Gcm({ body: requests[0].init.body, privateKey, auth });
  assert.deepEqual(JSON.parse(plain.toString('utf8')), payload);
});
