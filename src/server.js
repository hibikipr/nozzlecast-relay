const crypto = require('node:crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { normalizedID } = require('./parsing');
const { CoverUnavailableError } = require('./printerCover');
const { renderCover, parseRenderOptions, InvalidRenderOptions } = require('./coverRender');
const { isValidEndpoint } = require('./unifiedPushStore');
const { isValidP256dh, isValidAuthSecret } = require('./webPushCrypto');
const { JOB_CONTROL_ACTIONS, PrinterNotFoundError, ControlBridgeError } = require('./printerControl');

// Constant-time comparison, so response timing can't be used to guess the secret byte by byte.
// timingSafeEqual needs equal-length inputs, so both sides are zero-padded to the longer one and
// the lengths are compared separately. They used to be SHA-256'd to equalize them instead, which
// CodeQL reads as password hashing (js/insufficient-password-hash) though nothing is stored.
function secretsMatch(provided, expected) {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  const length = Math.max(a.length, b.length, 1);
  const paddedA = Buffer.alloc(length);
  const paddedB = Buffer.alloc(length);
  a.copy(paddedA);
  b.copy(paddedB);
  return crypto.timingSafeEqual(paddedA, paddedB) && a.length === b.length;
}

function requireAuth(authSecret) {
  return (req, res, next) => {
    if (!secretsMatch(req.get('authorization') || '', `Bearer ${authSecret}`)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  };
}

// For the read-only image API: any of `secrets`, as a Bearer header or, for a client that can't
// set headers (a microcontroller's simplest HTTP GET, an <img> tag), a `key` query parameter.
function requireAnyKey(secrets) {
  return (req, res, next) => {
    const header = req.get('authorization') || '';
    const provided = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : (typeof req.query.key === 'string' ? req.query.key : '');
    // Every secret is compared, so the timing doesn't say which one (if any) matched.
    const matched = secrets.map((secret) => secretsMatch(provided, secret)).includes(true);
    if (!provided || !matched) return res.status(401).json({ error: 'unauthorized' });
    next();
  };
}

// Express 4 doesn't catch a rejected promise from an async route handler: it escapes as an
// unhandled rejection, and Node exits on those. So a single failed token-file write during a
// registration (disk full, a read-only bind mount) took the whole relay down, and with it the
// poller's in-memory print baselines and wake-retry state. Each async handler goes through this,
// so a failure answers that one request with a 500 and the process keeps running.
function handleAsync(route, handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch((error) => {
      console.error(`${req.method} ${route} failed:`, error);
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    });
  };
}

function createServer({
  tokenStore, deviceTokenStore, activityTokenStore, unifiedPushStore = null, authSecret, coverService = null, archiveCoverService = null, alertForwarder = null, coverApiKey = null, controlService = null,
}) {
  const app = express();
  const unifiedPushRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  const controlRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
  });
  // Bambuddy's webhook carries the alert's photo as base64 in its body, far past express.json()'s
  // 100 KB default; that route parses its own body with a higher limit.
  const alertWebhookPath = '/bambuddy/alerts';
  const parseJson = express.json();
  app.use((req, res, next) => (req.path === alertWebhookPath ? next() : parseJson(req, res, next)));

  // Bambuddy's alerts, from its Webhook notification provider (URL <relay>/bambuddy/alerts, the
  // relay secret as its auth header): pushed to every registered device except the ones that
  // muted it (see alertForwarder.js). Answers at once; the pushes go out after.
  app.post(alertWebhookPath, requireAuth(authSecret), express.json({ limit: '25mb' }), (req, res) => {
    if (!alertForwarder) return res.status(503).json({ error: 'alert forwarding is not set up on this relay' });
    if (typeof req.body?.title !== 'string' || typeof req.body?.message !== 'string') {
      return res.status(400).json({ error: 'invalid body: require title and message (Bambuddy webhook, generic format)' });
    }
    res.status(202).json({ ok: true });
    alertForwarder.receive(req.body).catch((error) => console.error('Forwarding a Bambuddy alert failed:', error));
  });

  // Whether Bambuddy's webhook has reached this relay: NozzleCast stops receiving alerts through
  // ntfy/Firebase once it has, so they don't arrive twice.
  app.get('/alerts/status', requireAuth(authSecret), (req, res) => {
    // pushes: false on a relay without Apple push keys, where the app fetches GET /alerts instead.
    res.status(200).json({ active: Boolean(alertForwarder?.isActive()), pushes: Boolean(alertForwarder?.pushesEnabled()) });
  });

  // Whether the optional printer-control bridge (e.g. Tower running bambu-control-sidecar) is
  // configured and reachable, plus the actions and printers it supports.
  app.get('/control/status', requireAuth(authSecret), handleAsync('/control/status', async (req, res) => {
    if (!controlService) {
      return res.status(200).json({ enabled: false, reachable: false, actions: [], printers: [] });
    }
    res.status(200).json(await controlService.status());
  }));

  // Starts an async print job on the configured control bridge (Tower downloads the 3MF directly
  // from Bambuddy and runs bambu-headless in the background so long uploads never time out).
  app.post('/control/:printerID/print', controlRateLimiter, requireAuth(authSecret), handleAsync('/control/print', async (req, res) => {
    if (!controlService) {
      return res.status(503).json({ error: 'printer control is not set up on this relay' });
    }
    try {
      const result = await controlService.startPrint(req.params.printerID, req.body);
      return res.status(202).json(result);
    } catch (error) {
      if (error instanceof PrinterNotFoundError) {
        return res.status(404).json({ error: error.message });
      }
      if (error instanceof ControlBridgeError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      throw error;
    }
  }));

  // Polls an async print job created by POST /control/:printerID/print.
  app.get('/control/jobs/:jobId', requireAuth(authSecret), handleAsync('/control/jobs', async (req, res) => {
    if (!controlService) {
      return res.status(503).json({ error: 'printer control is not set up on this relay' });
    }
    try {
      const job = await controlService.getPrintJob(req.params.jobId);
      return res.status(200).json(job);
    } catch (error) {
      if (error instanceof ControlBridgeError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      throw error;
    }
  }));

  // Forwards pause, resume, or stop to the configured control bridge so Bambu Cloud / Handy
  // stay active without Developer LAN mode.
  app.post('/control/:printerID/:action', controlRateLimiter, requireAuth(authSecret), handleAsync('/control', async (req, res) => {
    const action = String(req.params.action || '').toLowerCase();
    if (!JOB_CONTROL_ACTIONS.includes(action)) {
      return res.status(400).json({ error: 'unsupported action: require pause, resume, or stop' });
    }
    if (!controlService) {
      return res.status(503).json({ error: 'printer control is not set up on this relay' });
    }
    try {
      const result = await controlService.sendCommand(req.params.printerID, action);
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof PrinterNotFoundError) {
        return res.status(404).json({ error: error.message });
      }
      if (error instanceof ControlBridgeError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      throw error;
    }
  }));

  // The alerts received after `after` (a feed id), minus the ones `device` muted (the key it
  // mutes under in PUT /muted-alerts). Without `after`, no items: only the id to continue from.
  app.get('/alerts', requireAuth(authSecret), (req, res) => {
    if (!alertForwarder) return res.status(503).json({ error: 'alert forwarding is not set up on this relay' });
    let after = null;
    if (req.query.after !== undefined) {
      after = Number(req.query.after);
      if (!Number.isInteger(after) || after < 0) return res.status(400).json({ error: 'after must be a non-negative integer' });
    }
    const device = typeof req.query.device === 'string' && req.query.device ? req.query.device : null;
    res.status(200).json(alertForwarder.feedFor(device, after));
  });

  // A device's muted alerts, replaced whole: { token, alerts: [{ title, body }] }.
  app.put('/muted-alerts', requireAuth(authSecret), handleAsync('/muted-alerts', async (req, res) => {
    if (!alertForwarder) return res.status(503).json({ error: 'alert forwarding is not set up on this relay' });
    const { token, alerts } = req.body || {};
    if (typeof token !== 'string' || !token || !Array.isArray(alerts)) {
      return res.status(400).json({ error: 'invalid body: require token and alerts ([{ title, body }])' });
    }
    await alertForwarder.setMutes(token, alerts);
    res.status(200).json({ ok: true });
  }));

  // A forwarded alert's photo, for the app to attach. Kept with the feed (or a few hours in memory).
  app.get('/alert-photo/:id', requireAuth(authSecret), handleAsync('/alert-photo', async (req, res) => {
    const photo = alertForwarder ? await alertForwarder.photo(req.params.id) : null;
    if (!photo) return res.status(404).json({ error: 'no such photo' });
    res.set('Cache-Control', 'private, max-age=21600').type(photo.contentType).send(photo.data);
  }));

  // An archived print's cover, by Bambuddy archive id, for print history: a square JPEG of the
  // model on its contrast backdrop (see archiveCovers.js). 404 when there is none -- Bambuddy's own
  // thumbnail, where it has one, is the client's to fetch.
  app.get('/cover/archive/:archiveId', requireAnyKey([authSecret, coverApiKey].filter(Boolean)), handleAsync('/cover/archive', async (req, res) => {
    if (!archiveCoverService) return res.status(503).json({ error: 'cover images are not set up on this relay' });
    const archiveId = Number(req.params.archiveId);
    if (!Number.isInteger(archiveId) || archiveId <= 0) return res.status(400).json({ error: 'archiveId must be a positive whole number' });

    const jpeg = await archiveCoverService.cover(archiveId);
    if (!jpeg) return res.status(404).json({ error: 'no cover for this archive' });
    const etag = `"${crypto.createHash('sha256').update(jpeg).digest('hex').slice(0, 32)}"`;
    res.set({ ETag: etag, 'Cache-Control': 'private, max-age=86400' });
    if (req.get('if-none-match') === etag) return res.status(304).end();
    res.type('image/jpeg').send(jpeg);
  }));

  // The cover image (sliced plate render) of a printer's current or last job, for any client --
  // NozzleCast, a dashboard, a microcontroller display. printerID is the printer's name in any
  // normalization ("Vic H2C", "vich2c") or its serial number. See README "Cover image API" for the
  // query options. Answers 304 to a matching If-None-Match, so a client can poll cheaply: the
  // ETag changes only when the job (or the asked-for rendering) does.
  app.get('/cover/:printerID', requireAnyKey([authSecret, coverApiKey].filter(Boolean)), handleAsync('/cover', async (req, res) => {
    if (!coverService) return res.status(503).json({ error: 'cover images are not set up on this relay' });
    let options;
    try {
      options = parseRenderOptions(req.query);
    } catch (error) {
      if (error instanceof InvalidRenderOptions) return res.status(400).json({ error: error.message });
      throw error;
    }

    const printer = await coverService.findPrinter(req.params.printerID);
    if (!printer) return res.status(404).json({ error: 'no such printer' });
    let cover;
    try {
      cover = await coverService.cover(printer, { view: req.query.view === 'top' ? 'top' : null });
    } catch (error) {
      if (error instanceof CoverUnavailableError) return res.status(404).json({ error: error.message });
      throw error;
    }

    const variant = [options.width, options.height, options.format, options.quality, options.background, req.query.view === 'top' ? 'top' : ''].join(',');
    const etag = `${cover.etag.slice(0, -1)}-${crypto.createHash('sha256').update(variant).digest('hex').slice(0, 8)}"`;
    res.set({
      ETag: etag,
      'Cache-Control': 'no-cache',
      'X-Print-Job': encodeURIComponent(cover.jobName),
      'X-Cover-Source': cover.source,
    });
    if (req.get('if-none-match') === etag) return res.status(304).end();

    const rendered = await renderCover(cover.png, options);
    res.set({
      'Content-Type': rendered.contentType,
      'X-Image-Width': String(rendered.width),
      'X-Image-Height': String(rendered.height),
    });
    res.status(200).send(rendered.body);
  }));

  app.get('/healthz', (req, res) => {
    res.status(200).json({ ok: true });
  });

  app.post('/register', requireAuth(authSecret), handleAsync('/register', async (req, res) => {
    const { token, environment } = req.body || {};
    if (!token || !['sandbox', 'production'].includes(environment)) {
      return res.status(400).json({ error: 'invalid body: require token and environment (sandbox|production)' });
    }
    await tokenStore.upsert({ token, environment });
    res.status(200).json({ ok: true });
  }));

  app.delete('/register', requireAuth(authSecret), handleAsync('/register', async (req, res) => {
    const { token } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: 'invalid body: require token' });
    }
    await tokenStore.remove(token);
    res.status(200).json({ ok: true });
  }));

  // NozzleCast's own plain APNs device token (distinct from the Live Activity push-to-start
  // token above) — used to send a background content-available push that wakes the app so it
  // can run `PrintLiveActivityManager.sync`, the only thing that makes a push-to-start-created
  // activity actually visible/updatable anywhere. See NozzleCast's ARCHITECTURE.md.
  app.post('/register-device', requireAuth(authSecret), handleAsync('/register-device', async (req, res) => {
    const { token, environment } = req.body || {};
    if (!token || !['sandbox', 'production'].includes(environment)) {
      return res.status(400).json({ error: 'invalid body: require token and environment (sandbox|production)' });
    }
    await deviceTokenStore.upsert({ token, environment });
    console.log(`Registered device token (${environment}) -- background wake now has somewhere to send`);
    res.status(200).json({ ok: true });
  }));

  app.delete('/register-device', requireAuth(authSecret), handleAsync('/register-device', async (req, res) => {
    const { token } = req.body || {};
    if (!token) {
      return res.status(400).json({ error: 'invalid body: require token' });
    }
    await deviceTokenStore.remove(token);
    res.status(200).json({ ok: true });
  }));

  // The activity's own per-activity push token, observed by the app via
  // Activity<PrintActivityAttributes>.activityUpdates -> activity.pushTokenUpdates once a
  // push-to-start-created activity exists. Registering this is what lets the relay send
  // update/end pushes directly to that activity later, instead of relying on any local device
  // code (NSE included) to find and update it -- see ARCHITECTURE.md's push-to-start-relay
  // design notes for why that path can't be relied on. Keyed by printerID, holding one token
  // per DEVICE showing that print: every device running the app gets its own Live Activity for
  // the same print, with its own independent ActivityKit token, so a second device registering
  // must not evict the first (confirmed live 2026-09-08 -- see activityTokenStore.js). Only a new
  // print, detected by the poller, clears the list.
  app.post('/register-activity', requireAuth(authSecret), handleAsync('/register-activity', async (req, res) => {
    const { token, printerID, environment } = req.body || {};
    if (!token || !printerID || !['sandbox', 'production'].includes(environment)) {
      return res.status(400).json({ error: 'invalid body: require token, printerID, and environment (sandbox|production)' });
    }
    // Defensive: normalize whatever printerID the app sends through the same function the relay
    // uses internally, so a lookup at update/end time is guaranteed to match even if the app
    // ever forwards something other than the exact attributes.printerID it was given at start.
    const normalizedPrinterID = normalizedID(printerID);
    await activityTokenStore.registerToken({ printerID: normalizedPrinterID, token, environment });
    // The device count is the load-bearing part: a second device joining a print used to be
    // invisible here precisely because it silently replaced the first one's token.
    const deviceCount = activityTokenStore.tokensFor(normalizedPrinterID).length;
    console.log(`Registered activity token for printer "${normalizedPrinterID}" (${environment}) -- ${deviceCount} device(s) now watching this print`);
    res.status(200).json({ ok: true });
  }));

  // The broadcast channels carrying this printer's current print, for an activity the app starts
  // itself in the foreground (Activity.request with pushType .channel) rather than via
  // push-to-start. 404 when the print has none -- channels disabled, creation failed, or the print
  // has ended -- and the app then falls back to a per-activity token.
  app.get('/channel/:printerID', requireAuth(authSecret), (req, res) => {
    const channels = activityTokenStore.activeChannelsFor(normalizedID(req.params.printerID));
    if (channels.length === 0) {
      return res.status(404).json({ error: 'no active channel for this printer' });
    }
    res.status(200).json({ channels });
  });

  // Android / UnifiedPush endpoint registration, keyed by deviceKey so Android clients receive
  // real-time alerts and live print progress updates without APNs or Play Services.
  app.post('/unifiedpush/register', unifiedPushRateLimiter, requireAuth(authSecret), handleAsync('/unifiedpush/register', async (req, res) => {
    if (!unifiedPushStore) return res.status(503).json({ error: 'UnifiedPush is not set up on this relay' });
    const { deviceKey, endpoint, p256dh = null, auth = null } = req.body || {};
    if (typeof deviceKey !== 'string' || deviceKey.trim().length === 0 || deviceKey.length > 256) {
      return res.status(400).json({ error: 'invalid body: require non-empty deviceKey (<= 256 chars)' });
    }
    if (!isValidEndpoint(endpoint)) {
      return res.status(400).json({ error: 'invalid body: require valid http(s) endpoint URL' });
    }
    if ((p256dh !== null && typeof p256dh !== 'string') || (auth !== null && typeof auth !== 'string')) {
      return res.status(400).json({ error: 'invalid body: p256dh and auth must be strings when provided' });
    }
    const hasP256dh = p256dh !== null;
    const hasAuth = auth !== null;
    if (hasP256dh !== hasAuth) {
      return res.status(400).json({ error: 'invalid body: p256dh and auth must both be set or both omitted' });
    }
    if (hasP256dh && (!isValidP256dh(p256dh) || !isValidAuthSecret(auth))) {
      return res.status(400).json({ error: 'invalid body: p256dh must be a valid P-256 key and auth must be 16 random bytes (base64url)' });
    }
    await unifiedPushStore.upsert({ deviceKey: deviceKey.trim(), endpoint, p256dh, auth });
    console.log(`Registered UnifiedPush endpoint for device "${deviceKey.trim()}"`);
    res.status(200).json({ ok: true });
  }));

  app.delete('/unifiedpush/register', unifiedPushRateLimiter, requireAuth(authSecret), handleAsync('/unifiedpush/register', async (req, res) => {
    if (!unifiedPushStore) return res.status(503).json({ error: 'UnifiedPush is not set up on this relay' });
    const { deviceKey } = req.body || {};
    if (typeof deviceKey !== 'string' || deviceKey.trim().length === 0) {
      return res.status(400).json({ error: 'invalid body: require deviceKey' });
    }
    await unifiedPushStore.remove(deviceKey.trim());
    res.status(200).json({ ok: true });
  }));

  return app;
}

module.exports = { createServer };
