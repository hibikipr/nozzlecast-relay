'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createControlSidecarServer,
  parsePrintersOutput,
  parseConfiguredSerials,
  validatePrinterState,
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
      printers: [{ serial: '01P00A391200123', name: 'Office P1S' }],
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
