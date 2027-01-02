const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PrinterControlService,
  PrinterNotFoundError,
  ControlBridgeError,
} = require('../src/printerControl');

function makeBambuddyClient(printers) {
  return {
    printers: async () => printers,
  };
}

test('status() matches bridge serials against Bambuddy printers and caches bridge responses', async () => {
  let bridgeCalls = 0;
  let nowMs = 1000;
  const service = new PrinterControlService({
    bambuddyClient: makeBambuddyClient([
      { id: 1, name: 'Vic H2C', serial_number: '0948CA541200999' },
      { id: 2, name: 'Garage A1', serial_number: '03919A000000111' },
    ]),
    bridgeUrl: 'http://tower.local:3004/',
    bridgeSecret: 'bridge-secret',
    statusCacheTtlMs: 30000,
    now: () => nowMs,
    fetchImpl: async (url, init) => {
      bridgeCalls += 1;
      assert.equal(url, 'http://tower.local:3004/printers');
      assert.equal(init.headers.Authorization, 'Bearer bridge-secret');
      return new Response(JSON.stringify({
        actions: ['pause', 'resume', 'stop', 'bogus'],
        printers: [
          { serial: '0948ca541200999', name: 'H2C Alias' },
          { serial: '01P00A000000777', name: 'Unlinked P1S' },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const first = await service.status();
  assert.deepEqual(first, {
    enabled: true,
    reachable: true,
    actions: ['pause', 'resume', 'stop'],
    printers: [
      { id: 'vich2c', name: 'Vic H2C', serial: '0948CA541200999', actions: ['pause', 'resume', 'stop'] },
      { id: '01p00a000000777', name: 'Unlinked P1S', serial: '01P00A000000777', actions: ['pause', 'resume', 'stop'] },
    ],
  });
  assert.equal(bridgeCalls, 1);

  nowMs += 10000;
  await service.status();
  assert.equal(bridgeCalls, 1);

  nowMs += 25000;
  await service.status();
  assert.equal(bridgeCalls, 2);
});

test('status() fails closed when the control bridge is unreachable', async () => {
  const service = new PrinterControlService({
    bambuddyClient: makeBambuddyClient([]),
    bridgeUrl: 'http://tower.local:3004',
    bridgeSecret: 'bridge-secret',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });

  const status = await service.status();
  assert.deepEqual(status, {
    enabled: true,
    reachable: false,
    actions: [],
    printers: [],
  });
});

test('sendCommand() resolves printer serial from Bambuddy and forwards action', async () => {
  const calls = [];
  const service = new PrinterControlService({
    bambuddyClient: makeBambuddyClient([
      { id: 1, name: 'Vic H2C', serial_number: '0948CA541200999' },
    ]),
    bridgeUrl: 'http://tower.local:3004',
    bridgeSecret: 'bridge-secret',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers.Authorization });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const result = await service.sendCommand('vic-h2c', 'pause');
  assert.deepEqual(result, { ok: true, action: 'pause', printer: 'Vic H2C' });
  assert.deepEqual(calls, [{
    url: 'http://tower.local:3004/printers/0948CA541200999/pause',
    method: 'POST',
    auth: 'Bearer bridge-secret',
  }]);
});

test('sendCommand() throws PrinterNotFoundError when printer or serial is missing', async () => {
  const service = new PrinterControlService({
    bambuddyClient: makeBambuddyClient([{ id: 1, name: 'No Serial', serial_number: '' }]),
    bridgeUrl: 'http://tower.local:3004',
    bridgeSecret: 'bridge-secret',
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });

  await assert.rejects(() => service.sendCommand('unknown', 'pause'), PrinterNotFoundError);
  await assert.rejects(() => service.sendCommand('noserial', 'pause'), PrinterNotFoundError);
});

test('sendCommand() preserves 409/404/502/504 and maps timeouts and network errors', async () => {
  let behavior = 'conflict';
  const service = new PrinterControlService({
    bambuddyClient: makeBambuddyClient([
      { id: 1, name: 'Vic H2C', serial_number: '0948CA541200999' },
    ]),
    bridgeUrl: 'http://tower.local:3004',
    bridgeSecret: 'bridge-secret',
    fetchImpl: async () => {
      if (behavior === 'conflict') {
        return new Response(JSON.stringify({ error: 'Printer is not printing' }), { status: 409 });
      }
      if (behavior === 'timeout') {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      }
      if (behavior === 'unauthorized') {
        return new Response(JSON.stringify({ error: 'bad secret' }), { status: 401 });
      }
      throw new Error('network down');
    },
  });

  await assert.rejects(
    () => service.sendCommand('Vic H2C', 'pause'),
    (error) => error instanceof ControlBridgeError && error.statusCode === 409 && /not printing/.test(error.message),
  );

  behavior = 'timeout';
  await assert.rejects(
    () => service.sendCommand('Vic H2C', 'pause'),
    (error) => error instanceof ControlBridgeError && error.statusCode === 504,
  );

  behavior = 'unauthorized';
  await assert.rejects(
    () => service.sendCommand('Vic H2C', 'pause'),
    (error) => error instanceof ControlBridgeError && error.statusCode === 502,
  );

  behavior = 'network';
  await assert.rejects(
    () => service.sendCommand('Vic H2C', 'pause'),
    (error) => error instanceof ControlBridgeError && error.statusCode === 502,
  );
});

test('status() preserves per-printer actions and startPrint/getPrintJob forward requests', async () => {
  const calls = [];
  const service = new PrinterControlService({
    bambuddyClient: makeBambuddyClient([
      { id: 1, name: 'Sam P1S', serial_number: '01P00C591900438' },
      { id: 2, name: 'Vic H2C', serial_number: '31B8AP610800367' },
    ]),
    bridgeUrl: 'http://tower.local:3004',
    bridgeSecret: 'bridge-secret',
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/printers')) {
        return new Response(JSON.stringify({
          actions: ['pause', 'resume', 'stop', 'print'],
          printers: [
            { serial: '01P00C591900438', name: 'Sam P1S', actions: ['pause', 'resume', 'stop', 'print'] },
            { serial: '31B8AP610800367', name: 'Vic H2C', actions: ['pause', 'resume', 'stop'] },
          ],
        }), { status: 200 });
      }
      if (url.endsWith('/print')) {
        return new Response(JSON.stringify({ ok: true, jobId: 'job-12345678', state: 'running', stage: 'downloading' }), { status: 202 });
      }
      if (url.endsWith('/jobs/job-12345678')) {
        return new Response(JSON.stringify({ jobId: 'job-12345678', state: 'succeeded', stage: 'completed', error: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
    },
  });

  const status = await service.status();
  assert.deepEqual(status.actions, ['pause', 'resume', 'stop', 'print']);
  assert.deepEqual(status.printers[0].actions, ['pause', 'resume', 'stop', 'print']);
  assert.deepEqual(status.printers[1].actions, ['pause', 'resume', 'stop']);

  const started = await service.startPrint('sam-p1s', { source: 'archive', id: 585, plate: 1, amsMapping: [0] });
  assert.deepEqual(started, { ok: true, jobId: 'job-12345678', printer: 'Sam P1S', state: 'running', stage: 'downloading' });
  assert.deepEqual(calls[1], {
    url: 'http://tower.local:3004/printers/01P00C591900438/print',
    method: 'POST',
    body: { source: 'archive', id: 585, plate: 1, amsMapping: [0], useAms: true, allowColorMismatch: true, timelapse: true },
  });

  const job = await service.getPrintJob('job-12345678');
  assert.equal(job.state, 'succeeded');

  await assert.rejects(() => service.getPrintJob('bad'), (err) => err instanceof ControlBridgeError && err.statusCode === 400);
});
