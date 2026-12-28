# bambu-control-sidecar (optional Tower add-on)

An optional `linux/amd64` sidecar for `nozzlecast-relay` that exposes `pause`, `resume`, and `stop` over HTTP while keeping Bambu Lab printers in **Cloud Mode** (so Bambu Handy keeps working without enabling Developer LAN mode).

Why a separate container? Bambu Lab only ships `libbambu_networking.so` for `x86_64` Linux. If `nozzlecast-relay` runs on a Raspberry Pi (`arm64`), run this sidecar on an `x86_64` host such as Tower alongside your `slicer-api` stack (port `3004` avoids Bambuddy `3000`/`3002`, `bambu-studio-api` `3001`, and `orca-slicer-api` `3003`).

## Setup on Tower

1. **Seed Bambu Studio's config and network plugin** into `./data/bambu-studio` (mounted to `/root/.config/BambuStudio` inside the container). The directory must contain:
   - `plugins/libbambu_networking.so` (downloaded by Bambu Studio on Linux x86_64)
   - `BambuStudio.conf` with your printer access-code mapping

   > Note: `bambu-studio-api` only runs Bambu Studio's headless slicer CLI and does not ship `libbambu_networking.so`.

2. **Configure `.env` and start the sidecar:**

   ```bash
   cp .env.example .env
   cp docker-compose.example.yml docker-compose.yml
   # Set CONTROL_BRIDGE_SECRET to a long random string
   docker compose up -d --build
   ```

3. **Verify health and printers:**

   ```bash
   curl http://localhost:3004/health
   curl -H "Authorization: Bearer $CONTROL_BRIDGE_SECRET" http://localhost:3004/printers
   ```

4. **Point `nozzlecast-relay` (on your Pi) at Tower:**

   ```env
   CONTROL_BRIDGE_URL=http://<tower-lan-ip>:3004
   CONTROL_BRIDGE_SECRET=<same-secret>
   ```

   Keep this sidecar on your private LAN/VPN only; do not expose port `3004` to the public internet.

## API

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /health` | None | Liveness probe (`{ "ok": true, "backend": "bambu-headless" }`) |
| `GET /printers` | `Bearer CONTROL_BRIDGE_SECRET` | Lists supported `actions` and controllable printer `{ serial, name }` entries |
| `POST /printers/:serial/:action` | `Bearer CONTROL_BRIDGE_SECRET` | Executes `pause`, `resume`, or `stop` (mapped to CLI `cancel`) after checking live state and active job name |

All CLI invocations use `child_process.execFile` with explicit argument arrays (no shell), enforce a per-serial in-flight lock (`409`), and validate the printer state and active job name before dispatching.
