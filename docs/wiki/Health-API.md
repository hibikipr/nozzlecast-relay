# Health API

## `GET /healthz`

Unauthenticated liveness check (used as the Docker container healthcheck).

### Request

```bash
curl -i http://localhost:3000/healthz
```

### Response (`200 OK`)

```json
{
  "ok": true
}
```
