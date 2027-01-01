'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createControlSidecarServer,
  parsePrinters,
  validatePrinterState,
  extractActiveJob,
  extractPrinterState,
} = require('../server');

const SERIAL = '01P00A391200123';
const AUTH = { Authorization: 'Bearer bridge-secret' };

async function startServer(options) {
  const server = createControlSidecarServer({
    authSecret: 'bridge-secret',
    printers: parsePrinters(`${SERIAL}=192.168.1.50,0948CA541200999=printer-two.lan`),
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const post = (baseUrl, serial, action) => fetch(`${baseUrl}/printers/${serial}/${action}`, { method: 'POST', headers: AUTH });

// The real `bambu.py status --json` snapshot uses `state` and `job` (see its snapshot()).
const status = (state, job = 'Benchy_Plate1.gcode.3mf') => ({ stdout: JSON.stringify({ state, job, percent: 12 }), stderr: '' });

test('parsePrinters maps each serial to its own LAN address and rejects bad entries', () => {
  assert.deepEqual(
    [...parsePrinters(` ${SERIAL}=192.168.1.50 , 0948CA541200999=printer-two.lan ,`)],
    [[SERIAL, '192.168.1.50'], ['0948CA541200999', 'printer-two.lan']],
  );
  assert.equal(parsePrinters('').size, 0);
  assert.throws(() => parsePrinters(SERIAL), /needs a LAN address/);
  assert.throws(() => parsePrinters(`${SERIAL}=`), /needs a LAN address/);
  assert.throws(() => parsePrinters(`${SERIAL}=--help`), /needs a LAN address/);
  assert.throws(() => parsePrinters(`${SERIAL}=1.2.3.4 --yes`), /needs a LAN address/);
  assert.throws(() => parsePrinters('bad=192.168.1.50'), /invalid serial/);
  assert.throws(() => parsePrinters(`${SERIAL}=1.2.3.4,${SERIAL}=1.2.3.5`), /listed twice/);
});

test('state and job are read from the real status shape and the raw MQTT shape', () => {
  assert.equal(extractPrinterState({ state: 'running' }), 'RUNNING');
  assert.equal(extractPrinterState({ gcode_state: 'PAUSE' }), 'PAUSE');
  assert.equal(extractPrinterState({}), 'UNKNOWN');
  assert.equal(extractActiveJob({ job: 'a.3mf' }), 'a.3mf');
  assert.equal(extractActiveJob({ subtask_name: 'b.3mf' }), 'b.3mf');
  assert.equal(extractActiveJob({}), null);
});

test('validatePrinterState enforces allowed state per action', () => {
  assert.equal(validatePrinterState('pause', { state: 'RUNNING' }).ok, true);
  assert.equal(validatePrinterState('pause', { state: 'IDLE' }).ok, false);
  assert.equal(validatePrinterState('resume', { state: 'PAUSE' }).ok, true);
  assert.equal(validatePrinterState('resume', { state: 'RUNNING' }).ok, false);
  assert.equal(validatePrinterState('stop', { state: 'PREPARE' }).ok, true);
  assert.equal(validatePrinterState('stop', { state: 'RUNNING' }).ok, true);
  assert.equal(validatePrinterState('stop', { state: 'PAUSE' }).ok, true);
  assert.equal(validatePrinterState('stop', { state: 'FINISH' }).ok, false);
});

test('the server refuses to start without a printer map', () => {
  assert.throws(() => createControlSidecarServer({ authSecret: 's', runCli: async () => ({}), printers: new Map() }), /at least one printer/);
});

test('GET /health is unauthenticated; GET /printers lists configured printers only and runs no CLI', async () => {
  const { baseUrl, close } = await startServer({
    runCli: async () => { throw new Error('the CLI must not run for /printers'); },
  });
  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, backend: 'bambu-headless' });

    assert.equal((await fetch(`${baseUrl}/printers`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/printers`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

    const ok = await fetch(`${baseUrl}/printers`, { headers: AUTH });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {
      actions: ['pause', 'resume', 'stop'],
      printers: [{ serial: SERIAL, name: SERIAL }, { serial: '0948CA541200999', name: '0948CA541200999' }],
    });
  } finally {
    await close();
  }
});

test('pause, resume and stop (cancel) dial the right printer address for each printer', async () => {
  const calls = [];
  let current = 'RUNNING';
  const { baseUrl, close } = await startServer({
    runCli: async (args) => {
      calls.push(args);
      return args[0] === 'status' ? status(current) : { stdout: '{"confirmed":true}', stderr: '' };
    },
  });
  try {
    for (const [serial, host] of [[SERIAL, '192.168.1.50'], ['0948CA541200999', 'printer-two.lan']]) {
      for (const [action, cli, state] of [['pause', 'pause', 'RUNNING'], ['resume', 'resume', 'PAUSE'], ['stop', 'cancel', 'RUNNING']]) {
        calls.length = 0;
        current = state;
        const res = await post(baseUrl, serial, action);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { ok: true, serial, action });
        assert.deepEqual(calls, [
          ['status', `--host=${host}`, `--serial=${serial}`, '--json'],
          [cli, `--host=${host}`, `--serial=${serial}`, '--job=Benchy_Plate1.gcode.3mf', '--yes', '--json'],
        ]);
      }
    }
  } finally {
    await close();
  }
});

test('a job name that looks like an option is passed as a value, never as an option', async () => {
  const calls = [];
  const { baseUrl, close } = await startServer({
    runCli: async (args) => {
      calls.push(args);
      return args[0] === 'status' ? status('RUNNING', '--force') : { stdout: '{}', stderr: '' };
    },
  });
  try {
    assert.equal((await post(baseUrl, SERIAL, 'pause')).status, 200);
    assert.ok(calls[1].includes('--job=--force'));
    assert.ok(!calls[1].includes('--force'));
  } finally {
    await close();
  }
});

test('POST validates serial, action and configuration, and checks state before sending', async () => {
  const calls = [];
  const { baseUrl, close } = await startServer({
    runCli: async (args) => { calls.push(args); return status('IDLE'); },
  });
  try {
    assert.equal((await post(baseUrl, 'bad', 'pause')).status, 400);
    assert.equal((await post(baseUrl, SERIAL, 'home')).status, 400);
    assert.equal((await post(baseUrl, '01P00A999999999', 'pause')).status, 404);
    assert.equal(calls.length, 0);

    const wrongState = await post(baseUrl, SERIAL, 'pause');
    assert.equal(wrongState.status, 409);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'status');

    const noAuth = await fetch(`${baseUrl}/printers/${SERIAL}/pause`, { method: 'POST' });
    assert.equal(noAuth.status, 401);
  } finally {
    await close();
  }
});

test('a missing job name is refused without sending anything', async () => {
  const calls = [];
  const { baseUrl, close } = await startServer({
    runCli: async (args) => { calls.push(args); return { stdout: JSON.stringify({ state: 'RUNNING' }), stderr: '' }; },
  });
  try {
    assert.equal((await post(baseUrl, SERIAL, 'pause')).status, 409);
    assert.equal(calls.length, 1);
  } finally {
    await close();
  }
});

test('commands for one printer are serialized, other printers are not blocked', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const { baseUrl, close } = await startServer({
    runCli: async (args) => {
      if (args[0] === 'status' && args.includes(`--serial=${SERIAL}`)) {
        started();
        await gate;
      }
      return args[0] === 'status' ? status('RUNNING') : { stdout: '{}', stderr: '' };
    },
  });
  try {
    const first = post(baseUrl, SERIAL, 'pause');
    await startedPromise;
    assert.equal((await post(baseUrl, SERIAL, 'pause')).status, 409);
    assert.equal((await post(baseUrl, '0948CA541200999', 'pause')).status, 200);
    release();
    assert.equal((await first).status, 200);
  } finally {
    await close();
  }
});

test('timeouts and failures say whether the command may already have been applied', async () => {
  let mode;
  const { baseUrl, close } = await startServer({
    runCli: async (args) => {
      if (args[0] === 'status') {
        if (mode === 'status-timeout') { const e = new Error('t'); e.killed = true; throw e; }
        return status('RUNNING');
      }
      if (mode === 'control-timeout') { const e = new Error('t'); e.killed = true; throw e; }
      const e = new Error('exit 2');
      e.stderr = 'ERROR: Control outcome is uncertain or rejected.';
      throw e;
    },
  });
  try {
    mode = 'status-timeout';
    let res = await post(baseUrl, SERIAL, 'pause');
    assert.equal(res.status, 504);
    assert.match((await res.json()).error, /reading printer status/);

    mode = 'control-timeout';
    res = await post(baseUrl, SERIAL, 'pause');
    assert.equal(res.status, 504);
    assert.match((await res.json()).error, /may have been applied/);

    mode = 'unconfirmed';
    res = await post(baseUrl, SERIAL, 'pause');
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /did not confirm.*check the printer before retrying/);
  } finally {
    await close();
  }
});
