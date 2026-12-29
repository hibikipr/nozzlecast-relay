const { normalizedID } = require('./parsing');

const SUPPORTED_CONTROL_ACTIONS = ['pause', 'resume', 'stop'];
const PRESERVED_BRIDGE_STATUSES = new Set([400, 404, 409, 502, 504]);
const DEFAULT_CONTROL_TIMEOUT_MS = 52000;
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
    advertisedActions = SUPPORTED_CONTROL_ACTIONS,
  }) {
    this.bambuddyClient = bambuddyClient;
    this.bridgeUrl = bridgeUrl.replace(/\/$/, '');
    this.bridgeSecret = bridgeSecret;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.statusCacheTtlMs = statusCacheTtlMs;
    this.now = now;
    this.advertisedActions = new Set(advertisedActions);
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
    for (const entry of bridge.printers) {
      const rawSerial = typeof entry?.serial === 'string' ? entry.serial.trim() : '';
      const serialKey = normalizedID(rawSerial);
      if (!serialKey || seen.has(serialKey)) continue;
      seen.add(serialKey);
      const matched = bambuddyBySerial.get(serialKey);
      if (matched) {
        printers.push({
          id: normalizedID(matched.name),
          name: matched.name,
          serial: matched.serial_number || rawSerial,
        });
      } else {
        printers.push({
          id: serialKey,
          name: (typeof entry?.name === 'string' && entry.name.trim()) ? entry.name.trim() : rawSerial,
          serial: rawSerial,
        });
      }
    }

    return {
      enabled: true,
      reachable: true,
      // Only what the operator has enabled: the apps show a control as soon as it is listed.
      actions: bridge.actions.filter((action) => this.advertisedActions.has(action)),
      printers,
    };
  }

  async sendCommand(printerID, action) {
    if (!SUPPORTED_CONTROL_ACTIONS.includes(action)) {
      throw new ControlBridgeError(400, `unsupported action: require one of ${SUPPORTED_CONTROL_ACTIONS.join(', ')}`);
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
  SUPPORTED_CONTROL_ACTIONS,
  PrinterNotFoundError,
  ControlBridgeError,
  PrinterControlService,
};
