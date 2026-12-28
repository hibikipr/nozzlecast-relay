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
const DEFAULT_TIMEOUT_MS = 45000;
const DEFAULT_PORT = 3004;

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

function parseConfiguredSerials(raw) {
  if (!raw) return [];
  const seen = new Set();
  const list = [];
  for (const entry of String(raw).split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf(':');
    const serial = (sep === -1 ? trimmed : trimmed.slice(0, sep)).trim();
    const name = (sep === -1 ? '' : trimmed.slice(sep + 1)).trim();
    if (!SERIAL_PATTERN.test(serial) || seen.has(serial)) continue;
    seen.add(serial);
    list.push({ serial, name: name || serial });
  }
  return list;
}

function parsePrintersOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return [];

  try {
    const parsed = parseJsonFromOutput(trimmed);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.printers)
        ? parsed.printers
        : [];
    const seen = new Set();
    const printers = [];
    for (const item of items) {
      if (typeof item === 'string') {
        const serial = item.trim();
        if (SERIAL_PATTERN.test(serial) && !seen.has(serial)) {
          seen.add(serial);
          printers.push({ serial, name: serial });
        }
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const serial = String(item.serial || item.serial_number || item.dev_id || item.id || '').trim();
      if (!SERIAL_PATTERN.test(serial) || seen.has(serial)) continue;
      seen.add(serial);
      const name = String(item.name || item.dev_name || serial).trim() || serial;
      printers.push({ serial, name });
    }
    if (printers.length > 0) return printers;
  } catch {
    // Fall through to line-oriented parsing.
  }

  const seen = new Set();
  const printers = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    // Match Bambu-style serial tokens (e.g. 01P00A391200123, 0948CA541200999) or key=value lines.
    const labeledMatch = clean.match(/serial\s*[:=]\s*([A-Za-z0-9_-]{6,32})/i);
    const tokenMatch = labeledMatch || clean.match(/\b([0-9]{2}[A-Za-z0-9]{10,20})\b/) || clean.match(/^([A-Za-z0-9_-]{6,32})$/);
    if (!tokenMatch) continue;
    const serial = tokenMatch[1];
    if (!SERIAL_PATTERN.test(serial) || seen.has(serial)) continue;
    seen.add(serial);
    const nameMatch = clean.match(/name\s*[:=]\s*([^,;|]+)/i);
    const name = nameMatch ? nameMatch[1].trim() : serial;
    printers.push({ serial, name: name || serial });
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
  actions = SUPPORTED_ACTIONS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  configuredSerials = [],
} = {}) {
  if (!authSecret) throw new Error('CONTROL_BRIDGE_SECRET is required');
  if (typeof runCli !== 'function') throw new Error('runCli function is required');

  const allowedActions = actions.filter((a) => SUPPORTED_ACTIONS.includes(a));
  const inFlight = new Map();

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
      if (configuredSerials.length > 0) {
        sendJson(res, 200, { actions: allowedActions, printers: configuredSerials });
        return;
      }
      try {
        const result = await runCli(['printers'], { timeoutMs: Math.min(timeoutMs, 15000) });
        const printers = parsePrintersOutput(result.stdout);
        sendJson(res, 200, { actions: allowedActions, printers });
      } catch (error) {
        if (error.killed || error.code === 'ETIMEDOUT') {
          sendJson(res, 504, { error: 'Listing printers timed out' });
          return;
        }
        const detail = sanitizeOutputSnippet(error.stderr || error.stdout || error.message);
        sendJson(res, 502, { error: detail || 'Failed to list printers from control CLI' });
      }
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
      if (inFlight.get(serial)) {
        sendJson(res, 409, { error: 'Another command is already in progress for this printer' });
        return;
      }

      inFlight.set(serial, true);
      try {
        const statusResult = await runCli(['status', '--serial', serial, '--json'], { timeoutMs });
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

        const cliAction = ACTION_TO_CLI[action];
        await runCli([cliAction, '--serial', serial, '--job', jobName, '--yes'], { timeoutMs });
        sendJson(res, 200, { ok: true, serial, action });
      } catch (error) {
        if (error.killed || error.code === 'ETIMEDOUT') {
          sendJson(res, 504, { error: 'Printer control command timed out' });
          return;
        }
        const detail = sanitizeOutputSnippet(error.stderr || error.stdout || error.message);
        sendJson(res, 502, { error: detail || 'Printer control command failed' });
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
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const timeoutMs = Number(process.env.CONTROL_COMMAND_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const cliBin = process.env.BAMBU_HEADLESS_BIN || 'python3';
  const rawArgs = (process.env.BAMBU_HEADLESS_ARGS || '/opt/bambu-headless/bambu.py').trim();
  const cliBaseArgs = rawArgs ? rawArgs.split(/\s+/) : [];
  const configuredSerials = parseConfiguredSerials(process.env.PRINTER_SERIALS);

  const runCli = createExecFileRunner({ cliBin, cliBaseArgs, timeoutMs });
  const server = createControlSidecarServer({ authSecret, runCli, timeoutMs, configuredSerials });

  server.listen(port, () => {
    console.log(`bambu-control-sidecar listening on :${port}`);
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
  parsePrintersOutput,
  parseConfiguredSerials,
  extractPrinterState,
  extractActiveJob,
  validatePrinterState,
  main,
};
