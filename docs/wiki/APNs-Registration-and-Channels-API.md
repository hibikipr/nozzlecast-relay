# APNs Registration and Broadcast Channels API

All endpoints in this group require `Authorization: Bearer <RELAY_AUTH_SECRET>`.

---

## `POST /register`

Registers (or refreshes) a device's **ActivityKit push-to-start token** in `tokens.json`. Used by
NozzleCast iOS so the relay can start Live Activities while the device is locked.

### Request Body

```json
{
  "token": "ab12cd34...",
  "environment": "production"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `token` | `string` | Yes | Non-empty hex APNs push-to-start token |
| `environment` | `string` | Yes | `"sandbox"` or `"production"` |

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: `{ "error": "invalid body: require token and environment (sandbox|production)" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

---

## `DELETE /register`

Removes an ActivityKit push-to-start token from `tokens.json`.

### Request Body

```json
{
  "token": "ab12cd34..."
}
```

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: `{ "error": "invalid body: require token" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

---

## `POST /register-device`

Registers a plain APNs device token in `device-tokens.json`. Used for:
1. Background `content-available: 1` wake pushes alongside push-to-start (with exponential backoff
   if an activity token is delayed).
2. Direct APNs alert notifications pushed from `POST /bambuddy/alerts`.

### Request Body

```json
{
  "token": "ef56ab78...",
  "environment": "production"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `token` | `string` | Yes | Non-empty APNs device token |
| `environment` | `string` | Yes | `"sandbox"` or `"production"` |

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: `{ "error": "invalid body: require token and environment (sandbox|production)" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

---

## `DELETE /register-device`

Removes a plain APNs device token from `device-tokens.json`.

### Request Body

```json
{
  "token": "ef56ab78..."
}
```

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: `{ "error": "invalid body: require token" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

---

## `POST /register-activity`

Registers the **per-activity APNs push token** observed by NozzleCast via
`Activity<PrintActivityAttributes>.activityUpdates` → `pushTokenUpdates` for an active print on a
specific printer (`activity-tokens.json`). Multiple devices watching the same print each register
additively without evicting other devices.

### Request Body

```json
{
  "token": "90ab12cd...",
  "printerID": "Studio H2C",
  "environment": "production"
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `token` | `string` | Yes | Per-activity ActivityKit push token |
| `printerID` | `string` | Yes | Printer identifier; normalized server-side (`lowercase`, alphanumeric only, e.g. `studioh2c`) |
| `environment` | `string` | Yes | `"sandbox"` or `"production"` |

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: `{ "error": "invalid body: require token, printerID, and environment (sandbox|production)" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

*(There is no `DELETE /register-activity`; stale per-activity tokens are cleared when a new print
starts or when APNs rejects a token with `410`/`BadDeviceToken`/`DeviceTokenNotForTopic`.)*

---

## `GET /channel/:printerID`

Returns active iOS 18+ APNs **Broadcast Channel** descriptors for a printer's current print (used
when `LIVE_ACTIVITY_CHANNELS=true` so foreground-started Live Activities can subscribe with
`pushType: .channel(id)`).

### Path Parameter

- `printerID`: Printer name in any spelling (normalized server-side).

### Example

```bash
curl -H "Authorization: Bearer $RELAY_AUTH_SECRET" \
  https://relay.example.com/channel/studio-h2c
```

### Responses

- `200 OK`:
  ```json
  {
    "channels": [
      {
        "environment": "production",
        "channelId": "..."
      }
    ]
  }
  ```
- `404 Not Found`: `{ "error": "no active channel for this printer" }` (channels disabled, channel
  creation failed, no active print, or print already ended)
- `401 Unauthorized`: `{ "error": "unauthorized" }`
