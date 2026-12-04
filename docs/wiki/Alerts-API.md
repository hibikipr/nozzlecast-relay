# Alerts API

Handles Bambuddy webhook ingestion, alert photo caching, per-device muting, and polling feed
retrieval. All endpoints require `Authorization: Bearer <RELAY_AUTH_SECRET>`.

---

## `POST /bambuddy/alerts`

Receives alerts from Bambuddy's **Webhook** notification provider configured with payload format
**Generic** (default `title` and `message` keys). Body JSON size limit is **`25mb`** to allow
base64-encoded camera snapshots.

### Request Body

```json
{
  "title": "Print Finished",
  "message": "Voron_Mount.3mf finished on Studio H2C.",
  "event": "print_complete",
  "printer": "Studio H2C",
  "image": "<optional base64 JPEG/PNG>"
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `title` | `string` | Yes | Alert headline |
| `message` | `string` | Yes | Alert body text |
| `event` | `string` | No | Bambuddy event slug; time-sensitive events (`print_failed`, `printer_error`, `ai_failure_detection`, `plate_not_empty`, `printer_offline`) trigger Time Sensitive behavior |
| `printer` | `string` | No | Printer display name |
| `image` | `string` | No | Base64 camera snapshot; resized within `1280px` JPEG (`quality: 72`, `mozjpeg`) and saved under `DATA_DIR/alert-photos/` |

### Responses

- `202 Accepted`: `{ "ok": true }` (recording & APNs/UnifiedPush dispatch continue asynchronously)
- `400 Bad Request`: `{ "error": "invalid body: require title and message (Bambuddy webhook, generic format)" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`
- `503 Service Unavailable`: `{ "error": "alert forwarding is not set up on this relay" }`

*(Note: Once `POST /bambuddy/alerts` receives a request, `GET /alerts/status` reports `active: true`
and Bambuddy catch-up polling runs every 5 minutes against Bambuddy's notification logs if
`BAMBUDDY_API_KEY` has `notifications:read`.)*

---

## `GET /alerts/status`

Reports whether Bambuddy webhook delivery has ever reached this relay (`active`) and whether direct
APNs alert pushes are enabled (`pushes`).

### Example

```bash
curl -H "Authorization: Bearer $RELAY_AUTH_SECRET" \
  https://relay.example.com/alerts/status
```

### Response (`200 OK`)

```json
{
  "active": true,
  "pushes": true
}
```

- On an APNs-free relay, `pushes` is `false` (clients fetch alerts via `GET /alerts`).

---

## `GET /alerts`

Returns recent alerts (`alert-feed.json`, up to 200 items or 7 days old) newer than `after`,
excluding any alerts muted by `device`.

### Query Parameters

| Param | Type | Required | Behavior |
|---|---|---|---|
| `after` | non-negative integer | No | If omitted, `items` is `[]` and `latestId` returns the current feed cursor so new devices don't replay old history. |
| `device` | `string` | No | Device token or `deviceKey` matching `PUT /muted-alerts`; muted items for this device are omitted. |

### Example

```bash
curl -H "Authorization: Bearer $RELAY_AUTH_SECRET" \
  "https://relay.example.com/alerts?after=40&device=ef56ab78..."
```

### Responses

- `200 OK`:
  ```json
  {
    "items": [
      {
        "id": 41,
        "receivedAt": "2026-12-04T12:00:00.000Z",
        "title": "Print Failed",
        "body": "Studio H2C stopped on layer 140.",
        "event": "print_failed",
        "printer": "Studio H2C",
        "photoID": "550e8400-e29b-41d4-a716-446655440000",
        "timeSensitive": true
      }
    ],
    "latestId": 41
  }
  ```
- `400 Bad Request`: `{ "error": "after must be a non-negative integer" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

---

## `PUT /muted-alerts`

Replaces a device's mute rules whole in `alerts.json`. Matching is exact against `{ title, body }`
(including the `1500`-char truncated body shown in push notifications). Passing `alerts: []` clears
all mutes for that device.

### Request Body

```json
{
  "token": "ef56ab78...",
  "alerts": [
    { "title": "Chamber Temperature", "body": "Heating complete" }
  ]
}
```

### Responses

- `200 OK`: `{ "ok": true }`
- `400 Bad Request`: `{ "error": "invalid body: require token and alerts ([{ title, body }])" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`

---

## `GET /alert-photo/:id`

Fetches the resized JPEG/PNG snapshot associated with an alert's `photoID`.

### Path Parameter

- `:id`: Lowercase UUID (`^[0-9a-f-]{36}$`).

### Responses

- `200 OK`: Image binary (`image/jpeg` or `image/png`) with header `Cache-Control: private, max-age=21600`.
- `404 Not Found`: `{ "error": "no such photo" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`
