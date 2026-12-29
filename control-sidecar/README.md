# bambu-control-sidecar (optional, experimental, unofficial)

An optional `linux/amd64` sidecar for `nozzlecast-relay` that exposes `pause`, `resume` and `stop`
over HTTP while the printers stay in **Bambu Cloud mode** (Bambu Handy keeps working; Developer LAN
mode stays off). It is a thin Node wrapper around
[bambu-headless](https://github.com/danielyaa5/bambu-headless).

> **Read this first.**
> - **Unofficial.** Not made, endorsed or supported by Bambu Lab. bambu-headless loads Bambu's own
>   networking plugin and uses a small executable-path shim so the plugin accepts it. Bambu can break
>   it with any plugin or firmware update, and could object to it. Use your own account and printers
>   at your own risk. An account that misbehaves on Bambu's cloud has been banned before.
> - **Experimental.** bambu-headless's docs report pause, resume and cancel on a P1S (firmware
>   01.10.00.00, Studio 02.08.02.61, plugin 02.08.02.54). Other printers and versions are untested,
>   and this sidecar has not been run against a real print. Test on a print you can afford to lose.
> - **No start.** Only pause, resume and stop.
> - **Secrets.** The sidecar holds your signed-in Bambu Studio session and printer access codes.
>   Treat `config/` like a password. It never leaves the host, and the image contains none of it.
> - **No Bambu binaries are shipped.** You supply Studio and the plugin yourself.

## What it needs

- A Linux x86-64 host with Docker Compose v2, on the same LAN as the printers (MQTT 8883 and FTPS 990)
  and with internet access (the plugin refreshes certificates).
- Your own **Bambu Studio** AppImage and matching **Linux networking plugin** from the `02.08.02`
  series, and a Studio session already signed in to your account. The tested versions and download
  links are in bambu-headless's
  [Linux Docker guide](https://github.com/danielyaa5/bambu-headless/blob/f2395f6a5c889f7b5eaf90fe819aa1dc13c6aec7/docs/linux-docker.md).
- Each printer's **LAN address** and **serial**, and its access code saved in Studio.

## Layout

```text
control-sidecar/
  config/BambuStudio.conf            your Studio session + saved access codes (chmod 600)
  config/BambuNetworkEngine.conf     (chmod 600)
  config/plugins/libbambu_networking.so (and the plugin's other libraries)
  cache/                             control receipts and locks (writable)
  vendor-linux/squashfs-root/        Studio AppImage extracted with --appimage-extract
```

`config/`, `cache/`, `vendor-linux/` and `.env` are git-ignored. `config/` and `cache/` must be
owned by the numeric `BAMBU_UID:BAMBU_GID` the container runs as (`id -u`, `id -g`).

## Set up

```bash
cd control-sidecar
cp .env.example .env
cp docker-compose.example.yml docker-compose.yml
# edit .env: CONTROL_BRIDGE_SECRET, PRINTERS, CONTROL_SIDECAR_BIND, BAMBU_UID, BAMBU_GID
docker compose up -d --build
```

`PRINTERS` lists every printer and its own address, for example
`PRINTERS=01P00A000000001=192.168.1.50,01P00A000000002=192.168.1.51`. A printer that is not listed
cannot be controlled, and a malformed entry stops the sidecar from starting.

`CONTROL_SIDECAR_BIND` must be this host's LAN address (not `0.0.0.0`): the container uses host
networking, so this is what limits who can reach the port. Keep it on your LAN or VPN; never expose
it to the internet.

## Check it

```bash
curl http://<bind-address>:3004/health
curl -H "Authorization: Bearer $CONTROL_BRIDGE_SECRET" http://<bind-address>:3004/printers
docker compose run --rm --no-deps --entrypoint python3 bambu-control-sidecar \
  /opt/bambu-headless/bambu.py status --host=<printer-lan-address> --serial=<serial> --json
```

The last command reads one printer's live status through the plugin and sends nothing. If it works,
point the relay at the sidecar:

```env
CONTROL_BRIDGE_URL=http://<bind-address>:3004
CONTROL_BRIDGE_SECRET=<same secret>
# CONTROL_BRIDGE_ACTIONS is left empty for now: the apps show a control as soon as the relay lists it.
```

Then prove it on a print you can afford to lose, by hand, before any app shows a button:

```bash
R=https://<your-relay>; S=<RELAY_AUTH_SECRET>; P=<printer name or serial>
curl -s -H "Authorization: Bearer $S" $R/control/status       # reachable: true, "actions": []
curl -s -X POST -H "Authorization: Bearer $S" $R/control/$P/pause
curl -s -X POST -H "Authorization: Bearer $S" $R/control/$P/resume
curl -s -X POST -H "Authorization: Bearer $S" $R/control/$P/stop
```

Watch the printer after each one. Only when they behave, set `CONTROL_BRIDGE_ACTIONS=pause,resume,stop`
(or a subset) on the relay and restart it; the apps then show those controls.

The relay's `CONTROL_BRIDGE_TIMEOUT_MS` (default 52000) must stay above this sidecar's status plus
control timeouts (15 s + 35 s by default) and below the 55 s the NozzleCast apps wait for a control
request. bambu-headless allows up to 95 s to confirm a command, so a slow confirmation is reported
as "may have been applied, check the printer" rather than as success or failure.

## API

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /health` | none | Liveness (`{ "ok": true, "backend": "bambu-headless" }`) |
| `GET /printers` | `Bearer CONTROL_BRIDGE_SECRET` | The supported `actions` and the configured printers `{ serial, name }`. Runs no CLI. |
| `POST /printers/:serial/:action` | `Bearer CONTROL_BRIDGE_SECRET` | `pause`, `resume` or `stop` (mapped to the CLI's `cancel`) |

Before sending, the sidecar reads the printer's live state and active job name and refuses with `409`
if the action does not fit (pause needs a running print, resume a paused one, stop a print in progress).
bambu-headless then re-checks the exact job and sends the command once, never retrying. `404` means
the printer is not in `PRINTERS`; `409` also means another command for that printer is in progress.
`502` or `504` after dispatch mean the printer may or may not have applied the command: check it
before trying again.

All CLI calls use `execFile` with argument arrays (no shell) and `--option=value` forms, so a value
that starts with `-` can never be read as an option.

## Pinning

The image fetches `BAMBU_HEADLESS_REF`, a **full 40-character commit SHA** (default
`f2395f6a5c889f7b5eaf90fe819aa1dc13c6aec7`, 2026-11-22), and fails the build for anything else.
To update, read that project's diff first, then change the SHA.

## Tests

`npm test` in the relay root runs this sidecar's tests with the rest. They use a stubbed CLI, so they
prove the wrapper's behavior, not that a printer accepts a command.
