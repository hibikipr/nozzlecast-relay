'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { execFile } = require('node:child_process');

const SUPPORTED_ACTIONS = ['pause', 'resume', 'stop'];
const ACTION_TO_CLI = {
  pause: 'pause',
  resume: 'resume',
  stop: 'cancel',
};
const SERIAL_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;
// A LAN address or hostname. Must start and end with an alphanumeric so it can never look like a
// command-line option when handed to the CLI.
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
// The NozzleCast apps give a control request 55 s, so the relay (52 s) must answer before that, and
// the sidecar's two CLI calls must fit inside the relay's budget. bambu-headless allows a command up
// to 95 s to be confirmed; cutting it off earlier is safe, because a timeout after dispatch is
// reported as "may have been applied, check the printer" and never retried.
const DEFAULT_TIMEOUT_MS = 35000;
const DEFAULT_STATUS_TIMEOUT_MS = 15000;
const DEFAULT_PORT = 3004;
const DEFAULT_LISTEN_HOST = '127.0.0.1';

function secretsMatch(provided, expected) {
  const a = Buffer.from(provided || '');
  const b = Buffer.from(expected || '');
  const length = Math.max(a.length, b.length, 1);
  const paddedA = Buffer.alloc(length);
  const paddedB = Buffer.alloc(length);
  a.copy(paddedA);
  b.copy(paddedB);
  return crypto.timingSafeEqual(paddedA, paddedB) && a.length === b.length;
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sanitizeOutputSnippet(text, maxLength = 240) {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

function parseJsonFromOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) throw new Error('Empty JSON output from CLI');
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.search(/[{[]/);
    if (firstBrace === -1) throw new Error('No JSON payload found in CLI output');
    return JSON.parse(trimmed.slice(firstBrace));
  }
}

// PRINTERS="SERIAL=HOST,SERIAL=HOST": every printer this sidecar may control and the LAN address
// the CLI must dial for it. bambu-headless does not discover addresses, and each printer has its
// own, so an entry without a valid host is refused rather than guessed. Throws on a bad entry:
// a typo here should stop the sidecar from starting, not silently drop a printer.
function parsePrinters(raw) {
  const printers = new Map();
  for (const entry of String(raw || '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('=');
    const serial = (sep === -1 ? trimmed : trimmed.slice(0, sep)).trim();
    const host = (sep === -1 ? '' : trimmed.slice(sep + 1)).trim();
    if (!SERIAL_PATTERN.test(serial)) throw new Error(`PRINTERS: invalid serial "${serial}"`);
    if (!HOST_PATTERN.test(host)) throw new Error(`PRINTERS: ${serial} needs a LAN address or hostname (SERIAL=HOST)`);
    if (printers.has(serial)) throw new Error(`PRINTERS: ${serial} is listed twice`);
    printers.set(serial, host);
  }
  return printers;
}

function extractPrinterState(statusJson) {
  const candidates = [
    statusJson?.gcode_state,
    statusJson?.state,
    statusJson?.print?.gcode_state,
    statusJson?.status?.gcode_state,
    statusJson?.status?.state,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim().toUpperCase();
    }
  }
  return 'UNKNOWN';
}

function extractActiveJob(statusJson) {
  const candidates = [
    statusJson?.subtask_name,
    statusJson?.job,
    statusJson?.job_name,
    statusJson?.print?.subtask_name,
    statusJson?.status?.subtask_name,
    statusJson?.status?.job,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function validatePrinterState(action, statusJson) {
  const state = extractPrinterState(statusJson);
  if (action === 'pause' && state !== 'RUNNING') {
    return { ok: false, state, error: `Printer is not currently printing (state: ${state})` };
  }
  if (action === 'resume' && state !== 'PAUSE') {
    return { ok: false, state, error: `Printer is not paused (state: ${state})` };
  }
  if (action === 'stop' && !['PREPARE', 'RUNNING', 'PAUSE'].includes(state)) {
    return { ok: false, state, error: `No active print to stop (state: ${state})` };
  }
  return { ok: true, state, error: null };
}

function createExecFileRunner({ cliBin, cliBaseArgs, timeoutMs }) {
  return (args, options = {}) => new Promise((resolve, reject) => {
    execFile(
      cliBin,
      [...cliBaseArgs, ...args],
      {
        timeout: options.timeoutMs ?? timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: process.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

function createControlSidecarServer({
  authSecret,
  runCli,
  printers,
  actions = SUPPORTED_ACTIONS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  statusTimeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
} = {}) {
  if (!authSecret) throw new Error('CONTROL_BRIDGE_SECRET is required');
  if (typeof runCli !== 'function') throw new Error('runCli function is required');
  if (!(printers instanceof Map) || printers.size === 0) throw new Error('at least one printer (SERIAL=HOST) is required');

  const allowedActions = actions.filter((a) => SUPPORTED_ACTIONS.includes(a));
  const inFlight = new Set();

  // Every CLI call names its printer explicitly. `--opt=value` keeps a value that begins with "-"
  // (a job name comes from the printer) from being read as an option.
  const target = (serial) => [`--host=${printers.get(serial)}`, `--serial=${serial}`];

  const handleRequest = async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, backend: 'bambu-headless' });
      return;
    }

    const authHeader = req.headers.authorization || '';
    if (!secretsMatch(authHeader, `Bearer ${authSecret}`)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    if (method === 'GET' && pathname === '/printers') {
      sendJson(res, 200, {
        actions: allowedActions,
        printers: [...printers.keys()].map((serial) => ({ serial, name: serial })),
      });
      return;
    }

    const match = pathname.match(/^\/printers\/([^/]+)\/([^/]+)$/);
    if (method === 'POST' && match) {
      let serial;
      let action;
      try {
        serial = decodeURIComponent(match[1]);
        action = decodeURIComponent(match[2]).toLowerCase();
      } catch {
        sendJson(res, 400, { error: 'Invalid URL encoding' });
        return;
      }

      if (!SERIAL_PATTERN.test(serial)) {
        sendJson(res, 400, { error: 'Invalid printer serial' });
        return;
      }
      if (!allowedActions.includes(action)) {
        sendJson(res, 400, { error: `Unsupported action: require one of ${allowedActions.join(', ')}` });
        return;
      }
      if (!printers.has(serial)) {
        sendJson(res, 404, { error: 'Printer is not configured on this sidecar' });
        return;
      }
      if (inFlight.has(serial)) {
        sendJson(res, 409, { error: 'Another command is already in progress for this printer' });
        return;
      }

      inFlight.add(serial);
      let dispatched = false;
      try {
        const statusResult = await runCli(['status', ...target(serial), '--json'], { timeoutMs: statusTimeoutMs });
        let statusJson;
        try {
          statusJson = parseJsonFromOutput(statusResult.stdout);
        } catch (parseErr) {
          sendJson(res, 502, { error: `Unreadable status JSON from CLI: ${sanitizeOutputSnippet(parseErr.message)}` });
          return;
        }

        const stateCheck = validatePrinterState(action, statusJson);
        if (!stateCheck.ok) {
          sendJson(res, 409, { error: stateCheck.error });
          return;
        }

        const jobName = extractActiveJob(statusJson);
        if (!jobName) {
          sendJson(res, 409, { error: 'Could not determine active job name from printer status' });
          return;
        }

        dispatched = true;
        await runCli([ACTION_TO_CLI[action], ...target(serial), `--job=${jobName}`, '--yes', '--json'], { timeoutMs });
        sendJson(res, 200, { ok: true, serial, action });
      } catch (error) {
        if (error.killed || error.code === 'ETIMEDOUT') {
          // Once the command was dispatched, a timeout means "unknown", not "failed": say so, and
          // never retry for the caller.
          sendJson(res, 504, {
            error: dispatched
              ? 'Timed out waiting for the printer to confirm. The command may have been applied; check the printer before retrying.'
              : 'Timed out reading printer status',
          });
          return;
        }
        const detail = sanitizeOutputSnippet(error.stderr || error.stdout || error.message);
        sendJson(res, 502, {
          error: dispatched
            ? `The printer did not confirm the command (it may still have been applied; check the printer before retrying). ${detail}`.trim()
            : (detail || 'Printer control command failed'),
        });
      } finally {
        inFlight.delete(serial);
      }
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  };

  return http.createServer((req, res) => {
    Promise.resolve(handleRequest(req, res)).catch((error) => {
      console.error('control-sidecar unhandled error:', error);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal error' });
      }
    });
  });
}

function main() {
  const authSecret = process.env.CONTROL_BRIDGE_SECRET;
  if (!authSecret) {
    console.error('Missing required env var: CONTROL_BRIDGE_SECRET');
    process.exit(1);
  }
  let printers;
  try {
    printers = parsePrinters(process.env.PRINTERS);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (printers.size === 0) {
    console.error('Missing required env var: PRINTERS (SERIAL=HOST[,SERIAL=HOST...])');
    process.exit(1);
  }
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const listenHost = process.env.LISTEN_HOST || DEFAULT_LISTEN_HOST;
  const timeoutMs = Number(process.env.CONTROL_COMMAND_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const statusTimeoutMs = Number(process.env.CONTROL_STATUS_TIMEOUT_MS) || DEFAULT_STATUS_TIMEOUT_MS;
  const cliBin = process.env.BAMBU_HEADLESS_BIN || 'python3';
  const rawArgs = (process.env.BAMBU_HEADLESS_ARGS || '/opt/bambu-headless/bambu.py').trim();
  const cliBaseArgs = rawArgs ? rawArgs.split(/\s+/) : [];

  const runCli = createExecFileRunner({ cliBin, cliBaseArgs, timeoutMs });
  const server = createControlSidecarServer({ authSecret, runCli, printers, timeoutMs, statusTimeoutMs });

  server.listen(port, listenHost, () => {
    console.log(`bambu-control-sidecar listening on ${listenHost}:${port} for ${printers.size} printer(s)`);
  });

  const shutdown = () => {
    console.log('Shutting down control sidecar...');
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main();
}

module.exports = {
  SUPPORTED_ACTIONS,
  ACTION_TO_CLI,
  createControlSidecarServer,
  parsePrinters,
  extractPrinterState,
  extractActiveJob,
  validatePrinterState,
  main,
};
