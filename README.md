# nozzlecast-relay

Self-hosted push, alert, and cover-image companion relay for
[NozzleCast](https://github.com/hibikipr/NozzleCast) (iOS and Android). `nozzlecast-relay` polls
your [Bambuddy](https://github.com/karliky/bambuddy) server for printer state transitions and drives:

- **iOS ActivityKit Live Activities** — sends APNs push-to-start, per-activity updates/ends,
  optional iOS 18+ APNs broadcast channels (`LIVE_ACTIVITY_CHANNELS`), and background wake retries so
  Live Activities start, stay current, and end even while your iPhone is locked.
- **Android UnifiedPush** — pushes real-time `alert`, `print_update`, and `print_end` JSON payloads
  to registered UnifiedPush endpoints (`POST /unifiedpush/register`), including when running without
  Apple APNs keys.
- **Bambuddy alert forwarding, feed & muting** — accepts Bambuddy webhook alerts
  (`POST /bambuddy/alerts`), downsizes attached camera photos, filters per-device muted alerts,
  catches up missed webhook deliveries from Bambuddy's log, and serves a polling feed
  (`GET /alerts`) for builds without APNs.
- **Printer & archive cover image APIs** — serves job plate renders (`PNG`, baseline `JPEG`, or
  raw `RGB565` for microcontrollers) via `GET /cover/:printerID` (Bambuddy first, with implicit
  FTPS fallback off the printer for HTTPS-dispatched prints or `/` job names) and persists per-print
  history thumbnails via `GET /cover/archive/:archiveId`.
- **Optional printer control bridge** — forwards `pause`, `resume`, and `stop`
  (`POST /control/:printerID/:action`) to an optional `x86_64` control sidecar
  ([`control-sidecar/`](control-sidecar/)) so printers can stay in Bambu Cloud mode (keeping Bambu
  Handy active without Developer LAN mode).

> **REST API Documentation:** Full endpoint schemas, headers, error codes, and `curl` examples live
> in the **[nozzlecast-relay Wiki](https://github.com/hibikipr/nozzlecast-relay/wiki)** (mirrored
> under [`docs/wiki/`](docs/wiki/)).
>
> **Architecture:** See [`ARCHITECTURE.md`](ARCHITECTURE.md) for current-state internals, token/alert
> stores, APNs payload rules, and audit history under [`docs/superpowers/specs/`](docs/superpowers/specs/).

## Configuration

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `RELAY_AUTH_SECRET` | Yes | — | Bearer secret required on registration, alert, UnifiedPush, and cover endpoints |
| `BAMBUDDY_URL` | Yes | — | Base URL of your Bambuddy instance |
| `BAMBUDDY_API_KEY` | Yes | — | Bambuddy API key (a dedicated read-only key is recommended; add `notifications:read` for missed-alert catch-up) |
| `APNS_KEY_PATH` | Optional* | — | Path to mounted **production** Apple `.p8` auth key |
| `APNS_KEY_ID` | Optional* | — | Production APNs auth key ID |
| `APNS_SANDBOX_KEY_PATH` | Optional* | — | Path to mounted **sandbox/development** Apple `.p8` auth key |
| `APNS_SANDBOX_KEY_ID` | Optional* | — | Sandbox APNs auth key ID |
| `APNS_TEAM_ID` | Optional* | — | Apple Developer Team ID shared by both keys |
| `APNS_BUNDLE_ID` | Optional* | — | Your NozzleCast iOS bundle ID (`.push-type.liveactivity` is appended for Live Activity pushes) |
| `BAMBUDDY_POLL_INTERVAL_MS` | No | `15000` | How often Bambuddy is polled for `gcode_state` transitions (ms) |
| `LIVE_ACTIVITY_CORRECTION_INTERVAL_MS` | No | `600000` | Interval (ms) between periodic correction pushes for active prints with no transition |
| `LIVE_ACTIVITY_CHANNELS` | No | `false` | `true` enables iOS 18+ APNs broadcast channels for Live Activities (requires Broadcast capability on the App ID) |
| `PRINTER_ACCESS_CODES` | No | — | Comma-separated `<serial or name>:<LAN access code>` pairs so the relay can extract plate renders over FTPS (port 990) when Bambuddy has none |
| `COVER_API_KEY` | No | — | Read-only secondary secret accepted by `GET /cover/:printerID` and `GET /cover/archive/:archiveId` (for dashboards/displays) |
| `CONTROL_BRIDGE_URL` | Optional† | — | Base URL of an optional [`control-sidecar/`](control-sidecar/) instance (e.g. `http://bridge-host.local:3004`) |
| `CONTROL_BRIDGE_SECRET` | Optional† | — | Shared bearer secret (`CONTROL_BRIDGE_SECRET`) for the control sidecar |
| `CONTROL_BRIDGE_ACTIONS` | No | none | Comma list of `pause`, `resume`, `stop` that `GET /control/status` advertises. The apps show a control as soon as it is listed, so leave it empty until a real print has proven the bridge. `POST /control/...` works either way, for `curl` testing |
| `CONTROL_BRIDGE_TIMEOUT_MS` | No | `52000` | Per-command timeout (ms) when forwarding to the control sidecar. Keep it above the sidecar's status plus control timeouts (15 s + 35 s) and below the 55 s the apps wait |
| `DATA_DIR` | No | `/data` | Directory holding JSON token/alert stores, alert photos, and cover caches |
| `PORT` | No | `3000` | HTTP listen port |

*\* All six `APNS_*` variables are all-or-none: set every one of them for Apple push support, or
leave all six unset to run APNs-free (startup refuses partial `APNS_*` configuration).*

*† `CONTROL_BRIDGE_URL` and `CONTROL_BRIDGE_SECRET` are all-or-none: set both to enable
`POST /control/:printerID/:action`, or leave both unset.*

Two separate `.p8` keys are supported (production and sandbox) because production-scoped APNs keys
can reject sandbox JWTs with `403 BadEnvironmentKeyInToken`.

### Running without Apple push keys

If you leave every `APNS_*` variable unset:

- **iOS Alerts:** Bambuddy's webhook still posts to `POST /bambuddy/alerts`, mutes still apply, and
  NozzleCast polls `GET /alerts` while open and on iOS background refresh (`GET /alerts/status`
  reports `{ "active": true, "pushes": false }`).
- **Android UnifiedPush:** Registered UnifiedPush endpoints still receive immediate `alert`,
  `print_update`, and `print_end` pushes without APNs keys.
- **iOS Live Activities:** Disabled on the relay (they can only be started and updated remotely via
  APNs pushes).
- **Covers & archive covers:** Work identically (`GET /cover/:printerID` and
  `GET /cover/archive/:archiveId`).

## Deploying

1. Copy `.env.example` to `.env` and `docker-compose.example.yml` to `docker-compose.yml`.
2. Fill in `RELAY_AUTH_SECRET`, `BAMBUDDY_URL`, and `BAMBUDDY_API_KEY` (plus `PRINTER_ACCESS_CODES` /
   `COVER_API_KEY` if using printer FTPS fallback or external dashboards).
   - **With Apple APNs:** Place your `.p8` keys at `./secrets/AuthKey.p8` and
     `./secrets/AuthKey-Sandbox.p8` and fill in the `APNS_*` variables.
   - **Without Apple APNs:** Omit all `APNS_*` variables and remove the `./secrets` volume mounts
     from `docker-compose.yml`.
3. Note that Docker Compose only passes environment variables explicitly listed under `environment:` in
   `docker-compose.yml`.
4. Start the service:

```bash
docker compose up -d --build
```

### Prebuilt container images

Each GitHub release publishes multi-arch (`linux/amd64`, `linux/arm64`) images to
`ghcr.io/hibikipr/nozzlecast-relay`:

| Tag | Tracks |
|---|---|
| `latest` | Newest **stable** release |
| `beta` | Newest prerelease |
| `<version>` (e.g. `1.9.0`) | Pinned release version |
| `sha-<short>` | Exact build commit |

### Connecting Bambuddy & NozzleCast

- **NozzleCast iOS / Android:** Open **Settings → Push Notifications → Push-to-Start Relay** (or
  Relay settings on Android) and enter your relay's base URL and `RELAY_AUTH_SECRET`.
- **Bambuddy Webhook Alerts:** In Bambuddy **Settings → Notifications**, add a **Webhook** provider
  pointing to `https://<your-relay>/bambuddy/alerts` with payload format **Generic** (default
  `title` / `message` keys) and `Authorization: Bearer <RELAY_AUTH_SECRET>`. Send a test alert; once
  the relay receives it, NozzleCast automatically switches off ntfy/Firebase alerts so nothing arrives
  twice.

## REST API overview

Full request/response schemas, query parameters, response headers, and webhook payloads are documented
in the **[REST API Wiki](https://github.com/hibikipr/nozzlecast-relay/wiki)** (and in [`docs/wiki/`](docs/wiki/)).

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | None | Liveness probe (`{ "ok": true }`) |
| `POST /register`, `DELETE /register` | `RELAY_AUTH_SECRET` | Register/remove ActivityKit push-to-start token |
| `POST /register-device`, `DELETE /register-device` | `RELAY_AUTH_SECRET` | Register/remove plain APNs device wake token |
| `POST /register-activity` | `RELAY_AUTH_SECRET` | Register per-activity Live Activity push token for a printer |
| `GET /channel/:printerID` | `RELAY_AUTH_SECRET` | Fetch active iOS 18+ APNs broadcast channel IDs for a printer |
| `POST /unifiedpush/register`, `DELETE /unifiedpush/register` | `RELAY_AUTH_SECRET` | Register/remove Android UnifiedPush endpoint |
| `POST /bambuddy/alerts` | `RELAY_AUTH_SECRET` | Ingest Bambuddy generic webhook alerts (max 25 MB JSON body) |
| `GET /alerts/status` | `RELAY_AUTH_SECRET` | Check whether relay alerts are active and whether APNs push is enabled |
| `GET /alerts` | `RELAY_AUTH_SECRET` | Poll unread alerts (`?after=&device=`) filtered by per-device mutes |
| `PUT /muted-alerts` | `RELAY_AUTH_SECRET` | Replace a device's muted `{ title, body }` alert rules |
| `GET /alert-photo/:id` | `RELAY_AUTH_SECRET` | Fetch shrunk camera JPEG/PNG snapshot attached to a forwarded alert |
| `GET /cover/:printerID` | `RELAY_AUTH_SECRET` or `COVER_API_KEY` | Render printer's current/last job cover (`png`, `jpeg`, `rgb565`, `bg=auto`, `view=top`) |
| `GET /cover/archive/:archiveId` | `RELAY_AUTH_SECRET` or `COVER_API_KEY` | Fetch 256×256 JPEG cover for an archived Bambuddy print |
| `GET /control/status` | `RELAY_AUTH_SECRET` | Check whether the optional control bridge is enabled, reachable, and which printers/actions it supports |
| `POST /control/:printerID/:action` | `RELAY_AUTH_SECRET` | Forward `pause`, `resume`, or `stop` to the optional control bridge |

## Running locally & testing

```bash
npm install
npm test
```

### Replaying a print lifecycle (`scripts/replay-run.js`)

Replays recorded print transitions as live APNs traffic to all registered devices using a synthetic
`test-replay-<run>` printer ID:

```bash
docker compose exec nozzlecast-relay node scripts/replay-run.js --list
docker compose exec nozzlecast-relay node scripts/replay-run.js --run sam-p1s-finish
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
