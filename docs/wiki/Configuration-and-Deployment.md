# Configuration and Deployment

## Environment Variables (`src/config.js`)

| Variable | Required | Default | Notes |
|---|---|---|---|
| `RELAY_AUTH_SECRET` | Yes | — | Secret expected in `Authorization: Bearer <secret>` |
| `BAMBUDDY_URL` | Yes | — | Base URL of your Bambuddy instance (trailing slash stripped) |
| `BAMBUDDY_API_KEY` | Yes | — | Recommend a dedicated read-only key (`notifications:read` needed for missed-alert catch-up) |
| `APNS_KEY_PATH` | All-or-none | — | Path to production `.p8` key inside container (e.g. `/secrets/AuthKey.p8`) |
| `APNS_KEY_ID` | All-or-none | — | 10-character Apple Key ID for production key |
| `APNS_SANDBOX_KEY_PATH` | All-or-none | — | Path to sandbox/development `.p8` key inside container |
| `APNS_SANDBOX_KEY_ID` | All-or-none | — | 10-character Apple Key ID for sandbox key |
| `APNS_TEAM_ID` | All-or-none | — | 10-character Apple Developer Team ID |
| `APNS_BUNDLE_ID` | All-or-none | — | Main NozzleCast app bundle ID |
| `BAMBUDDY_POLL_INTERVAL_MS` | No | `15000` | Poller cadence in milliseconds |
| `LIVE_ACTIVITY_CORRECTION_INTERVAL_MS` | No | `600000` | Periodic Live Activity / UnifiedPush correction cadence in ms |
| `LIVE_ACTIVITY_CHANNELS` | No | `false` | Set `"true"` to enable iOS 18+ APNs Broadcast Channels |
| `PRINTER_ACCESS_CODES` | No | — | Comma-separated `<serial or printer name>:<LAN access code>` pairs for FTPS 3MF fallback |
| `COVER_API_KEY` | No | — | Secondary read-only key for `GET /cover/:printerID` and `GET /cover/archive/:archiveId` |
| `DATA_DIR` | No | `/data` | Persistent storage directory |
| `PORT` | No | `3000` | HTTP server port |

### Running Without APNs Keys

Leave **all six** `APNS_*` variables unset to run without Apple Push Notification keys:
- Startup succeeds cleanly with `apnsEnabled = false`.
- UnifiedPush real-time alerts and print updates (`POST /unifiedpush/register`) continue working.
- Bambuddy webhook ingestion, muting, and polling feed (`POST /bambuddy/alerts`, `GET /alerts`, `GET /alert-photo/:id`) continue working (`GET /alerts/status` returns `{ "active": true, "pushes": false }`).
- Printer and archive cover endpoints (`GET /cover/:printerID`, `GET /cover/archive/:archiveId`) continue working.

Setting only a subset of `APNS_*` throws a startup error listing the missing variables.

---

## Persistent Data Directory (`DATA_DIR`)

| File / Directory | Contents |
|---|---|
| `tokens.json` (+ `.bak`) | ActivityKit push-to-start tokens |
| `device-tokens.json` (+ `.bak`) | Plain APNs device wake & alert tokens |
| `activity-tokens.json` (+ `.bak`) | Active print tracking (`startedAt`, per-activity tokens, cached `coverImage`, broadcast channels) |
| `unifiedpush-devices.json` (+ `.bak`) | Android UnifiedPush endpoints keyed by `deviceKey` |
| `alerts.json` (+ `.bak`) | Webhook activation time, learned Bambuddy provider ID, catch-up cursor, and per-device mutes |
| `alert-feed.json` (+ `.bak`) | Last 200 alerts (7-day retention) |
| `alert-photos/` | Resized JPEG/PNG snapshots referenced by `photoID` |
| `printer-covers/` | Latest cover per printer across restarts |
| `archive-covers/` | 256×256 archived print JPEGs (pruned past 3000 files) |

---

## Testing Live Activities (`scripts/replay-run.js`)

Replays recorded print runs against currently registered devices using synthetic `test-replay-<run>` IDs:

```bash
docker compose exec nozzlecast-relay node scripts/replay-run.js --list
docker compose exec nozzlecast-relay node scripts/replay-run.js --run sam-p1s-finish
```
