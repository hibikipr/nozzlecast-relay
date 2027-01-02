'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const JOB_CONTROL_ACTIONS = ['pause', 'resume', 'stop'];
const SUPPORTED_ACTIONS = [...JOB_CONTROL_ACTIONS, 'print'];
const ACTION_TO_CLI = {
  pause: 'pause',
  resume: 'resume',
  stop: 'cancel',
};
const SERIAL_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_TIMEOUT_MS = 45000;
const DEFAULT_PRINT_TIMEOUT_MS = 300000;
const DEFAULT_PORT = 3004;
const MAX_JSON_BODY_BYTES = 64 * 1024;
const FINISHED_JOB_TTL_MS = 30 * 60 * 1000;
const MAX_TRACKED_JOBS = 50;
const BUSY_STATES = new Set(['PREPARE', 'RUNNING', 'PAUSE']);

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

function sanitizePrintFilename(rawName, fallbackStem = 'print-job') {
  const cleanFallback = String(fallbackStem || 'print-job')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 64) || 'print-job';
  let base = path.posix.basename(String(rawName || '').replace(/\\/g, '/')).trim();
  base = base.replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '');
  const stem = base
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '')
    .replace(/[._-]+$/, '')
    .slice(0, 64);
  return `${stem || cleanFallback}.gcode.3mf`;
}

function extractContentDispositionFilename(headerValue) {
  if (!headerValue) return null;
  const raw = String(headerValue);
  const utf8Match = raw.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      return utf8Match[1].trim().replace(/^["']|["']$/g, '');
    }
  }
  const basicMatch = raw.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
  return basicMatch ? (basicMatch[1] || basicMatch[2] || '').trim() : null;
}

function formatTrayToken(globalId) {
  if (!Number.isInteger(globalId)) {
    throw new Error(`Unsupported tray id: ${globalId}`);
  }
  if (globalId >= 0 && globalId <= 15) {
    const unit = ['A', 'B', 'C', 'D'][Math.floor(globalId / 4)];
    const slot = (globalId % 4) + 1;
    return `${unit}${slot}`;
  }
  if (globalId === 254) return 'ext';
  if (globalId === 255) return 'ext-r';
  if (globalId >= 128 && globalId <= 135) {
    throw new Error('AMS HT slots are not supported by bambu-headless 0.3.0 yet');
  }
  throw new Error(`Unsupported tray id: ${globalId}`);
}

function extractInspectInfo(inspectJson) {
  const candidates = [
    inspectJson?.plate,
    inspectJson?.plate_id,
    inspectJson?.default_plate,
    Array.isArray(inspectJson?.plates) ? (inspectJson.plates[0]?.id ?? inspectJson.plates[0]?.index) : undefined,
  ];
  let plate = null;
  for (const candidate of candidates) {
    const num = Number(candidate);
    if (Number.isInteger(num) && num > 0) {
      plate = num;
      break;
    }
  }

  let filamentCount = null;
  if (Array.isArray(inspectJson?.filaments)) {
    filamentCount = inspectJson.filaments.length;
  } else if (Number.isInteger(Number(inspectJson?.filament_count)) && Number(inspectJson.filament_count) > 0) {
    filamentCount = Number(inspectJson.filament_count);
  }
  return { plate, filamentCount };
}

function buildPrintArgs({
  serial,
  filePath,
  plate,
  amsMapping,
  useAms = true,
  allowColorMismatch = true,
  timelapse = true,
}) {
  if (!SERIAL_PATTERN.test(String(serial || ''))) {
    throw new Error('Invalid printer serial');
  }
  const plateNum = Number(plate);
  if (!Number.isInteger(plateNum) || plateNum <= 0) {
    throw new Error('plate must be a positive integer');
  }
  if (!Array.isArray(amsMapping)) {
    throw new Error('Explicit tray or AMS slot selection is required for relay prints');
  }

  // Trim trailing unused (-1) entries only; reject leading/interior gaps.
  const trimmed = [...amsMapping];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === -1) {
    trimmed.pop();
  }
  if (trimmed.length === 0) {
    throw new Error('Explicit tray or AMS slot selection is required for relay prints');
  }
  if (trimmed.some((entry) => !Number.isInteger(entry) || entry < 0)) {
    throw new Error('All active filament slots must have an explicit tray mapping');
  }

  const tokens = trimmed.map(formatTrayToken);
  const slotArgs = [];
  if (tokens.length === 1) {
    if (trimmed[0] === 254 || trimmed[0] === 255 || useAms === false) {
      slotArgs.push('--external', '--tray', tokens[0]);
    } else {
      slotArgs.push('--tray', tokens[0]);
    }
  } else {
    const unique = new Set(tokens);
    if (unique.size !== tokens.length) {
      throw new Error('Duplicate AMS slots are not supported by --ams-map');
    }
    slotArgs.push('--ams-map', tokens.join(','));
  }

  const args = ['print', '--serial', serial, '--plate', String(plateNum), ...slotArgs, '--repeat'];
  if (allowColorMismatch !== false) {
    args.push('--allow-color-mismatch');
  }
  if (timelapse === false) {
    args.push('--no-timelapse');
  }
  args.push(filePath);
  return args;
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        const err = new Error('Request body is required');
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function validatePrintRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Invalid print request body');
  }
  const source = String(body.source || '').toLowerCase();
  if (source !== 'archive' && source !== 'library') {
    throw new Error('source must be archive or library');
  }
  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('id must be a positive integer');
  }
  let plate = null;
  if (body.plate !== undefined && body.plate !== null) {
    const parsedPlate = Number(body.plate);
    if (!Number.isInteger(parsedPlate) || parsedPlate <= 0) {
      throw new Error('plate must be a positive integer');
    }
    plate = parsedPlate;
  }
  const useAms = body.useAms !== false;
  const allowColorMismatch = body.allowColorMismatch !== false;
  const timelapse = body.timelapse !== false;

  // Validate tray / amsMapping synchronously before accepting the job.
  buildPrintArgs({
    serial: 'VALIDATION00',
    filePath: '/tmp/validation.gcode.3mf',
    plate: plate ?? 1,
    amsMapping: body.amsMapping,
    useAms,
    allowColorMismatch,
    timelapse,
  });

  return {
    source,
    id,
    plate,
    amsMapping: body.amsMapping,
    useAms,
    allowColorMismatch,
    timelapse,
  };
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
  actions = JOB_CONTROL_ACTIONS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  printTimeoutMs = DEFAULT_PRINT_TIMEOUT_MS,
  configuredSerials = [],
  printSerials = new Set(),
  bambuddyUrl = null,
  bambuddyApiKey = null,
  fetchImpl = fetch,
  tempRootDir = os.tmpdir(),
  now = Date.now,
} = {}) {
  if (!authSecret) throw new Error('CONTROL_BRIDGE_SECRET is required');
  if (typeof runCli !== 'function') throw new Error('runCli function is required');

  const allowedJobActions = actions.filter((a) => JOB_CONTROL_ACTIONS.includes(a));
  const normalizedBambuddyUrl = bambuddyUrl ? String(bambuddyUrl).replace(/\/$/, '') : null;
  const printSerialSet = printSerials instanceof Set
    ? printSerials
    : new Set(Array.isArray(printSerials) ? printSerials : []);
  const printEnabled = Boolean(printSerialSet.size > 0 && normalizedBambuddyUrl && bambuddyApiKey);

  const actionsForSerial = (serial) => (
    printEnabled && printSerialSet.has(serial)
      ? [...allowedJobActions, 'print']
      : [...allowedJobActions]
  );

  const inFlight = new Map();
  const printJobs = new Map();

  const prunePrintJobs = () => {
    const cutoff = now() - FINISHED_JOB_TTL_MS;
    for (const [id, job] of printJobs) {
      if (job.state !== 'running' && job.updatedAtMs < cutoff) {
        printJobs.delete(id);
      }
    }
    if (printJobs.size <= MAX_TRACKED_JOBS) return;
    const finished = [...printJobs.values()]
      .filter((job) => job.state !== 'running')
      .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    for (const job of finished) {
      if (printJobs.size <= MAX_TRACKED_JOBS) break;
      printJobs.delete(job.jobId);
    }
  };

  const publicJobView = (job) => ({
    jobId: job.jobId,
    serial: job.serial,
    source: job.source,
    id: job.id,
    state: job.state,
    stage: job.stage,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  });

  const updateJob = (job, patch) => {
    Object.assign(job, patch);
    const ts = now();
    job.updatedAtMs = ts;
    job.updatedAt = new Date(ts).toISOString();
  };

  const runPrintJob = async (job, serial, reqPayload) => {
    let tempDir = null;
    try {
      const downloadPath = reqPayload.source === 'archive'
        ? `/api/v1/archives/${reqPayload.id}/download`
        : `/api/v1/library/files/${reqPayload.id}/download`;
      const downloadRes = await fetchImpl(`${normalizedBambuddyUrl}${downloadPath}`, {
        headers: { 'X-API-Key': bambuddyApiKey },
        signal: AbortSignal.timeout(Math.min(printTimeoutMs, 120000)),
      });
      if (!downloadRes.ok) {
        throw new Error(`Failed to download 3MF from Bambuddy (HTTP ${downloadRes.status})`);
      }
      const buffer = Buffer.from(await downloadRes.arrayBuffer());
      if (buffer.length === 0) {
        throw new Error('Downloaded 3MF file is empty');
      }

      tempDir = await fs.mkdtemp(path.join(tempRootDir, 'bambu-print-'));
      const headerFilename = extractContentDispositionFilename(downloadRes.headers?.get?.('content-disposition'));
      const fileName = sanitizePrintFilename(headerFilename, `${reqPayload.source}-${reqPayload.id}`);
      const filePath = path.join(tempDir, fileName);
      await fs.writeFile(filePath, buffer);

      updateJob(job, { stage: 'inspecting' });
      let inspectJson = null;
      try {
        const inspectResult = await runCli(['inspect', '--json', filePath], { timeoutMs: Math.min(timeoutMs, 30000) });
        inspectJson = parseJsonFromOutput(inspectResult.stdout);
      } catch (inspectErr) {
        if (inspectErr.killed || inspectErr.code === 'ETIMEDOUT') {
          throw new Error('Inspecting 3MF timed out');
        }
        const detail = sanitizeOutputSnippet(inspectErr.stderr || inspectErr.stdout || inspectErr.message, 400);
        throw new Error(detail || 'Failed to inspect 3MF file');
      }

      const inspectInfo = extractInspectInfo(inspectJson);
      const plate = reqPayload.plate ?? inspectInfo.plate ?? 1;

      updateJob(job, { stage: 'checking' });
      let statusJson;
      try {
        const statusResult = await runCli(['status', '--serial', serial, '--json'], { timeoutMs });
        statusJson = parseJsonFromOutput(statusResult.stdout);
      } catch (statusErr) {
        if (statusErr.killed || statusErr.code === 'ETIMEDOUT') {
          throw new Error('Checking printer status timed out');
        }
        const detail = sanitizeOutputSnippet(statusErr.stderr || statusErr.stdout || statusErr.message, 400);
        throw new Error(detail || 'Failed to read live printer status');
      }

      const liveState = extractPrinterState(statusJson);
      if (BUSY_STATES.has(liveState)) {
        throw new Error(`Printer is busy (state: ${liveState})`);
      }

      updateJob(job, { stage: 'printing' });
      const args = buildPrintArgs({
        serial,
        filePath,
        plate,
        amsMapping: reqPayload.amsMapping,
        useAms: reqPayload.useAms,
        allowColorMismatch: reqPayload.allowColorMismatch,
        timelapse: reqPayload.timelapse,
      });
      await runCli(args, { timeoutMs: printTimeoutMs });
      updateJob(job, { state: 'succeeded', stage: 'completed', error: null });
    } catch (error) {
      const message = error.killed || error.code === 'ETIMEDOUT'
        ? 'Starting print timed out'
        : sanitizeOutputSnippet(error.stderr || error.stdout || error.message, 400) || 'Failed to start print';
      updateJob(job, { state: 'failed', error: message });
    } finally {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
      inFlight.delete(serial);
      prunePrintJobs();
    }
  };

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
      const formatResponse = (rawPrinters) => {
        const printers = rawPrinters.map((printer) => ({
          serial: printer.serial,
          name: printer.name,
          actions: actionsForSerial(printer.serial),
        }));
        const unionActions = [...new Set([
          ...allowedJobActions,
          ...(printers.some((p) => p.actions.includes('print')) ? ['print'] : []),
        ])];
        return { actions: unionActions, printers };
      };

      if (configuredSerials.length > 0) {
        sendJson(res, 200, formatResponse(configuredSerials));
        return;
      }
      try {
        const result = await runCli(['printers'], { timeoutMs: Math.min(timeoutMs, 15000) });
        const printers = parsePrintersOutput(result.stdout);
        sendJson(res, 200, formatResponse(printers));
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

    const jobMatch = pathname.match(/^\/jobs\/([^/]+)$/);
    if (method === 'GET' && jobMatch) {
      let jobId;
      try {
        jobId = decodeURIComponent(jobMatch[1]);
      } catch {
        sendJson(res, 400, { error: 'Invalid URL encoding' });
        return;
      }
      if (!JOB_ID_PATTERN.test(jobId)) {
        sendJson(res, 400, { error: 'Invalid job id' });
        return;
      }
      prunePrintJobs();
      const job = printJobs.get(jobId);
      if (!job) {
        sendJson(res, 404, { error: 'Print job not found' });
        return;
      }
      sendJson(res, 200, publicJobView(job));
      return;
    }

    const printMatch = pathname.match(/^\/printers\/([^/]+)\/print$/);
    if (method === 'POST' && printMatch) {
      let serial;
      try {
        serial = decodeURIComponent(printMatch[1]);
      } catch {
        sendJson(res, 400, { error: 'Invalid URL encoding' });
        return;
      }
      if (!SERIAL_PATTERN.test(serial)) {
        sendJson(res, 400, { error: 'Invalid printer serial' });
        return;
      }
      if (!printEnabled) {
        sendJson(res, 503, { error: 'Print start is not configured on this sidecar' });
        return;
      }
      if (!printSerialSet.has(serial)) {
        sendJson(res, 403, { error: 'Print start is not enabled for this printer' });
        return;
      }

      let rawBody;
      try {
        rawBody = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
        return;
      }

      let reqPayload;
      try {
        reqPayload = validatePrintRequest(rawBody);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
        return;
      }

      if (inFlight.get(serial)) {
        sendJson(res, 409, { error: 'Another command is already in progress for this printer' });
        return;
      }

      prunePrintJobs();
      const ts = now();
      const iso = new Date(ts).toISOString();
      const job = {
        jobId: crypto.randomUUID(),
        serial,
        source: reqPayload.source,
        id: reqPayload.id,
        state: 'running',
        stage: 'downloading',
        error: null,
        createdAt: iso,
        updatedAt: iso,
        updatedAtMs: ts,
      };
      printJobs.set(job.jobId, job);
      inFlight.set(serial, true);

      runPrintJob(job, serial, reqPayload).catch((error) => {
        console.error('control-sidecar print job unhandled error:', error);
        updateJob(job, { state: 'failed', error: 'internal error' });
        inFlight.delete(serial);
      });

      sendJson(res, 202, {
        ok: true,
        jobId: job.jobId,
        serial,
        state: job.state,
        stage: job.stage,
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
      if (!allowedJobActions.includes(action)) {
        sendJson(res, 400, { error: `Unsupported action: require one of ${allowedJobActions.join(', ')}` });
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
  const printTimeoutMs = Number(process.env.PRINT_COMMAND_TIMEOUT_MS) || DEFAULT_PRINT_TIMEOUT_MS;
  const cliBin = process.env.BAMBU_HEADLESS_BIN || 'python3';
  const rawArgs = (process.env.BAMBU_HEADLESS_ARGS || '/opt/bambu-headless/bambu.py').trim();
  const cliBaseArgs = rawArgs ? rawArgs.split(/\s+/) : [];
  const configuredSerials = parseConfiguredSerials(process.env.PRINTER_SERIALS);
  const printSerials = new Set(parseConfiguredSerials(process.env.PRINT_SERIALS).map((entry) => entry.serial));
  const bambuddyUrl = process.env.BAMBUDDY_URL || null;
  const bambuddyApiKey = process.env.BAMBUDDY_API_KEY || null;

  const runCli = createExecFileRunner({ cliBin, cliBaseArgs, timeoutMs });
  const server = createControlSidecarServer({
    authSecret,
    runCli,
    timeoutMs,
    printTimeoutMs,
    configuredSerials,
    printSerials,
    bambuddyUrl,
    bambuddyApiKey,
  });

  server.listen(port, () => {
    const printStatus = printSerials.size > 0 && bambuddyUrl && bambuddyApiKey
      ? `print enabled for ${[...printSerials].join(', ')}`
      : 'print disabled';
    console.log(`bambu-control-sidecar listening on :${port} (${printStatus})`);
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
  JOB_CONTROL_ACTIONS,
  SUPPORTED_ACTIONS,
  ACTION_TO_CLI,
  createControlSidecarServer,
  parsePrintersOutput,
  parseConfiguredSerials,
  extractPrinterState,
  extractActiveJob,
  validatePrinterState,
  sanitizePrintFilename,
  extractContentDispositionFilename,
  formatTrayToken,
  extractInspectInfo,
  buildPrintArgs,
  validatePrintRequest,
  main,
};
