const { normalizedID } = require('./parsing');

const JOB_CONTROL_ACTIONS = ['pause', 'resume', 'stop'];
const SUPPORTED_CONTROL_ACTIONS = [...JOB_CONTROL_ACTIONS, 'print'];
const PRESERVED_BRIDGE_STATUSES = new Set([400, 403, 404, 409, 502, 503, 504]);
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_CONTROL_TIMEOUT_MS = 45000;
const DEFAULT_STATUS_CACHE_TTL_MS = 30000;

class PrinterNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PrinterNotFoundError';
  }
}

class ControlBridgeError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'ControlBridgeError';
    this.statusCode = statusCode;
  }
}

class PrinterControlService {
  constructor({
    bambuddyClient,
    bridgeUrl,
    bridgeSecret,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
    statusCacheTtlMs = DEFAULT_STATUS_CACHE_TTL_MS,
    now = Date.now,
  }) {
    this.bambuddyClient = bambuddyClient;
    this.bridgeUrl = bridgeUrl.replace(/\/$/, '');
    this.bridgeSecret = bridgeSecret;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.statusCacheTtlMs = statusCacheTtlMs;
    this.now = now;
    this.cachedBridge = null; // { expiresAt, actions, printers }
    this.loggedUnreachable = false;
  }

  async findPrinter(printerID) {
    const key = normalizedID(printerID);
    if (!key) return null;
    const printers = await this.bambuddyClient.printers();
    return printers.find(
      (printer) => normalizedID(printer.name) === key || normalizedID(printer.serial_number) === key,
    ) ?? null;
  }

  async _fetchBridgePrinters() {
    const response = await this.fetchImpl(`${this.bridgeUrl}/printers`, {
      headers: { Authorization: `Bearer ${this.bridgeSecret}` },
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10000)),
    });
    if (!response.ok) {
      throw new Error(`Control bridge /printers failed with status ${response.status}`);
    }
    const body = await response.json();
    const rawActions = Array.isArray(body?.actions) ? body.actions : [];
    const actions = [...new Set(rawActions.filter((action) => SUPPORTED_CONTROL_ACTIONS.includes(action)))];
    const printers = Array.isArray(body?.printers) ? body.printers : [];
    return { actions, printers };
  }

  async status({ forceRefresh = false } = {}) {
    let bridge;
    const now = this.now();
    if (!forceRefresh && this.cachedBridge && now < this.cachedBridge.expiresAt) {
      bridge = this.cachedBridge;
    } else {
      try {
        const fetched = await this._fetchBridgePrinters();
        this.cachedBridge = {
          expiresAt: now + this.statusCacheTtlMs,
          actions: fetched.actions,
          printers: fetched.printers,
        };
        this.loggedUnreachable = false;
        bridge = this.cachedBridge;
      } catch (error) {
        if (!this.loggedUnreachable) {
          console.error(`Control bridge unreachable at ${this.bridgeUrl}:`, error.message);
          this.loggedUnreachable = true;
        }
        return { enabled: true, reachable: false, actions: [], printers: [] };
      }
    }

    let bambuddyPrinters = [];
    try {
      bambuddyPrinters = await this.bambuddyClient.printers();
    } catch (error) {
      console.error('Control status failed to read Bambuddy printer list:', error.message);
    }

    const bambuddyBySerial = new Map();
    for (const printer of bambuddyPrinters) {
      const serialKey = normalizedID(printer.serial_number);
      if (serialKey) bambuddyBySerial.set(serialKey, printer);
    }

    const seen = new Set();
    const printers = [];
    const unionActions = new Set();
    for (const entry of bridge.printers) {
      const rawSerial = typeof entry?.serial === 'string' ? entry.serial.trim() : '';
      const serialKey = normalizedID(rawSerial);
      if (!serialKey || seen.has(serialKey)) continue;
      seen.add(serialKey);
      const entryActions = Array.isArray(entry?.actions)
        ? [...new Set(entry.actions.filter((action) => SUPPORTED_CONTROL_ACTIONS.includes(action)))]
        : [...bridge.actions];
      for (const action of entryActions) unionActions.add(action);
      const matched = bambuddyBySerial.get(serialKey);
      if (matched) {
        printers.push({
          id: normalizedID(matched.name),
          name: matched.name,
          serial: matched.serial_number || rawSerial,
          actions: entryActions,
        });
      } else {
        printers.push({
          id: serialKey,
          name: (typeof entry?.name === 'string' && entry.name.trim()) ? entry.name.trim() : rawSerial,
          serial: rawSerial,
          actions: entryActions,
        });
      }
    }

    return {
      enabled: true,
      reachable: true,
      actions: printers.length > 0 ? [...unionActions] : bridge.actions,
      printers,
    };
  }

  async sendCommand(printerID, action) {
    if (!JOB_CONTROL_ACTIONS.includes(action)) {
      throw new ControlBridgeError(400, `unsupported action: require one of ${JOB_CONTROL_ACTIONS.join(', ')}`);
    }

    const printer = await this.findPrinter(printerID);
    if (!printer || !printer.serial_number) {
      throw new PrinterNotFoundError('no such printer');
    }

    let response;
    try {
      response = await this.fetchImpl(
        `${this.bridgeUrl}/printers/${encodeURIComponent(printer.serial_number)}/${action}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.bridgeSecret}` },
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new ControlBridgeError(504, 'Control bridge timed out');
      }
      throw new ControlBridgeError(502, 'Control bridge unreachable');
    }

    if (response.ok) {
      return { ok: true, action, printer: printer.name };
    }

    await this._throwBridgeError(response);
  }

  async startPrint(printerID, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ControlBridgeError(400, 'invalid print body');
    }
    const source = String(payload.source || '').toLowerCase();
    if (source !== 'archive' && source !== 'library') {
      throw new ControlBridgeError(400, 'source must be archive or library');
    }
    const id = Number(payload.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new ControlBridgeError(400, 'id must be a positive integer');
    }
    let plate = null;
    if (payload.plate !== undefined && payload.plate !== null) {
      const parsedPlate = Number(payload.plate);
      if (!Number.isInteger(parsedPlate) || parsedPlate <= 0) {
        throw new ControlBridgeError(400, 'plate must be a positive integer');
      }
      plate = parsedPlate;
    }
    if (!Array.isArray(payload.amsMapping) || payload.amsMapping.length === 0 || payload.amsMapping.some((v) => !Number.isInteger(v))) {
      throw new ControlBridgeError(400, 'amsMapping must be a non-empty array of integers');
    }

    const printer = await this.findPrinter(printerID);
    if (!printer || !printer.serial_number) {
      throw new PrinterNotFoundError('no such printer');
    }

    const body = {
      source,
      id,
      amsMapping: payload.amsMapping,
      useAms: payload.useAms !== false,
      allowColorMismatch: payload.allowColorMismatch !== false,
      timelapse: payload.timelapse !== false,
    };
    if (plate !== null) body.plate = plate;

    let response;
    try {
      response = await this.fetchImpl(
        `${this.bridgeUrl}/printers/${encodeURIComponent(printer.serial_number)}/print`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.bridgeSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.min(this.timeoutMs, 15000)),
        },
      );
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new ControlBridgeError(504, 'Control bridge timed out');
      }
      throw new ControlBridgeError(502, 'Control bridge unreachable');
    }

    if (!response.ok) {
      await this._throwBridgeError(response);
    }
    const result = await response.json();
    return {
      ok: true,
      jobId: result.jobId,
      printer: printer.name,
      state: result.state,
      stage: result.stage,
    };
  }

  async getPrintJob(jobId) {
    if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
      throw new ControlBridgeError(400, 'invalid job id');
    }
    let response;
    try {
      response = await this.fetchImpl(
        `${this.bridgeUrl}/jobs/${encodeURIComponent(jobId)}`,
        {
          headers: { Authorization: `Bearer ${this.bridgeSecret}` },
          signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10000)),
        },
      );
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new ControlBridgeError(504, 'Control bridge timed out');
      }
      throw new ControlBridgeError(502, 'Control bridge unreachable');
    }
    if (!response.ok) {
      await this._throwBridgeError(response);
    }
    return response.json();
  }

  async _throwBridgeError(response) {
    let errorMessage = `Control bridge answered HTTP ${response.status}`;
    try {
      const payload = await response.json();
      if (typeof payload?.error === 'string' && payload.error.trim()) {
        errorMessage = payload.error.trim();
      }
    } catch {
      // Keep the default HTTP status message.
    }
    const statusCode = PRESERVED_BRIDGE_STATUSES.has(response.status) ? response.status : 502;
    throw new ControlBridgeError(statusCode, errorMessage);
  }
}

module.exports = {
  JOB_CONTROL_ACTIONS,
  SUPPORTED_CONTROL_ACTIONS,
  PrinterNotFoundError,
  ControlBridgeError,
  PrinterControlService,
};
