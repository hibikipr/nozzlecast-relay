# Authentication and Errors

## Authentication schemes

Every route except `GET /healthz` requires authentication using one of two mechanisms implemented in
`src/server.js`. Secret comparisons use fixed-length zero-padded `crypto.timingSafeEqual` so
response timing does not leak token bytes or secret lengths.

### 1. Relay Bearer Auth (`RELAY_AUTH_SECRET`)

Required on all registration, UnifiedPush, alert webhook/feed, and muting routes:

```http
Authorization: Bearer <RELAY_AUTH_SECRET>
```

### 2. Read-Only Image Key Auth (`RELAY_AUTH_SECRET` or `COVER_API_KEY`)

Accepted on `GET /cover/:printerID` and `GET /cover/archive/:archiveId`:

- **Preferred:** `Authorization: Bearer <key>` header
- **Fallback (for microcontrollers, `<img>` tags, or dashboards that cannot set headers):** `?key=<key>` query parameter

> **Security note:** Query parameters can be recorded in reverse-proxy access logs. Prefer the
> `Authorization` header whenever possible, and configure a dedicated `COVER_API_KEY` for
> dashboards or displays that should not possess `RELAY_AUTH_SECRET`.

---

## Standard Error Format

Error responses use JSON:

```json
{
  "error": "human-readable explanation"
}
```

### Common HTTP Status Codes

| Status | Meaning |
|---|---|
| `200 OK` | Request succeeded |
| `202 Accepted` | Webhook payload accepted (`POST /bambuddy/alerts`); downstream pushes dispatch asynchronously |
| `304 Not Modified` | Matching `If-None-Match` ETag on cover routes (empty body) |
| `400 Bad Request` | Missing/malformed JSON body field, invalid `environment`, invalid render query parameter, or non-positive `archiveId` |
| `401 Unauthorized` | Missing or invalid secret (`{ "error": "unauthorized" }`) |
| `404 Not Found` | Unknown printer, missing cover, missing alert photo, or no active broadcast channel |
| `500 Internal Server Error` | Unhandled async route failure (e.g., storage I/O error) |
| `503 Service Unavailable` | Optional service not initialized (e.g., cover service unavailable) |
