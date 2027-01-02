'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  createControlSidecarServer,
  parsePrintersOutput,
  parseConfiguredSerials,
  validatePrinterState,
  sanitizePrintFilename,
  formatTrayToken,
  extractInspectInfo,
  buildPrintArgs,
} = require('../server');

async function startServer(options) {
  const server = createControlSidecarServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('parsePrintersOutput handles JSON and line-oriented output', () => {
  assert.deepEqual(
    parsePrintersOutput(JSON.stringify([{ serial: '01P00A391200123', name: 'Office P1S' }])),
    [{ serial: '01P00A391200123', name: 'Office P1S' }],
  );
  assert.deepEqual(
    parsePrintersOutput('Saved printers:\n0948CA541200999 name=Studio H2C\n'),
    [{ serial: '0948CA541200999', name: 'Studio H2C' }],
  );
  assert.deepEqual(
    parseConfiguredSerials('01P00A391200123:Office P1S, 0948CA541200999, bad'),
    [
      { serial: '01P00A391200123', name: 'Office P1S' },
      { serial: '0948CA541200999', name: '0948CA541200999' },
    ],
  );
});

test('validatePrinterState enforces allowed state per action', () => {
  assert.equal(validatePrinterState('pause', { gcode_state: 'RUNNING' }).ok, true);
  assert.equal(validatePrinterState('pause', { gcode_state: 'IDLE' }).ok, false);
  assert.equal(validatePrinterState('resume', { gcode_state: 'PAUSE' }).ok, true);
  assert.equal(validatePrinterState('resume', { gcode_state: 'RUNNING' }).ok, false);
  assert.equal(validatePrinterState('stop', { gcode_state: 'PREPARE' }).ok, true);
  assert.equal(validatePrinterState('stop', { gcode_state: 'RUNNING' }).ok, true);
  assert.equal(validatePrinterState('stop', { gcode_state: 'PAUSE' }).ok, true);
  assert.equal(validatePrinterState('stop', { gcode_state: 'FINISH' }).ok, false);
});

test('GET /health is unauthenticated and GET /printers requires bearer auth', async () => {
  const { baseUrl, close } = await startServer({
    authSecret: 'bridge-secret',
    runCli: async (args) => {
      assert.deepEqual(args, ['printers']);
      return { stdout: JSON.stringify([{ serial: '01P00A391200123', name: 'Office P1S' }]), stderr: '' };
    },
  });
  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, backend: 'bambu-headless' });

    const unauth = await fetch(`${baseUrl}/printers`);
    assert.equal(unauth.status, 401);

    const ok = await fetch(`${baseUrl}/printers`, {
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      actions: ['pause', 'resume', 'stop'],
      printers: [{ serial: '01P00A391200123', name: 'Office P1S', actions: ['pause', 'resume', 'stop'] }],
    });
  } finally {
    await close();
  }
});

test('POST /printers/:serial/:action executes pause, resume, and stop (mapped to cancel)', async () => {
  const calls = [];
  const stateByAction = { pause: 'RUNNING', resume: 'PAUSE', stop: 'RUNNING' };
  let expectedState = 'RUNNING';

  const { baseUrl, close } = await startServer({
    authSecret: 'bridge-secret',
    runCli: async (args) => {
      calls.push(args);
      if (args[0] === 'status') {
        return {
          stdout: `info line\n${JSON.stringify({ gcode_state: expectedState, subtask_name: 'Benchy_Plate1.gcode.3mf' })}`,
          stderr: '',
        };
      }
      return { stdout: 'ok', stderr: '' };
    },
  });

  try {
    for (const [action, expectedCli] of [['pause', 'pause'], ['resume', 'resume'], ['stop', 'cancel']]) {
      calls.length = 0;
      expectedState = stateByAction[action];
      const res = await fetch(`${baseUrl}/printers/01P00A391200123/${action}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer bridge-secret' },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, serial: '01P00A391200123', action });
      assert.deepEqual(calls, [
        ['status', '--serial', '01P00A391200123', '--json'],
        [expectedCli, '--serial', '01P00A391200123', '--job', 'Benchy_Plate1.gcode.3mf', '--yes'],
      ]);
    }
  } finally {
    await close();
  }
});

test('POST validates serial/action, state, and rejects concurrent commands per serial', async () => {
  let releaseStatus;
  const statusStarted = new Promise((resolve) => {
    releaseStatus = resolve;
  });
  let unblockStatus;
  const statusGate = new Promise((resolve) => {
    unblockStatus = resolve;
  });
  let mode = 'idle';

  const { baseUrl, close } = await startServer({
    authSecret: 'bridge-secret',
    runCli: async (args) => {
      if (args[0] === 'status' && mode === 'slow') {
        releaseStatus();
        await statusGate;
        return { stdout: JSON.stringify({ gcode_state: 'RUNNING', subtask_name: 'Part.3mf' }), stderr: '' };
      }
      if (args[0] === 'status' && mode === 'idle') {
        return { stdout: JSON.stringify({ gcode_state: 'IDLE', subtask_name: 'Part.3mf' }), stderr: '' };
      }
      return { stdout: 'ok', stderr: '' };
    },
  });

  try {
    const badSerial = await fetch(`${baseUrl}/printers/bad/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(badSerial.status, 400);

    const badAction = await fetch(`${baseUrl}/printers/01P00A391200123/home`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(badAction.status, 400);

    const wrongState = await fetch(`${baseUrl}/printers/01P00A391200123/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(wrongState.status, 409);

    mode = 'slow';
    const firstPromise = fetch(`${baseUrl}/printers/01P00A391200123/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    await statusStarted;
    const second = await fetch(`${baseUrl}/printers/01P00A391200123/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(second.status, 409);
    unblockStatus();
    const first = await firstPromise;
    assert.equal(first.status, 200);
  } finally {
    await close();
  }
});

test('POST maps CLI timeouts to 504 and CLI errors to 502', async () => {
  let failMode = 'timeout';
  const { baseUrl, close } = await startServer({
    authSecret: 'bridge-secret',
    runCli: async (args) => {
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ gcode_state: 'RUNNING', subtask_name: 'Part.3mf' }), stderr: '' };
      }
      if (failMode === 'timeout') {
        const err = new Error('timed out');
        err.killed = true;
        throw err;
      }
      const err = new Error('exit 1');
      err.stderr = 'MQTT signing failed';
      throw err;
    },
  });

  try {
    const timedOut = await fetch(`${baseUrl}/printers/01P00A391200123/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(timedOut.status, 504);

    failMode = 'exit';
    const failed = await fetch(`${baseUrl}/printers/01P00A391200123/pause`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(failed.status, 502);
    const body = await failed.json();
    assert.match(body.error, /MQTT signing failed/);
  } finally {
    await close();
  }
});

test('print helpers sanitize filenames, format trays, reject AMS HT, and enforce explicit slots', () => {
  assert.equal(sanitizePrintFilename('Name With Spaces.3mf'), 'Name_With_Spaces.gcode.3mf');
  assert.equal(sanitizePrintFilename('../weird (v2).gcode.3mf'), 'weird_v2.gcode.3mf');
  assert.equal(sanitizePrintFilename('!!!.3mf', 'archive-42'), 'archive-42.gcode.3mf');

  assert.equal(formatTrayToken(0), 'A1');
  assert.equal(formatTrayToken(3), 'A4');
  assert.equal(formatTrayToken(4), 'B1');
  assert.equal(formatTrayToken(15), 'D4');
  assert.equal(formatTrayToken(254), 'ext');
  assert.equal(formatTrayToken(255), 'ext-r');
  assert.throws(() => formatTrayToken(128), /AMS HT/);
  assert.throws(() => formatTrayToken(99), /Unsupported tray/);

  assert.deepEqual(extractInspectInfo({ plates: [{ id: 3 }], filaments: [{}, {}] }), { plate: 3, filamentCount: 2 });

  const singleArgs = buildPrintArgs({
    serial: '01P00C591900438',
    filePath: '/tmp/job.gcode.3mf',
    plate: 2,
    amsMapping: [0],
    allowColorMismatch: true,
    timelapse: true,
  });
  assert.deepEqual(singleArgs, [
    'print', '--serial', '01P00C591900438', '--plate', '2', '--tray', 'A1', '--repeat', '--allow-color-mismatch', '/tmp/job.gcode.3mf',
  ]);
  assert.equal(singleArgs.includes('--yes'), false);
  assert.equal(singleArgs.includes('--no-cloud-record'), false);

  const extArgs = buildPrintArgs({
    serial: '01P00C591900438',
    filePath: '/tmp/job.gcode.3mf',
    plate: 1,
    amsMapping: [254],
    timelapse: false,
  });
  assert.ok(extArgs.includes('--external'));
  assert.ok(extArgs.includes('--tray'));
  assert.ok(extArgs.includes('ext'));
  assert.ok(extArgs.includes('--no-timelapse'));

  const multiArgs = buildPrintArgs({
    serial: '01P00C591900438',
    filePath: '/tmp/job.gcode.3mf',
    plate: 1,
    amsMapping: [6, 4, 5, -1],
  });
  assert.ok(multiArgs.includes('--ams-map'));
  assert.ok(multiArgs.includes('B3,B1,B2'));

  assert.throws(() => buildPrintArgs({ serial: '01P00C591900438', filePath: '/tmp/a.gcode.3mf', plate: 1, amsMapping: [] }), /Explicit tray/);
  assert.throws(() => buildPrintArgs({ serial: '01P00C591900438', filePath: '/tmp/a.gcode.3mf', plate: 1, amsMapping: [0, 0] }), /Duplicate AMS/);
  assert.throws(() => buildPrintArgs({ serial: '01P00C591900438', filePath: '/tmp/a.gcode.3mf', plate: 1, amsMapping: [-1, 1] }), /explicit tray/);
});

async function waitForTerminalJob(baseUrl, jobId) {
  for (let i = 0; i < 50; i += 1) {
    const res = await fetch(`${baseUrl}/jobs/${jobId}`, {
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(res.status, 200);
    const job = await res.json();
    if (job.state !== 'running') return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Job ${jobId} did not finish in time`);
}

test('per-printer actions and async print job lifecycle succeed and clean up temp files', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sidecar-print-test-'));
  const cliCalls = [];
  let seenFilePath = null;
  let inspectFail = false;
  let liveState = 'FINISH';

  const { baseUrl, close } = await startServer({
    authSecret: 'bridge-secret',
    tempRootDir: tempRoot,
    configuredSerials: [
      { serial: '01P00C591900438', name: 'Sam P1S' },
      { serial: '31B8AP610800367', name: 'Vic H2C' },
    ],
    printSerials: new Set(['01P00C591900438']),
    bambuddyUrl: 'http://bambuddy.local:8900',
    bambuddyApiKey: 'bb-key',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'http://bambuddy.local:8900/api/v1/archives/585/download');
      assert.equal(init.headers['X-API-Key'], 'bb-key');
      return new Response(Buffer.from('fake-3mf-bytes'), {
        status: 200,
        headers: { 'Content-Disposition': 'attachment; filename="Name With Spaces.3mf"' },
      });
    },
    runCli: async (args) => {
      cliCalls.push(args);
      if (args[0] === 'inspect') {
        seenFilePath = args[args.length - 1];
        if (inspectFail) {
          const err = new Error('exit 2');
          err.code = 2;
          err.stdout = '';
          err.stderr = 'The sliced file must target Bambu Lab H2D or P1S.';
          throw err;
        }
        return { stdout: JSON.stringify({ plates: [{ id: 3 }], filaments: [{ id: 1 }] }), stderr: '' };
      }
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ gcode_state: liveState }), stderr: '' };
      }
      return { stdout: 'started', stderr: '' };
    },
  });

  try {
    const printersRes = await fetch(`${baseUrl}/printers`, {
      headers: { Authorization: 'Bearer bridge-secret' },
    });
    assert.equal(printersRes.status, 200);
    assert.deepEqual(await printersRes.json(), {
      actions: ['pause', 'resume', 'stop', 'print'],
      printers: [
        { serial: '01P00C591900438', name: 'Sam P1S', actions: ['pause', 'resume', 'stop', 'print'] },
        { serial: '31B8AP610800367', name: 'Vic H2C', actions: ['pause', 'resume', 'stop'] },
      ],
    });

    // H2C serial is rejected with 403.
    const h2cRes = await fetch(`${baseUrl}/printers/31B8AP610800367/print`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'archive', id: 585, amsMapping: [0] }),
    });
    assert.equal(h2cRes.status, 403);

    // Invalid tray / AMS HT fails synchronously with 400.
    const htRes = await fetch(`${baseUrl}/printers/01P00C591900438/print`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'archive', id: 585, amsMapping: [128] }),
    });
    assert.equal(htRes.status, 400);

    // Happy path: 202 -> completed with sanitized filename and detected plate 3.
    const startRes = await fetch(`${baseUrl}/printers/01P00C591900438/print`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'archive', id: 585, amsMapping: [1] }),
    });
    assert.equal(startRes.status, 202);
    const started = await startRes.json();
    assert.equal(started.state, 'running');
    const completed = await waitForTerminalJob(baseUrl, started.jobId);
    assert.equal(completed.state, 'succeeded');
    assert.equal(completed.stage, 'completed');
    assert.match(seenFilePath, /Name_With_Spaces\.gcode\.3mf$/);
    const printCall = cliCalls.find((c) => c[0] === 'print');
    assert.ok(printCall.includes('--plate') && printCall.includes('3'));
    assert.ok(printCall.includes('--tray') && printCall.includes('A2'));
    assert.ok(printCall.includes('--repeat'));
    assert.deepEqual(await fs.readdir(tempRoot), []);

    // Exit code 2 plain-text error surfaces cleanly.
    inspectFail = true;
    const failRes = await fetch(`${baseUrl}/printers/01P00C591900438/print`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'archive', id: 585, amsMapping: [0] }),
    });
    assert.equal(failRes.status, 202);
    const failedJob = await waitForTerminalJob(baseUrl, (await failRes.json()).jobId);
    assert.equal(failedJob.state, 'failed');
    assert.match(failedJob.error, /must target Bambu Lab H2D or P1S/);

    // Busy printer is rejected before print runs.
    inspectFail = false;
    liveState = 'RUNNING';
    const busyRes = await fetch(`${baseUrl}/printers/01P00C591900438/print`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bridge-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'archive', id: 585, amsMapping: [0] }),
    });
    assert.equal(busyRes.status, 202);
    const busyJob = await waitForTerminalJob(baseUrl, (await busyRes.json()).jobId);
    assert.equal(busyJob.state, 'failed');
    assert.match(busyJob.error, /Printer is busy/);
    assert.deepEqual(await fs.readdir(tempRoot), []);
  } finally {
    await close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});
