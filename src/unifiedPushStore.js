const { AtomicJsonFile } = require('./atomicJsonFile');

function isValidEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) {
    return false;
  }
  try {
    const parsed = new URL(endpoint);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

class UnifiedPushStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.devices = new Map();
    this._file = new AtomicJsonFile(filePath);
  }

  async load() {
    try {
      const entries = (await this._file.read()) ?? [];
      this.devices = new Map(entries.map((entry) => [entry.deviceKey, entry]));
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.devices = new Map();
        return;
      }
      if (error instanceof SyntaxError || error instanceof TypeError) {
        console.error(`unifiedpush-devices.json is corrupt (${error.message}); starting with an empty list`);
        this.devices = new Map();
        return;
      }
      throw error;
    }
  }

  async upsert({ deviceKey, endpoint, p256dh = null, auth = null }) {
    const existing = this.devices.get(deviceKey);
    const now = new Date().toISOString();
    this.devices.set(deviceKey, {
      deviceKey,
      endpoint,
      p256dh: p256dh ?? null,
      auth: auth ?? null,
      registeredAt: existing ? existing.registeredAt : now,
      updatedAt: now,
    });
    await this.save();
  }

  async remove(deviceKey) {
    const existed = this.devices.delete(deviceKey);
    if (existed) await this.save();
    return existed;
  }

  get(deviceKey) {
    return this.devices.get(deviceKey);
  }

  list() {
    return Array.from(this.devices.values());
  }

  save() {
    return this._file.write(() => this.list());
  }
}

module.exports = { UnifiedPushStore, isValidEndpoint };
