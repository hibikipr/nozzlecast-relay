# Covers API

Both cover endpoints accept **either `RELAY_AUTH_SECRET` or `COVER_API_KEY`**, sent via:
- `Authorization: Bearer <key>` header (preferred)
- `?key=<key>` query parameter (for displays/microcontrollers that cannot set headers)

---

## `GET /cover/:printerID`

Returns the sliced plate render for a printer's current or last job. Sources Bambuddy `/cover` first;
if unavailable and the printer has a `PRINTER_ACCESS_CODES` entry, reads the `.3mf` off the printer
over implicit FTPS (port 990), including HTTPS-dispatched prints and job names containing `/`. Each
printer's latest cover is also persisted in `DATA_DIR/printer-covers/` across relay restarts.

### Path Parameter

- `:printerID`: Printer name in any spelling/casing (`"Studio H2C"`, `studio-h2c`, `studioh2c`) or printer serial number.

### Query Parameters

| Parameter | Values | Default | Description |
|---|---|---|---|
| `width` | Integer `1`–`2048` | original | Max bounding width (never enlarged; maintains aspect ratio) |
| `height` | Integer `1`–`2048` | original | Max bounding height (never enlarged; maintains aspect ratio) |
| `format` | `png`, `jpeg` (`jpg`), `rgb565` | `png` | Output encoding (`jpeg` is baseline non-progressive for microcontroller decoders; `rgb565` is raw 16-bit little-endian `RGB565` pixels with no header) |
| `quality` | Integer `1`–`100` | `80` | JPEG quality when `format=jpeg` |
| `bg` | 6-digit hex `RRGGBB`, or `auto` | `000000` | Background flatten color for `jpeg`/`rgb565`, or `auto`: trims transparent margin and places light models on `#1f2329` and dark models on `#c4c9d1` (padded to `width × height` when both are specified) |
| `view` | `top` | angled | Pass `top` to request the top-down plate view instead of the isometric render |

### Response Headers

| Header | Meaning |
|---|---|
| `Content-Type` | `image/png`, `image/jpeg`, or `application/octet-stream` (`rgb565`) |
| `X-Image-Width` | Rendered pixel width (essential when decoding headerless `rgb565`) |
| `X-Image-Height` | Rendered pixel height |
| `X-Print-Job` | URL-encoded job name |
| `X-Cover-Source` | `bambuddy` or `printer` (FTPS) |
| `ETag` | Variant-specific strong ETag (pass back in `If-None-Match` for `304 Not Modified`) |
| `Cache-Control` | `no-cache` |

### Examples

```bash
# Microcontroller / dashboard thumbnail with automatic contrast backdrop
curl -H "Authorization: Bearer $COVER_API_KEY" -o cover.jpg \
  "https://relay.example.com/cover/studio-h2c?width=240&height=240&format=jpeg&bg=auto"

# Conditional poll using ETag
curl -H "Authorization: Bearer $COVER_API_KEY" \
  -H 'If-None-Match: "abc123..."' -i \
  "https://relay.example.com/cover/studio-h2c?format=png"
```

### Error Responses

- `304 Not Modified`: Matching `If-None-Match` header
- `400 Bad Request`: Invalid `width`, `height`, `format`, `quality`, or `bg` option
- `401 Unauthorized`: Missing or invalid key
- `404 Not Found`: Unknown printer, printer has no current/last job, or cover unavailable (failed
  lookups back off from 30s up to 10 minutes per job)
- `503 Service Unavailable`: Cover service not initialized

---

## `GET /cover/archive/:archiveId`

Returns a **256×256 contrast-backed JPEG** cover for a historical Bambuddy print archive ID
(for archives saved without a Bambuddy thumbnail). Captures covers as prints run (`DATA_DIR/archive-covers/<archiveId>.jpg`,
pruned past `3000` files) and safely backfills older archives over FTPS only when no newer reprint
unverifiably overwrote the `.3mf`.

### Path Parameter

- `:archiveId`: Positive whole integer Bambuddy archive ID.

### Example

```bash
curl -H "Authorization: Bearer $COVER_API_KEY" -o archive_42.jpg \
  https://relay.example.com/cover/archive/42
```

### Responses

- `200 OK`: `image/jpeg` body with `ETag` and `Cache-Control: private, max-age=86400`
- `304 Not Modified`: Matching `If-None-Match` ETag
- `400 Bad Request`: `{ "error": "archiveId must be a positive whole number" }`
- `401 Unauthorized`: `{ "error": "unauthorized" }`
- `404 Not Found`: `{ "error": "no cover for this archive" }` (negative cache retries after 24 hours)
- `503 Service Unavailable`: `{ "error": "cover images are not set up on this relay" }`
