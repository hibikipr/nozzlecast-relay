const { encryptAes128Gcm } = require('./webPushCrypto');

function mapPrintState(stateLabel) {
  switch (stateLabel) {
    case 'Printing':
      return 'PRINTING';
    case 'Paused':
      return 'PAUSED';
    case 'Complete':
      return 'FINISHED';
    case 'Failed':
      return 'FAILED';
    case 'Stopped':
      return 'STOPPED';
    case 'Disconnected':
      return 'DISCONNECTED';
    default:
      return String(stateLabel || 'PRINTING').toUpperCase();
  }
}

function buildUnifiedPushAlertPayload({
  id,
  title,
  body,
  event = null,
  printer = null,
  photoID = null,
  timeSensitive = false,
  receivedAt,
}) {
  return {
    type: 'alert',
    id,
    title,
    body,
    event: event ?? null,
    printer: printer ?? null,
    photoID: photoID ?? null,
    timeSensitive: Boolean(timeSensitive),
    receivedAt,
  };
}

function buildUnifiedPushPrintUpdatePayload({
  printerId,
  printerName,
  stateLabel,
  jobName = null,
  progressFraction = null,
  currentLayer = null,
  totalLayers = null,
  remainingMinutes = null,
  hmsCount = 0,
  hmsSeverity = null,
  coverAvailable = false,
}) {
  const progress = typeof progressFraction === 'number'
    ? Math.max(0, Math.min(100, Math.round(progressFraction * 100)))
    : 0;
  return {
    type: 'print_update',
    printerId,
    printerName,
    state: mapPrintState(stateLabel),
    jobName: jobName ?? null,
    progress,
    currentLayer: typeof currentLayer === 'number' ? currentLayer : null,
    totalLayers: typeof totalLayers === 'number' ? totalLayers : null,
    remainingMinutes: typeof remainingMinutes === 'number' ? Math.max(0, Math.round(remainingMinutes)) : null,
    hmsCount: hmsCount || 0,
    hmsSeverity: hmsSeverity ?? null,
    coverAvailable: Boolean(coverAvailable),
  };
}

function buildUnifiedPushPrintEndPayload({
  printerId,
  printerName,
  stateLabel,
  jobName = null,
}) {
  return {
    type: 'print_end',
    printerId,
    printerName,
    state: mapPrintState(stateLabel),
    jobName: jobName ?? null,
  };
}

class UnifiedPushClient {
  constructor({ fetchImpl = fetch, timeoutMs = 10000 } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async send({ endpoint, payload, p256dh = null, auth = null, ttlSeconds = 300, urgency = 'normal' }) {
    const jsonBytes = Buffer.from(JSON.stringify(payload), 'utf8');
    const useEncryption = typeof p256dh === 'string' && p256dh.length > 0 && typeof auth === 'string' && auth.length > 0;
    const headers = {
      TTL: String(ttlSeconds),
      Urgency: urgency,
    };
    let requestBody;
    if (useEncryption) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-Encoding'] = 'aes128gcm';
      requestBody = encryptAes128Gcm({ plaintext: jsonBytes, p256dh, auth });
    } else {
      headers['Content-Type'] = 'application/json';
      requestBody = jsonBytes.toString('utf8');
    }

    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: requestBody,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    let body = '';
    try {
      body = await response.text();
    } catch {
      body = '';
    }

    return {
      ok: response.ok,
      status: response.status,
      shouldRemoveEndpoint: response.status === 404 || response.status === 410,
      body,
    };
  }
}

module.exports = {
  UnifiedPushClient,
  mapPrintState,
  buildUnifiedPushAlertPayload,
  buildUnifiedPushPrintUpdatePayload,
  buildUnifiedPushPrintEndPayload,
};
