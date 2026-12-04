# UnifiedPush API (Android)

Supports real-time print updates and Bambuddy alert forwarding to Android UnifiedPush distributors
(for example `ntfy` on Android) via HTTP POST, both with and without Apple APNs keys configured.

All registration routes require `Authorization: Bearer <RELAY_AUTH_SECRET>`.

---

## `POST /unifiedpush/register`

Registers or updates a UnifiedPush endpoint keyed by `deviceKey` in `unifiedpush-devices.json`.

### Request Body

```json
{
  "deviceKey": "android-pixel-9-abcd",
  "endpoint": "https://ntfy.example.com/up123456",
  "p256dh": null,
  "auth": null
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `deviceKey` | `string` | Yes | Non-empty after trim, max `256` chars |
| `endpoint` | `string` | Yes | Valid `http:` or `https:` URL, max `2048` chars |
| `p256dh` | `string \| null` | No | Optional base64url uncompressed P-256 public key (65 bytes, `0x04\|\|X\|\|Y`). Must be paired with `auth`. |
| `auth` | `string \| null` | No | Optional base64url 16-byte WebPush authentication secret. Must be paired with `p256dh`. |

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: Validation error JSON (`{ "error": "..." }`)
- `401 Unauthorized`: `{ "error": "unauthorized" }`
- `503 Service Unavailable`: `{ "error": "UnifiedPush is not set up on this relay" }`

---

## `DELETE /unifiedpush/register`

Unregisters a UnifiedPush device by `deviceKey`.

### Request Body

```json
{
  "deviceKey": "android-pixel-9-abcd"
}
```

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: `{ "error": "invalid body: require deviceKey" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

---

## Outbound Payloads Pushed to UnifiedPush Endpoints

The relay sends `POST <endpoint>` with:

- When `p256dh` and `auth` are registered: `Content-Type: application/octet-stream`,
  `Content-Encoding: aes128gcm`, and an RFC 8291 / RFC 8188 end-to-end encrypted binary payload.
- Without `p256dh` / `auth`: `Content-Type: application/json` plaintext UTF-8 JSON (backward
  compatibility).
- `TTL: 300` (default)
- `Urgency: normal` (`high` on print start / alert; `low` on periodic corrections)

A `404` or `410` response from the UnifiedPush distributor automatically deletes that `deviceKey`.

### 1. Alert (`type: "alert"`)

Skipped if `(title, body)` matches the device's mute rules in `PUT /muted-alerts`.

```json
{
  "type": "alert",
  "id": 42,
  "title": "Print Failed",
  "body": "Studio H2C stopped on layer 140.",
  "event": "print_failed",
  "printer": "Studio H2C",
  "photoID": "550e8400-e29b-41d4-a716-446655440000",
  "timeSensitive": true,
  "receivedAt": "2026-12-04T12:00:00.000Z"
}
```

### 2. Live Print Update (`type: "print_update"`)

```json
{
  "type": "print_update",
  "printerId": "studioh2c",
  "printerName": "Studio H2C",
  "state": "PRINTING",
  "jobName": "Voron_Mount.3mf",
  "progress": 64,
  "currentLayer": 140,
  "totalLayers": 220,
  "remainingMinutes": 35,
  "hmsCount": 0,
  "hmsSeverity": null,
  "coverAvailable": true
}
```

(`state` values during updates: `PRINTING`, `PAUSED`.)

### 3. Print End (`type: "print_end"`)

```json
{
  "type": "print_end",
  "printerId": "studioh2c",
  "printerName": "Studio H2C",
  "state": "FINISHED",
  "jobName": "Voron_Mount.3mf"
}
```

(`state` values at end: `FINISHED`, `FAILED`, `STOPPED`, `DISCONNECTED`.)
