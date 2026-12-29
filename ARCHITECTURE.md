# nozzlecast-relay: architecture

Current-state design reference for this repo, consolidated from the point-in-time design docs
under `docs/superpowers/specs/`. Those docs remain as the full investigation history (what broke,
how it was found, what was tried) — this document describes how the system actually works today.
Last reconciled: 2026-12-04.

## Problem this exists to solve

NozzleCast shows a Live Activity for an in-progress print. Starting one via
`Activity.request()` only works while the app is foreground — a hard ActivityKit restriction
(`ActivityAuthorizationError.visibility`) — so a print starting while the phone is locked (the
common case) would otherwise get no Live Activity until the app is next opened.

The only way to start a Live Activity purely from a push, with no app code running, is
ActivityKit's **push-to-start**: the app registers a push-to-start token, and a server sends a
specially-shaped APNs request. This relay is that server. Its scope grew past just *starting* the
activity: the relay also owns every progress/pause/error/end update for the activity's entire
lifetime, pushed directly to that activity's own per-activity APNs token — not just the initial
start. A path that needs no device-side code running at all is strictly more robust for something
that has to keep working with the phone locked.

> **Retracted claim.** This section previously justified that scope by asserting, from "extensive
> live testing," that `Activity<PrintActivityAttributes>.activities`/`.activityUpdates` cannot be
> relied on from *any* device-side code to find a push-to-start-created activity. The observation
> was real; the explanation was wrong. Push-to-start was silently broken throughout that testing —
> this relay was sending a module-qualified `attributes-type`, which APNs accepts with a 200 and
> iOS drops on-device with no error anywhere but `liveactivitiesd`'s log — so **no activity was
> ever being created** and there was nothing for device-side code to find. Confirmed 2026-09-07,
> with `attributes-type` corrected to the bare `PrintActivityAttributes`: the app discovered the
> activity via `.activityUpdates` and `/register-activity` landed ~3.5s after print start. The
> design above is unchanged and still correct — only its stated justification was wrong. Do not
> reason from "device-side discovery is impossible."

## Non-goals

- Multi-tenant/SaaS operation — built for one operator's own printers and devices.
- A retry/dead-letter queue for failed APNs or UnifiedPush sends beyond what's described under
  Error handling — not justified at this volume (single operator, a handful of print-starts per day).

*(Earlier versions listed "not replacing ntfy → Firebase → NSE" as a non-goal. The relay now accepts
Bambuddy's webhook at `POST /bambuddy/alerts`, forwards alerts over APNs/UnifiedPush/`GET /alerts`
with server-side muting, and lets NozzleCast turn off ntfy/Firebase automatically once webhook
delivery is confirmed active.)*

## Processes and modules

Single Node.js service (`nozzlecast-relay`), one process:

| Module | Responsibility |
|---|---|
| `index.js` | Orchestration: wires every module, owns `sendPushToStart`/`sendActivityUpdate`/`sendBackgroundWake`/`sendUnifiedPush*`, APNs startup auth checks, orphan channel cleanup, and poller wiring. |
| `config.js` | Env var parsing/validation/defaults (optional APNs keys all-or-none). |
| `server.js` | Express HTTP API — all registration, UnifiedPush, Bambuddy alert/feed/mute/photo, cover, archive cover, and health routes. |
| `atomicJsonFile.js` | Crash-safe `.tmp` → fsync → rename writer with serialized promise queue and `.bak` recovery. |
| `tokenStore.js` | JSON-file-backed token store for push-to-start (`tokens.json`) and plain APNs device wake tokens (`device-tokens.json`). |
| `activityTokenStore.js` | Per-printer store of per-activity tokens and iOS 18+ broadcast channels (`activity-tokens.json`). |
| `wakeRetryPolicy.js` | Tracks exponential-backoff background wake retries (1–32 min, max 6 attempts/print) when devices haven't yet posted `/register-activity`. |
| `liveActivityChannels.js` | APNs Broadcast Channel creation, publishing, and orphan cleanup (`LIVE_ACTIVITY_CHANNELS=true`). |
| `alertForwarder.js` | Ingests Bambuddy webhooks, downsizes photos to disk (`alert-photos/`), filters per-device mutes (`alerts.json`), serves polling feed (`alert-feed.json`), drops the "MQTT command verification failed" alert (HMS 0500-0500-0001-0007) for a printer whose Bambuddy status doesn't report `developer_mode` true (fails open when the printer or status can't be looked up), forwards APNs/UnifiedPush alerts, and catches up missed alerts via Bambuddy logs. |
| `bambuddyPoller.js` | Polls Bambuddy's own API for printer state transitions. |
| `printerStateClassifier.js` | Pure `gcode_state` transition → event classification (`start`/`pause`/`resume`/`finish`/`failed`/`disconnected`). |
| `hmsIssueDebouncer.js` | Debounces Bambuddy's flaky `hms_errors` presence across polls. |
| `hmsIssues.js` | Pure severity mapping: confirmed HMS entries → `{issueSeverity, issueCount}` badge. |
| `parsing.js` | `normalizedID` — the canonical printer key, twin of NozzleCast's Swift implementation. |
| `bambuddyClient.js` | Minimal REST client for Bambuddy's API (`printers()`, `status()`, `archives()`, `notificationLogs()`, cover/snapshot/stream-token). |
| `printerIdCache.js` | `printerID` (relay's normalized identity) → Bambuddy's own numeric printer id. |
| `bambuddyEnrichment.js` | Pure mapping from a Bambuddy status DTO onto content-state enrichment fields. |
| `imageDownscale.js` | `sharp`-based resize+WebP/JPEG loop matching NozzleCast's Live Activity byte budget. |
| `printerCover.js` | Cover image service + persistent per-printer disk store (`printer-covers/`): Bambuddy's `/cover` first, else 3MF read off the printer over FTPS; per-job cache, failure backoff, single-flight. |
| `printerFtps.js` | Downloads a job's 3MF from the printer over implicit FTPS (990, `bblp`, access code from `PRINTER_ACCESS_CODES`). |
| `printFile.js` | Pure 3MF/gcode helpers: file naming (`/` → `2f`), plate render extraction, predicted run time. |
| `archiveCovers.js` | Captures/backfills 256×256 JPEG covers keyed by Bambuddy archive ID (`archive-covers/`, capped at 3000 files). |
| `coverRender.js` | Resize/format of a cover for `GET /cover` (PNG, baseline JPEG, raw RGB565, `bg=auto` contrast backdrop). |
| `apnsAuth.js` | ES256 JWT construction/caching for APNs auth (per environment). |
| `apnsClient.js` | Raw HTTP/2 POST to APNs, `shouldRemoveToken`/`ok` result shape. |
| `payload.js` | Builds the three APNs payload shapes (push-to-start, activity update/end, background wake) plus forwarded alert APNs payloads. |
| `unifiedPushStore.js` | JSON-file-backed store of registered Android UnifiedPush endpoints keyed by `deviceKey` (`unifiedpush-devices.json`). |
| `unifiedPushClient.js` | HTTP POST client and JSON payload builders (`alert`, `print_update`, `print_end`) for Android UnifiedPush distributors. |

## Data directory & persistent stores (`DATA_DIR`, default `/data`)

All persistent JSON stores write via `AtomicJsonFile` (`atomicJsonFile.js`): serialize writes per
file through a promise queue, `fsync` the `.tmp` write before rename, and preserve `<file>.bak` for
corruption recovery:

- **`tokens.json`** — ActivityKit push-to-start tokens (`{ token, environment, registeredAt }`).
- **`device-tokens.json`** — plain APNs device tokens used for background wake pushes.
- **`activity-tokens.json`** — per-printer Live Activity state (`startedAt`, `printerName`, cached
  `coverImage`, active APNs token list, and iOS 18+ broadcast `channels`).
- **`unifiedpush-devices.json`** — Android UnifiedPush registrations keyed by `deviceKey`
  (`{ deviceKey, endpoint, p256dh, auth, registeredAt, updatedAt }`).
- **`alerts.json`** — per-device muted alert lists, webhook activation timestamp (`webhookSeenAt`),
  learned Bambuddy provider ID, and log catch-up cursor.
- **`alert-feed.json`** & **`alert-photos/`** — rolling 200-item / 7-day alert feed and shrunk JPEG/PNG
  camera snapshots attached to forwarded alerts.
- **`printer-covers/`** & **`archive-covers/`** — last cover per printer across restarts, plus 256×256
  composed JPEG covers keyed by Bambuddy archive ID (pruned past 3000 files).

## HTTP API

See the **[nozzlecast-relay Wiki](https://github.com/hibikipr/nozzlecast-relay/wiki)** (or [`docs/wiki/`](docs/wiki/))
for full request/response schemas, headers, error codes, and `curl` examples. Summary of all endpoints:

- `GET /healthz` — unauthenticated Docker healthcheck (`{ ok: true }`).
- `POST /register`, `DELETE /register` — bearer-token protected (`RELAY_AUTH_SECRET`); manages
  push-to-start tokens in `tokens.json`.
- `POST /register-device`, `DELETE /register-device` — bearer-token protected; manages plain APNs
  wake tokens in `device-tokens.json`.
- `POST /register-activity` — bearer-token protected; additively registers per-activity tokens per
  printer (`normalizedID(printerID)`), storing one token per device watching the print. No
  `DELETE /register-activity` — stale tokens are cleared on print change or dead-token APNs responses.
- `GET /channel/:printerID` — bearer-token protected; returns active iOS 18+ APNs broadcast channel IDs
  for foreground-started Live Activities (`404` when unavailable).
- `POST /unifiedpush/register`, `DELETE /unifiedpush/register` — bearer-token protected; registers or
  removes Android UnifiedPush endpoints keyed by `deviceKey` (`unifiedpush-devices.json`).
- `POST /bambuddy/alerts`, `GET /alerts/status`, `GET /alerts`, `PUT /muted-alerts`, `GET /alert-photo/:id` —
  bearer-token protected; ingests Bambuddy webhook alerts, exposes feed polling and alert photos, and
  replaces a device's muted `{ title, body }` list.
- `GET /cover/:printerID`, `GET /cover/archive/:archiveId` — accepts `RELAY_AUTH_SECRET` or `COVER_API_KEY`
  (`Authorization: Bearer` or `?key=`); renders current/last printer covers (`png`, `jpeg`, `rgb565`)
  and 256×256 archived print covers with `ETag`/`304` caching.

## Trigger source

Polling Bambuddy's own API is the only trigger, feeding `sendPushToStart`/`sendActivityUpdate`.

### Removed: the ntfy trigger (2026-09-07)

An SSE connection to Bambuddy's ntfy topic used to be a second, parallel trigger, classifying
start/progress/end from alert *titles* (`isStartEvent`/`isProgressEvent`/`isEndEvent` in
`parsing.js`, plus a `StartEventDedupe` window). It has been deleted outright rather than left
toggled off, for three reasons:

- **It could only see what Bambuddy chose to notify on** — start, 25/50/75%, end. A pause, a
  resume, and an HMS issue were all structurally invisible to it, and it could not drive a
  correction on its own schedule. Most of what the Live Activity needs, it could not supply.
- **Title regexes are a guess about someone else's copy.** `isEndEvent` already carried a special
  case for "Bed Cooldown Complete" — a title on the same topic that isn't a print completion at
  all. That class of bug has no natural end.
- **Running it alongside the poller was actively harmful, and nothing guarded against it.** Both
  paths call `activityTokenStore.startPrint()`, which resets the printer's entry with
  `token: null`. With both enabled, ntfy's start fired first and the poller's `start` transition
  fired up to one poll interval later — wiping the per-activity push token the app had just
  registered, and sending a second push-to-start for a print that already had an activity.

`parsing.js` keeps only `normalizedID`, which has nothing to do with ntfy and is used by the
poller, the HTTP API, and the printer-id cache.

### Bambuddy-poll trigger

`bambuddyPoller.js` polls `GET /api/v1/printers/` + `GET /api/v1/printers/{id}/status` every
`BAMBUDDY_POLL_INTERVAL_MS` (default 15000), reacting only to *observed transitions*: the first
poll of any printer only establishes a baseline (no callback fires), so a relay restart mid-print
doesn't produce a spurious duplicate push-to-start. Transitions are inherently deduped by
construction — a callback only fires when the state actually changes.

Keeping that dedupe true in practice takes three more rules (2026-09-29 audit):

- **Ticks never overlap.** `setInterval` fires regardless of whether the previous tick finished, and
  a tick awaiting a slow push hasn't recorded the new state yet — so an overlapping tick
  re-classified the same transition and fired it again (reproduced: two push-to-starts for one
  print). A tick that finds another in flight is skipped.
- **State is recorded before callbacks run**, so a callback that throws can't leave the old state
  behind to be re-classified (and re-sent) on every following tick.
- **`connected: false` readings are ignored.** Bambuddy keeps answering `/status` after losing the
  printer's MQTT connection, and the state it reports then isn't a real reading; a mid-print Wi-Fi
  blip could otherwise read as a fresh `start`. The baseline stays at the last real state.

**Baseline cleanup after a restart.** The one thing the baseline-only first poll can miss is a print
that *ended* while the relay was down — no transition is ever observed, so no end push. If the first
reading of a printer is inactive and devices are still registered for its activity
(`onBaselineInactive`), the relay sends that end push then. Every end push clears the printer's
token list afterwards, which is what makes "tokens still registered" mean "end still owed".

**State values** (`gcode_state`, passed straight through from the underlying Bambu Lab MQTT field):
`RUNNING`, `PAUSE`, `FINISH`, `FAILED` — all four confirmed live.

**Transition → event mapping:**

| Transition | Event | `stateLabel` |
|---|---|---|
| any state ≠ `RUNNING` → `RUNNING` | `start` (push-to-start) | — |
| `RUNNING` → `PAUSE` | update | `Paused` |
| `PAUSE` → `RUNNING` | update | `Printing` |
| any → `FINISH` | end | `Complete` |
| any → `FAILED`, with a confirmed qualifying HMS issue just prior | end | `Failed` |
| any → `FAILED`, no qualifying issue (includes plain user-stop) | end | `Stopped` |
| `RUNNING`/`PAUSE` → any other non-active state (`IDLE`, `PREPARE`, unrecognized) | end | `Failed`/`Stopped`, as for `FAILED` |
| still active, but Bambuddy reports it disconnected for ≥ 15 min | end | `Disconnected` |
| no other event, ≥ `LIVE_ACTIVITY_CORRECTION_INTERVAL_MS` since the last push, still active | update (`apns-priority` 5) | current state's label |

A print that left `RUNNING`/`PAUSE` for anything other than `FINISH`/`FAILED` used to classify as
no event at all: corrections stopped (the printer was no longer active) and the Live Activity sat
frozen on "Printing" until iOS expired it. Likewise a printer Bambuddy lost mid-print was skipped
on every tick and never ended. After 15 disconnected minutes the activity is now ended with
`Disconnected`; if the printer comes back still printing, that reads as a fresh start and a new
activity goes out.

Any transition push resets the correction clock — it already carried a full, fresh content-state,
so a correction on the same tick would just spend `liveactivitiesd` budget on identical content.

`resume` (`PAUSE → RUNNING`) must be checked before the generic start check — a real bug caught
by a unit test before ever running live.

**`onFailed`'s stateLabel** depends on `HmsIssueDebouncer.getConfirmed()` at the instant just
*before* the failure (`ctx.priorIssueSeverity`) — confirmed straight from Bambuddy's own frontend
(`PrintersPage.tsx`'s `classifyPrinterStatus`) that Bambuddy itself treats a bare `FAILED` with no
HMS error attached as equivalent to `FINISH` for grouping, including user-cancellations. Bambuddy's
own `getStatusDisplay` still always shows the literal text `"Failed"` regardless of that grouping
bucket, though — the color/grouping distinction is not a wording distinction — so `"Stopped"` (not
`"Complete"`, which wrongly implies success) is used for the no-issue case instead of reusing the
grouping bucket's name.

**Progress at end events** uses `ctx.priorProgress` (the poller's last-observed value, from the
tick *before* the transition), not a fresh status fetch — confirmed live that Bambuddy resets
`progress` (and `layer_num`) to `0` the instant `state` becomes `FAILED`, so re-querying at the
moment of the end event itself would read the wrong (already-reset) number. `onFinish` uses the
same field on the assumption a moment-before snapshot is never worse, though FINISH hasn't been
directly confirmed to exhibit the same reset.

**Correction cadence** (`LIVE_ACTIVITY_CORRECTION_INTERVAL_MS`, default 10 minutes, this deploy
runs 1 minute since real print jobs run ~9 minutes) replaces percentage-milestone-driven updates
entirely: an active (`RUNNING`/`PAUSE`) print with no other event to report still gets a periodic
correction push, refreshing `estimatedEndAt`/progress/temps so ActivityKit's own native countdown
timer/progress display (the app side's job, not this relay's) doesn't drift far from reality.
`bambuddyPoller.js`'s own status fetch is reused (`prefetchedStatus`) by whichever
`sendPushToStart`/`sendActivityUpdate` call it triggers, rather than a second redundant fetch.

**HMS issue badge**: while a printer is active, its raw `hms_errors` are run through
`HmsIssueDebouncer.observe()` (requires a code to be confirmed present/absent across N consecutive
polls before trusting a change — `hms_errors` reporting is itself flaky, confirmed live: the same
code observed present/absent/present across polls seconds apart with nothing about the printer
changing) and then `badgeFromEntries()`, which reads `severity` as Bambu's own alert level:
0 invalid, 1 error (task stopped), 2 warning (task paused), 3 notification (no impact). That is
what Bambuddy reports since v1.2.5.7 (#2728); before it, Bambuddy decoded `severity` from the
fault's Part ID byte, so the number was effectively unrelated to the fault (a fault that paused
an H2C read 6 and showed as "Info"). Collapsed to two tiers by what the printer did: `"error"`
(level 1, stopped), `"warning"` (level 2, paused), or `null`/`null` (notification, invalid, or
nothing confirmed active). Notifications never badge — the incident that broke an earlier naive
"any new code = Error" version was a standing advisory firing false "Error" activities while
Bambuddy's own dashboard showed the printer healthy. Against a Bambuddy older than v1.2.5.7 the
levels are the old, unreliable numbers, so badges there are best-effort. A fresh `start` transition resets the
debouncer's baseline for that printer. The badge is `null`/`null` on `finish`/`failed` — it means
nothing once the print has ended. An earlier version of this feature diffed raw `hms_errors`
presence directly (any newly-appeared code → `stateLabel: "Error"`); that path has been removed
entirely, not just disabled, superseded by the debounced/severity-filtered badge above.

## Registration flows (app → relay)

1. **Push-to-start token**: app observes `Activity<PrintActivityAttributes>.pushToStartTokenUpdates`
   and POSTs to `/register`.
2. **Device token** (background wake): app POSTs its plain APNs device token to `/register-device`.
   The relay fires a `content-available` background push to every registered device token
   alongside push-to-start, so the app runs `PrintLiveActivityManager.sync` without the user
   opening it. This was originally introduced because a push-to-start-created activity appeared to
   never populate `Activity<PrintActivityAttributes>.activities` in any process until that sync
   ran — see the retracted claim at the top of this document for why that observation didn't mean
   what it looked like. The wake is kept regardless: it is cheap, and it keeps the app's own view
   of printer state fresh rather than relying on a foreground launch.
3. **Per-activity token**: the app observes every activity's own `pushTokenUpdates` stream (the one
   thing Apple's docs guarantee the system wakes the app to deliver) and POSTs it to
   `/register-activity` with `{ token, printerID, environment }`. This is the token every
   subsequent update/end push for that printer's print goes to directly — no dependency on the
   app/NSE/widget ever running again after the initial push-to-start.

## Trigger: start (push-to-start)

1. The poller observes a transition into `RUNNING`.
2. `activityTokenStore.startPrint()` records this print's start, resetting any token left over
   from a previous print for this printer.
3. `sendPushToStart` builds the content-state (see Payload shapes below) and sends push-to-start
   to every registered push-to-start token, then sends the background-wake push to every
   registered device token (see Background wake retry below).

## Trigger: update/end (activity update/end)

1. Look up `activity-tokens.json` by `printerID`. **If there's no token registered yet, log and
   retry the background wake push** once it's due (see below) rather than just skipping silently.
   If some devices have registered but fewer than accepted the push-to-start, the update goes to
   the registered ones and the missing ones get a wake retry once it's due.
2. Build the content-state reusing the *tracked* `startedAt` (not "now" — every push carries the
   complete content-state, not a diff, and the print's real start time doesn't change mid-print).
3. Send to the same APNs topic/push-type as push-to-start (Apple distinguishes by `aps.event`, not
   push-type header), with no `attributes-type`/`attributes`/`alert` — those are only meaningful
   when an activity is being created.

## Background wake retry (2026-09-03)

The one-shot `content-available` wake at print-start relies on iOS delivering a background push
promptly, but that delivery is **discretionary** and can be delayed with no relay-visible signal —
confirmed live on a real print where the wake was evidently delayed by iOS, leaving the activity
stale for ~37.5 minutes with nothing to retry it until something unrelated (foregrounding the app)
happened to trigger the sync on its own.

Fix: `sendBackgroundWake(name)` (extracted from the push-to-start flow) is called again from
`sendActivityUpdate`'s no-token branch, so a dropped/delayed wake gets retried on every
update/end attempt for as long as a printer has no activity token registered — naturally
piggybacking on the poll trigger's correction-interval tick (~once a minute at this deploy's
`LIVE_ACTIVITY_CORRECTION_INTERVAL_MS`) until `/register-activity` lands, then stops. This is why
`/register-activity`'s success log line (see HTTP API above) was added — without it there was no
way to see exactly when a registration arrived, only bound it to a ~1-minute window via the
"no token" log lines disappearing.

**Capped at 6 retries per print** (now `WakeRetryPolicy` in `wakeRetryPolicy.js`, reset on the
next observed start). Uncapped, a printer whose token never arrives — Live Activities off on every
device, or a print already running when the relay started, so no push-to-start ever went out — got a
background push on every correction tick for the whole print, and iOS rations background pushes per
app. No wake is sent for an `end` with no token at all: the print is over.

### Partial registrations and backoff (2026-10-18)

Two gaps in the retry above, both from one real print. Push-to-start went to two devices at 11:03:12;
one registered its activity token at 11:03:15, the other not until its app was opened at 11:21:52.
That device's Live Activity sat frozen at its push-to-start state for 18.6 minutes:

- **Only zero registrations triggered a retry.** One device registering read as "done", so the
  missing one was never woken again. The retry is now due while fewer devices have registered than
  APNs accepted the push-to-start for (`expectedDevices`, logged at start). For a print already
  running when the relay started, that count is unknown and only the zero case is detected.
- **The cap was spent in ~3 minutes.** At this deploy's 15s poll / 20s correction interval a retry
  went out on every ~30s tick, while late tokens have landed 18.6 and 37.5 minutes after the start.
  Retries now back off exponentially from the push-to-start wake (1, 2, 4, 8, 16, 32 minutes), so the
  same 6 wakes cover about the first hour.

Known limits: `tokens.json` is keyed by token, not device, so a stale push-to-start token that APNs
still accepts inflates `expectedDevices` and spends the full cap each print (the wake is a broadcast
to every device token). And a device whose activity token rotated mid-print counts twice, which can
hide a missing device.

## `/register-device` never called at all (2026-09-04/05)

The wake-retry fix above assumes *some* device token is eventually registered to retry against.
Confirmed live over two days and 7+ real prints plus a controlled synthetic replay test: it never
was — `device-tokens.json` never had a single entry, across the original app build, a fix to a
separate bug (`RelayConnectionSheet.save()` not re-arming activity-token discovery — see
NozzleCast's own repo), a reverted build, and a fresh Xcode debug build. Every push-to-start
was accepted by APNs (correct cert/environment routing), but
`/register-activity` never landed once, and the app only ever picked up a push-to-start-created
activity when manually foregrounded.

Root cause (found app-side, 2026-09-05): Firebase's `Messaging` delegate proxy was swallowing
`application(_:didRegisterForRemoteNotificationsWithDeviceToken:)` before the app's own handler
ever saw it, so `handleAPNsToken`/`registerDeviceToken` — and therefore the POST to
`/register-device` — never ran. This explains both symptoms with one root cause: no device token
meant the background wake (this section) had nowhere to send, so the only path left for the app to
ever notice a push-to-start-created activity was a foreground launch triggering its own local
sync independently of any relay push. `/register-device`'s own success log line (see HTTP API
above) was added alongside this fix, mirroring `/register-activity`'s, for the same reason: no way
to see arrival without it.

## `liveactivitiesd`'s own per-app push budget (2026-09-07)

Confirmed live via a device syslog capture during a real print: iOS enforces a private,
**on-device**, per-app push budget for Live Activities, tracked entirely by the system daemon
`liveactivitiesd` — separate counters for `pushToStart` and for updating an existing `activity`,
scoped per APNs topic (i.e. per app). APNs itself has no notion of this budget at all; a push that
would be declined by `liveactivitiesd` still gets a completely genuine `200 OK` from Apple's
servers, indistinguishable on the wire from one that actually reached the device and updated the
widget. The captured log lines looked like:

```
Reduced budget for com.victormanuel.NozzleCast::pushToStart to: 8
Topic <private> has remaining budget for pushToStart of 8
Topic <private> has remaining budget for activity of 49
```

This retroactively explains a whole day's worth of confusing symptoms that had no other common
thread: a Live Activity's progress freezing mid-print despite the relay logging a confirmed `200
OK` on every update, `rightNozzleTempC` never appearing despite being present and correctly sized
in the logged payload, and the system's own "open app to see Live Activity" fallback banner —
all just budget-exhausted pushes being silently declined *after* successful APNs delivery, not a
decode bug, a token bug, or (per the byte-size logging added just before this was found) a
content-state size bug. None of those were ever reproducible from the relay's side precisely
*because* the relay has no visibility into this budget — every signal it can observe (`result.ok`,
HTTP status, response body) reports success right up until the point `liveactivitiesd` drops the
push, invisibly, on-device.

The budget is consumed by push *volume*, not by anything content-related — heavy same-day testing
(repeated push-to-starts and update pushes across multiple real prints, replay runs, and relay
redeploys) is almost certainly what drove `pushToStart` down to 8 and `activity` down to 49
remaining. It's widely believed among Live Activity developers to refill on a rolling ~24h window,
though Apple doesn't document a number and this hasn't been independently confirmed.

**Practical implications**:
- A frozen/stale Live Activity during active development/testing is NOT necessarily a relay or app
  bug — check whether the day's testing volume could plausibly have exhausted the budget before
  chasing a code-level explanation.
- There is no known way for the relay (or the app) to read the remaining budget — it was only
  observed via a manual on-device syslog capture, not through any public API.
- Minimize redundant push-triggering during a debugging session (repeated replay runs, redundant
  redeploy-triggered pushes, etc.) — every one spends budget that a real print later that day may
  need.

## Audit fixes (2026-10-18)

- **Corrections at `apns-priority` 5.** Every Live Activity push was priority 10. This deploy runs
  `LIVE_ACTIVITY_CORRECTION_INTERVAL_MS=20000` against a 15s poll, i.e. a correction about every
  30s -- hundreds of high-priority pushes per device per print against the on-device budget above.
  Routine corrections now go at 5 (Apple's guidance for updates that aren't time-sensitive);
  start, pause, resume and end stay at 10.
- **Token removal only for a dead token.** Any 400 used to remove the token, but most 400s
  (`BadPriority`, `BadTopic`, `TopicDisallowed`, `InvalidPushType`, ...) are about the request, so
  a single config or payload mistake could wipe every device's tokens. Now only 410, or 400 with
  `BadDeviceToken`/`DeviceTokenNotForTopic`.
- **Async route errors answer 500.** Express 4 doesn't catch a rejected async handler, and Node
  exits on the unhandled rejection, so one failed token-file write took the relay down.
- **Durable token files.** Writes are fsynced before the rename and the previous file is kept as
  `<file>.bak`; a corrupt file loads from the backup instead of starting empty.
- **Wakes only to environments with a push-to-start token.** Stale sandbox device tokens from
  development builds are still accepted by APNs, so they're never pruned, but they can't be
  running this print's Live Activity. Live data at the time: 9 device tokens woken, 3 needed.
- **Enrichment uses the poller's printer id**, so a printer re-added in Bambuddy under the same
  name no longer keeps hitting a stale cached id; and image downscaling resizes once and repeats
  only the JPEG encode.

## Enrichment (Bambuddy telemetry)

`bambuddyEnrichment.js`'s `enrichmentFromStatus(status)` maps a Bambuddy `/status` DTO onto
content-state fields, called through `index.js`'s `fetchEnrichment()` — a fail-open wrapper with
**two independent try/catch boundaries**, not one shared one:

1. Numeric telemetry (`status` fetch + `enrichmentFromStatus`) — failure here means "nothing to
   send, fall back to text-only fields."
2. `coverImage` fetch — failure here costs only that field.

(`liveSnapshot`, the camera frame, was a third; it's no longer sent — see Images below.)

These were originally one shared `try`/`catch`; confirmed live that a single camera-endpoint `503`
(Bambuddy's camera endpoints are meaningfully less reliable than its status endpoint) discarded an
otherwise-fully-successful enrichment entirely, sending `progress: 0`/`estimatedEndAt: null` for a
print that was actually well underway — froze the display until the next event happened to
succeed. Splitting the boundaries means an image-endpoint hiccup now costs exactly one field, never
the whole update.

**Field mapping** (all snake_case on the wire — confirmed against a real deploy, not the camelCase
an earlier version assumed):

| ContentState field | Bambuddy status field | Notes |
|---|---|---|
| `progress` | `status.progress / 100` | Exact, straight from Bambuddy. Falls back to `0` only when enrichment fails entirely; on an `end` event the poller's pre-transition `priorProgress` wins, since Bambuddy zeroes `progress` the instant `gcode_state` becomes `FAILED`. |
| `jobName` | `status.subtask_name` | |
| `currentLayer` | `status.layer_num` | |
| `totalLayers` | `status.total_layers` | |
| `nozzleTempC` | `Math.round(status.temperatures.nozzle)` | Swift side declares `Int?`; Bambuddy's raw values are fractional Doubles, and `JSONDecoder`'s default `Int` decoding does not truncate — it throws, silently failing the *entire* content-state struct (APNs still 200s regardless, since Apple never validates a payload against the app's actual Swift types). |
| `rightNozzleTempC` | `Math.round(status.temperatures.nozzle_2)` | Right/second nozzle on dual-nozzle printers (H2C, X2C) — confirmed live against a real H2C (Bambuddy printer id 1, "Vic H2C") that `temperatures.nozzle` and `temperatures.nozzle_2` are both present simultaneously as separate fields, not an array. `null` on single-nozzle printers (no `temperatures.nozzle_2` key at all); the widget only renders "L"/"R" chips when both `nozzleTempC` and `rightNozzleTempC` are non-nil, falling back to a single unlabeled chip otherwise — see NozzleCast's `PrintActivityWidget.swift`. |
| `bedTempC` | `Math.round(status.temperatures.bed)` | Same reasoning. |
| `estimatedEndAt` | `now + status.remaining_time minutes` (see below) | |
| `coverImage` | `GET /cover?token=...`, downscaled, cached per print | See Images below. |
| `liveSnapshot` | Always `null` | No longer sent; see Images below. |
| `stageDetail` | `status.stg_cur_name`, via `filterStageDetail(stageDetail, stateLabel)` | Bambuddy's own server-resolved name for its internal `stg_cur` stage (e.g. "Purifying the chamber air", "Heating chamber") — detail beyond the coarse Printing/Paused/Complete `stateLabel`. In particular this is what's actually happening during the window after a print reaches 100% but before `gcode_state` leaves RUNNING to run post-print chamber purification, which is otherwise invisible from `progress`/`stateLabel` alone. `filterStageDetail` suppresses it when it would just echo `stateLabel` (most commonly stage 0's "Printing" while `stateLabel` is already "Printing") — see `bambuddyEnrichment.js`. |

### `remaining_time` units and trust

`status.remaining_time` is passed straight through by Bambuddy from the printer's raw MQTT
`mc_remaining_time` field, which is reported in **minutes, not seconds** — confirmed against
Bambuddy's own backend source (`bambu_mqtt.py: self.state.remaining_time =
int(data["mc_remaining_time"])`) and against NozzleCast's own app code, which already treats the
same field correctly (`etaMinutesRemaining`, multiplied by 60 before use). An earlier version of
this relay treated it as seconds — every poll-trigger `estimatedEndAt` was wrong by ~60x from when
the feature shipped until this was caught (a live relay-pushed ETA of ~5:33 vs. Bambuddy's own
dashboard showing ~6:45 for the same in-progress print; `remaining_time` was 68, and `now + 68 min`
matches the dashboard while `now + 68 sec` matches the wrong figure). Fixed: `estimatedEndAt = now
+ remainingTimeMinutes * 60 * 1000`.

A near-zero `remaining_time` is only trusted (i.e. not just discarded as an implausible
placeholder) when progress is also ≥ 95% (`NEAR_COMPLETION_PROGRESS`) — confirmed live that a
specific test G-code file reported `remaining_time: 3` (minutes) both right at print start and
again at 62% progress, clearly a stale/placeholder figure rather than a real estimate for that
file specifically (a different, real print completed with `estimatedEndAt` working correctly the
whole way through, so this isn't systemic). `MIN_TRUSTED_REMAINING_TIME_MINUTES = 0.5` is the
floor below which a reading needs that near-completion progress to be trusted at all — the same
30-second-equivalent floor as before the units fix, just now correctly expressed in the field's
real unit. One known consequence of the units fix: the specific pathological test file above (a
raw value of 3) now clears the 0.5-minute floor immediately and would show a perpetually-
3-minutes-away estimate instead of `null` if it recurs — not yet re-tested, and no stuck-value
heuristic has been added to catch it (deliberately — a legitimately slowly-decrementing minutes
value can look flat over a single 15-30s poll window, so a naive "flat for N ticks" check would
misfire on normal data).

### Images (`coverImage`)

NozzleCast's Live Activity shows the cover only, never the camera frame, so `liveSnapshot` is
always sent `null` (the key stays for older app builds that decode it). The app shows a sharp copy
of the cover that it fetches itself from `GET /cover` and keeps in its App Group; `coverImage` in
the content-state is the fallback for when that copy isn't there yet (e.g. a push-to-start before
the app has woken), so it has to look as good as a few kilobytes allow.

`coverImage` goes through `printerCover.js`, the same source as the `GET /cover` API (see README,
"Cover image API"): Bambuddy's `/cover`, and when that has nothing, the job's 3MF read straight off
the printer over FTPS for a printer listed in `PRINTER_ACCESS_CODES`. Bambuddy finds no cover for an
HTTPS-dispatched print (it reads the Bambu Cloud S3 download link as internal storage and skips the lookup) or
for a job name with a `/` (stored by the printer as `2f`) -- maziggy/bambuddy#3382, closed as out
of scope -- so this is the only way those prints get one. The rest of this section describes the
Bambuddy side.

Bambuddy: `GET /{id}/cover` (plate-preview render, static per job) is Bearer-authenticated with
the API key like every other read (#23 -- Bambuddy moved it from the camera stream token to
`printers:read`). `coverImage` is fetched once per print and cached on `activityTokenStore`'s
per-printer record (checked before ever re-fetching).

**A missing cover is given up on after 3 attempts per print** (`coverImageCache.js`,
counted in the record's `coverImageFailures`, reset by `startPrint()`). Bambuddy answers `/cover`
with a 404 for a job it has no cached render for, and nothing about that changes mid-print --
retrying cost a request and a decode on every update. More than one attempt because a render can
be briefly missing right at print start. A render that won't fit the byte budget counts as a
failed attempt too.

**Hard budget constraint**: ActivityKit's real budget for the whole serialized content-state is
close to 4KB, and a `Data` field costs ~33% more once base64-encoded. Going over doesn't fail
gracefully — the system **ends the Live Activity outright** rather than dropping just that update.
`imageDownscale.js`'s `downscaleCover` keeps the cover inside a fixed byte cap, matching the app's
own fallback downscale (`CoverImageProcessing` in NozzleCastShared):

| Field | maxDimension | maxBytes |
|---|---|---|
| `coverImage` | 96px | 2200 |

Algorithm: trim the transparent margin (a real 512x512 render's model spanned only 184x215) →
resize to fit `maxDimension`, never enlarging, at a render scale of 1 → flatten the transparency
onto a backdrop picked from the model's average luminance (a light model on `#1f2329`, a dark one
on `#c4c9d1`; a single fixed colour always hid some filament — black swallowed dark models, mid-grey
grey ones) → encode **WebP** (about 40% of JPEG's size here, so ~2.7x the pixels; ImageIO decodes
it) at quality 0.95 → while over `maxBytes` and quality > 0.1, reduce quality by 0.05 and re-encode
(#24 -- starting at 0.5 left most of the budget unused) → if still over budget at the quality
floor, omit the image for that update entirely rather than exceeding the cap. NozzleCast fills its
cover tile with the image's corner colour, so either backdrop blends in. Verified `sharp` actually works at
runtime inside the real `node:20-alpine` (musl) Docker build, not just `npm install` succeeding.
The 2200-byte cap was the camera frame's 1300 plus the old cover's 1000, less a margin, so the
worst case stays where it was measured before: 3389 bytes total with both old images at their caps
and a real ~54-char `jobName`, comfortably under budget.

## Payload shapes

All three payload builders live in `payload.js`.

**Push-to-start** (`aps.event: "start"`):
```json
{
  "aps": {
    "timestamp": "<unix seconds>",
    "event": "start",
    "content-state": { /* see below */ },
    "attributes-type": "PrintActivityAttributes",
    "attributes": { "printerID": "<normalizedID>", "printerName": "<parsed name>" },
    "alert": { "title": "Print Started", "body": "<printerName> is printing" }
  }
}
```

The full push-to-start payload is logged verbatim (`Push-to-start payload for printer "<name>": <json>`)
before sending, with `coverImage`/`liveSnapshot` replaced by a `<base64, N chars>` marker to keep
log lines readable — see `redactImagesForLogging` in `index.js`. This exists specifically because
APNs does not validate `attributes-type` (or `attributes`) at all: a mismatch against the app's
actual Swift type is accepted (200) and silently dropped on-device with zero relay-visible signal.
Logging the exact bytes sent is the only way to catch a future mismatch here by inspection instead
of by trial and error.

`attributes-type` is the **bare** struct name, never module-qualified, even though
`PrintActivityAttributes` lives in the app's `NozzleCastShared` package rather than in the app's
own module. Apple's own documented example uses `"AdventureAttributes"` for a type that likewise
isn't in a module of that name. Between 2026-09-04 and 2026-09-06 this was changed to
`"NozzleCastShared.PrintActivityAttributes"` on the theory that ActivityKit resolves a
fully-qualified type name; that was a hypothesis, was never verified on a device, and push-to-start
kept failing after it shipped. Reverted 2026-09-06.

**Activity update/end** (`aps.event: "update" | "end"`, no `attributes-type`/`attributes`/`alert` —
those are only meaningful when creating an activity):
```json
{
  "aps": {
    "timestamp": "<unix seconds>",
    "event": "update | end",
    "content-state": { /* see below */ },
    "dismissal-date": "<unix seconds, present only on \"end\">"
  }
}
```

**content-state** (identical shape for all three event types):
```json
{
  "progress": 0,
  "stateLabel": "Printing",
  "jobName": null,
  "startedAt": "<Apple reference-date seconds>",
  "estimatedEndAt": null,
  "currentLayer": null,
  "totalLayers": null,
  "nozzleTempC": null,
  "rightNozzleTempC": null,
  "bedTempC": null,
  "coverImage": null,
  "liveSnapshot": null,
  "issueSeverity": null,
  "issueCount": null,
  "stageDetail": null
}
```

**Background wake** (plain `content-available`, sent as `pushType: 'background'` to the bundle ID
directly rather than the `.push-type.liveactivity` topic):
```json
{ "aps": { "content-available": 1 } }
```

This one push type also needs a different `apns-priority`: APNs requires **5** for
`apns-push-type: background` and rejects priority 10 outright with a 400 `BadPriority` — it does
not merely downgrade it. `ApnsClient.priorityFor(pushType)` picks 5 for `background` and 10 for
everything else. Before 2026-09-06 the header was hardcoded to `'10'` for every send, which meant
every background wake was rejected; that stayed invisible for as long as `device-tokens.json` was
empty (see "/register-device never called at all" above) because no wake was ever actually
attempted.

### Date encoding — two different conventions, deliberately

- **`content-state`'s `startedAt`/`estimatedEndAt`**: Swift's *default* (uncustomized) `Codable`
  conformance for `Date`, which ActivityKit always uses regardless of what strategy the app's own
  decoders use elsewhere — a raw number via `timeIntervalSinceReferenceDate` (seconds since
  **2001-01-01**), not `timeIntervalSince1970` (Unix epoch) and not a string. An earlier version
  sent ISO8601 strings (type mismatch → silent decode failure, activity never created, zero error
  surfaced anywhere since APNs still 200s); the next attempt sent Unix-epoch seconds on the
  (still-wrong) assumption that `.deferredToDate` meant Unix time — a valid number, so it decoded
  without error, but produced a `Date` ~55 years off from reality. Fixed:
  `toAppleReferenceTimestamp()` subtracts the fixed 978307200-second offset.
- **`aps.timestamp` and `aps.dismissal-date`**: plain Unix epoch seconds. These are top-level `aps`
  keys read directly by APNs/the system, **not** Codable-decoded by the app's Swift struct, so
  running them through `toAppleReferenceTimestamp()` would repeat the same class of mistake, just
  inverted.

`dismissal-date` (end events only) tells the system to remove the ended activity from the Lock
Screen 5 minutes after the push, rather than Apple's ~4-hour default — a fallback for when the app
never reopens; NozzleCast also has its own local dismissal path that clears an ended activity
within ~30s on foreground regardless of this value.

## Error handling

- **APNs auth misconfiguration**: on startup, one lightweight APNs auth check per environment
  (sandbox and production each have their own key — see Configuration) so a bad deploy fails
  loudly in logs immediately rather than silently dropping every future push. Best-effort: never
  blocks startup on a hang (10s race against a timeout) or a network error (DNS not yet resolvable
  in a fresh container); only a definitive 403 (`BadEnvironmentKeyInToken` or similar) exits the
  process.
- **Per-token send failure**, for all three token stores: `400`/`410`
  (`BadDeviceToken`/`Unregistered`/etc.) removes/clears that entry; any other error (`500`,
  timeout, network) logs and leaves the token in place — the next trigger retries naturally, no
  dead-letter queue.
- **Single printer's Bambuddy fetch failure**: logged, that printer's tick is
  skipped — does not affect other printers or crash the poll loop. The same now holds for *any*
  error while polling one printer (a malformed status, a callback that throws, e.g. a failed disk
  write) — each printer is isolated, and a tick can no longer reject unhandled, which crashed the
  process.
- **Timeouts everywhere**: Bambuddy requests abort after 10s, APNs requests after 15s. Neither had
  one, so a single stalled camera fetch or APNs stream held the whole poll loop open.
- **APNs connections are long-lived**: one HTTP/2 session per APNs host, reused across pushes (as
  Apple asks), dropped and reopened after an error, timeout or GOAWAY.
- **No registered activity token for an update/end event**: not an error — logged and retries the
  background wake once it's due (see above), rather than a bare skip. Fewer tokens than devices that
  accepted the push-to-start also gets a wake retry, alongside the update to the devices that did
  register.
- **A dead activity token drops only that device.** A 400/410 removes that one token from the
  printer's list; every other device watching the same print keeps receiving updates.
- **A 2xx from APNs is acceptance, not application.** Nothing the relay can observe distinguishes
  a push the device applied from one it silently discarded. There are (at least) two independent
  ways to get a genuine 200 for a push that changes nothing on screen:
  1. **`liveactivitiesd` declined it on budget** — see that section above. Invisible to APNs.
  2. **The activity had already ended.** Its token keeps returning 200 for the whole dismissal
     window (up to 30 minutes), so the relay logs a clean success for every update while a frozen
     activity sits on the Lock Screen looking merely stale. This is what NozzleCast #15 turned out
     to be: the app's own `PrintLiveActivityManager.sync()` ended activities the relay had just
     created, and the relay's logs said delivery was working the entire time — because, by every
     signal available to it, delivery *was* working.

  Success log lines therefore say "accepted by APNs", never "sent", and carry the `apns-id` so a
  specific push can be matched against Apple's own delivery record. **If a Live Activity stops
  updating while these lines keep appearing, the relay has already done its job — look on-device.**

## Broadcast channels (iOS 18+)

**Why.** A per-activity token reaches the relay only if the app runs after push-to-start and
calls `/register-activity`. iOS doesn't guarantee that run: Low Power Mode turns off background
refresh, and a force-quit app gets no background pushes. Confirmed live 2026-10-18 on a Sam P1S
print. Two devices accepted the push-to-start, but only one registered, despite all six wake
retries. The other device's Live Activity showed "Waiting for heatbed temperature" at 0% for the
whole print.

**How** (`LIVE_ACTIVITY_CHANNELS=true`, `src/liveActivityChannels.js`):

1. **Print start.** Create one channel per APNs environment that has a push-to-start token.
   - Hosts: `api-manage-broadcast[.sandbox].push.apple.com`, ports 2196 (production) and 2195
     (sandbox).
   - Settings: `message-storage-policy` 0, which Apple pairs with the higher publishing budget
     and recommends for frequent updates.
   - The ids are stored on the print's `activity-tokens.json` entry (`channels`), so a restart
     mid-print keeps publishing to the channels the devices already subscribed to.
2. **Push-to-start.** It carries `aps["input-push-channel"]` for that token's environment. iOS
   subscribes the new activity to the channel and never issues a per-activity token for it, so
   the wake retry doesn't wait for one: `WakeRetryPolicy` expects only the token-mode devices.
3. **Updates, corrections and end.** Each is published once per channel:
   - Endpoint: `POST /4/broadcasts/apps/<bundle>` on `api-broadcast[.sandbox].push.apple.com`.
   - Headers: `apns-channel-id`; `apns-expiration: 0`, which no-storage channels require.
   - Priority: the same as token pushes (5 for corrections).
   - Any registered per-activity tokens still get their own push alongside the broadcast. These
     come from token-mode devices and app-started activities.
   - After the end, the channels are marked ended (`channelsEnded`), so nothing else is sent on
     them.
4. **Deletion.**
   - A print's channels are deleted when that printer's next print starts, after the new
     push-to-start has gone out. So at most one set per printer exists, far under Apple's limit
     of 10,000 per environment.
   - At startup, any channel APNs lists that no entry references is deleted as an orphan.
5. **Foreground starts.** `GET /channel/:printerID` returns the active channels, so an activity
   the app starts itself can use `pushType: .channel(id)`. It returns 404 when there are none, and
   the app then falls back to `.token`.

**Why per print, not per printer.** Channels and activities have independent lifecycles. An
ended activity still inside its dismissal window, if it were subscribed to a reused channel,
would receive the next print's updates.

**Fallback.** Channel creation failing for an environment covers several cases: Broadcast not
enabled for the App ID, APNs unreachable, or the limit reached. In each case, that environment's
devices get the plain token-mode push-to-start for this print, and everything works exactly as
it did before channels.

**No per-device feedback.** A broadcast's 200 means APNs accepted it for the channel. It says
nothing about any one device, and there are no dead tokens to prune. Delivery per channel is
visible in Apple's Push Notifications Console (production only).

## Alert forwarding, feed & muting (`src/alertForwarder.js`)

When Bambuddy's Webhook provider posts to `POST /bambuddy/alerts`:
- `webhookSeenAt` is recorded and persisted in `alerts.json`, causing `GET /alerts/status` to report
  `active: true`. NozzleCast checks this status and disables ntfy/Firebase alert subscriptions only
  after the relay proves active.
- If `body.image` (base64) is included, `AlertForwarder` decodes it, resizes within `1280px` at JPEG
  quality `72` (`mozjpeg: true`), and stores it atomically in `DATA_DIR/alert-photos/<uuid>.jpg`
  (or in-memory with a 6h TTL when `photoDir` is unset).
- Every alert is recorded in `alert-feed.json` (max `200` items, `7` days TTL) for `GET /alerts`.
- When forwarding over APNs (unless disabled) or UnifiedPush, any device whose exact `(title, body)`
  rule (or truncated `1500`-char body) appears in `alerts.json`'s `mutes[token]` is skipped before
  dispatch. Time-sensitive events (`print_failed`, `printer_error`, `ai_failure_detection`,
  `plate_not_empty`, `printer_offline`) set `interruption-level: time-sensitive` on APNs and
  `timeSensitive: true` on UnifiedPush / `/alerts`. `print_paused` (Bambuddy 1.4.1: a planned or manual pause,
  previously raised as `printer_error`) is deliberately not in that set.
- Every 5 minutes (`CATCH_UP_INTERVAL_MS`), `AlertForwarder` queries Bambuddy's notification logs
  (requires `notifications:read`) to replay any failed deliveries to the learned webhook provider
  while the relay was offline (without photos, since Bambuddy logs do not retain image payloads).

## UnifiedPush (Android, `src/unifiedPushStore.js`, `src/unifiedPushClient.js`, `src/webPushCrypto.js`)

Android clients register HTTP/HTTPS distributor endpoints keyed by `deviceKey` in
`unifiedpush-devices.json` (`POST`/`DELETE /unifiedpush/register`). When a device supplies valid
RFC 8291 keys (`p256dh` P-256 uncompressed point + `auth` 16-byte secret, base64url), outbound
pushes are end-to-end encrypted using RFC 8291 + RFC 8188 (`Content-Encoding: aes128gcm`,
`Content-Type: application/octet-stream`); devices without keys continue to receive plaintext JSON
for backward compatibility. Both Bambuddy alerts and poller lifecycle transitions (`print_update`,
`print_end`) fan out to registered UnifiedPush endpoints even when `APNS_*` keys are completely
unset. Any `404` or `410` distributor response automatically prunes that `deviceKey`.

## Persistent printer & archive covers (`src/printerCover.js`, `src/archiveCovers.js`, `src/coverRender.js`)

- `GET /cover/:printerID` resolves printers by Bambuddy name (normalized via `parsing.js`) or serial,
  prefers Bambuddy's `/cover`, and falls back to implicit FTPS (port 990) via `PRINTER_ACCESS_CODES`
  for HTTPS-dispatched prints or `/` job names (mapped to `2f` / `_`). Each printer's latest render
  is cached on disk under `DATA_DIR/printer-covers/` so restarts don't wake sleeping printers.
- `ArchiveCoverService` captures a `256×256` contrast-backed JPEG (`DATA_DIR/archive-covers/<id>.jpg`,
  pruned past `3000` files) as prints run, and backfills older Bambuddy archives without thumbnails
  from the printer's FTPS storage only when plate timing matches within `10%` and no newer print
  overwrote the file.

## Configuration

| Var | Purpose |
|---|---|
| `RELAY_AUTH_SECRET` | Bearer secret required on registration, alert, UnifiedPush, and cover endpoints |
| `APNS_KEY_PATH` / `APNS_KEY_ID` | Optional (all-or-none APNs group): mounted **production** `.p8` auth key path/ID |
| `APNS_SANDBOX_KEY_PATH` / `APNS_SANDBOX_KEY_ID` | Optional (all-or-none APNs group): mounted **sandbox/development** `.p8` auth key path/ID |
| `APNS_TEAM_ID` | Optional (all-or-none APNs group): Apple Developer Team ID shared by both keys |
| `APNS_BUNDLE_ID` | Optional (all-or-none APNs group): NozzleCast's bundle ID (`.push-type.liveactivity` appended for Live Activity topic; bare bundle ID for background wakes) |
| `BAMBUDDY_URL` | Base URL of the Bambuddy instance |
| `BAMBUDDY_API_KEY` | Bambuddy API key — recommend a dedicated, read-only key (`notifications:read` needed for missed-alert log catch-up) |
| `BAMBUDDY_POLL_INTERVAL_MS` | Default `15000` — how often Bambuddy is polled for `gcode_state` transitions |
| `LIVE_ACTIVITY_CORRECTION_INTERVAL_MS` | Default `600000` (10 min); set shorter (e.g. `60000`) for short prints or frequent corrections |
| `LIVE_ACTIVITY_CHANNELS` | Default off; `true` enables iOS 18+ broadcast channels — see "Broadcast channels" above |
| `PRINTER_ACCESS_CODES` | Optional `<serial or name>:<LAN access code>` pairs for implicit FTPS cover extraction |
| `COVER_API_KEY` | Optional read-only key accepted by `GET /cover/:printerID` and `GET /cover/archive/:archiveId` |
| `DATA_DIR` | Default `/data` |
| `PORT` | Default `3000` |

**Compose gotcha**: `docker-compose.yml`'s `environment:` block only forwards vars explicitly
listed in it — `BAMBUDDY_POLL_INTERVAL_MS`/`LIVE_ACTIVITY_CORRECTION_INTERVAL_MS` being optional
with in-code defaults doesn't mean setting them in `.env` alone works; they were silently ignored
by Compose until added to that block explicitly.

## Testing

358/358 tests passing (`npm test`, Node's built-in test runner). CI runs `npm test` on every PR via
`.github/workflows/ci.yml`, and `.github/workflows/docker-publish.yml` publishes multi-arch container
images to GHCR on GitHub releases. Unit tests cover every pure module (title/state
classification, payload builders, UnifiedPush payloads, enrichment mapping, image downscaling, cover
rendering, archive cover backfill trust rules, JWT construction, debouncer/wake retry policies, all
JSON stores) plus HTTP-level tests (supertest) for every endpoint including auth rejection.
`bambuddyPoller.test.js` covers the polling loop itself via a fake `bambuddyClient` and injectable
`now()` (no real timers): baseline-only first observation, every transition type, resume correctly
distinguished from a fresh start, new-vs-stale HMS codes, correction timing, and
`priorIssueSeverity`/`priorProgress` correctly reflecting the tick *before* a `FAILED` transition.
No CI / no automated integration test against production APNs — disproportionate for a
single-operator relay. One manual end-to-end smoke test per major change against real devices/real
prints remains how essentially every bug in this document was actually found — the real
Live-Activity-appears-and-updates-on-lock-screen behavior can't be meaningfully mocked.

### Replaying a real print lifecycle for widget testing (`scripts/replay-run.js`)

Rather than waiting for an actual print to test a widget change, `scripts/replay-run.js` sends
live APNs push-to-start/update/end traffic reconstructed from real logged print lifecycles (see
`scripts/replayRuns.js`) — real timestamps/progress/state transitions, synthetic-but-plausible
temps/layers (the relay's own logs never recorded full content-state, only progress and state
transitions). Uses a synthetic `printerID` (`test-replay-<run>`) that never collides with a real
Bambuddy printer, so it's safe to run alongside a real print on another printer. Run inside the
relay container so it shares the live `DATA_DIR`/env — it reads `tokens.json` directly to know
who to push-to-start, and polls `activity-tokens.json` to discover the per-activity token the app
registers via `/register-activity` (the live relay's own HTTP server handles that POST for real;
the script only reads the file, never touches the server):

```bash
docker compose exec nozzlecast-relay node scripts/replay-run.js --run sam-p1s-finish
docker compose exec nozzlecast-relay node scripts/replay-run.js --list
```

**This creates a real, visible Live Activity on every registered device** — not a mock, and it
sends the same background-wake push (retried every 15s while waiting, mirroring the real relay's
own correction-tick retry) that production does, so it behaves identically whether or not
NozzleCast is already foregrounded when the push-to-start lands. An earlier version of this
script forgot the wake push entirely — confirmed live: push-to-start rendered but every
subsequent update was skipped for the whole run, because nothing ever nudged the app into
observing the new activity and calling `/register-activity`.

**Running a replay alongside a real active print stacks the two Live Activities** — iOS groups
multiple simultaneous Live Activities into one collapsed stack on the Lock Screen/Dynamic Island
rather than showing them full-size side by side. Confirmed live: a replay run alongside a real
H2C print landed in the same stack, and only the top card was visible without expanding it.
Long-press (or swipe) the stack to cycle through and see the test activity on its own, or run a
replay when no real print is active for an unobstructed view.

Four runs
ship today: `sam-p1s-finish` (full happy-path RUNNING → FINISH climb to completion) and
`sam-p1s-paused-stopped` (RUNNING → PAUSE → FAILED-with-no-HMS-issue, exercising the "Paused" and
"Stopped" labels), both reconstructed from relay logs with synthesized (plausible, not verbatim)
layer/temp data, plus `sam-p1s-realistic-nonlinear-layers` and `vic-h2c-realistic-full-completion`
— each recorded live by polling Bambuddy's own status endpoint directly, so their
progress/layer/remaining-time values are genuinely verbatim, including the real, non-linear
relationship between progress% and layer count caused by the printer's own start
routine/calibration counting toward progress% before per-layer printing begins (see
`replayRuns.js`'s own comments). `replayRuns.test.js` sanity-checks the run data itself (ordering,
progress range) but there's no meaningful way to unit test the script's live-APNs behavior — same
reasoning as every other real-device-only path in this document.

## Optional printer control bridge (`src/printerControl.js`, `control-sidecar/`)

**Experimental and unofficial.** On current Bambu firmware with Authorization Control enabled,
unsigned local MQTT writes from Bambuddy fail unless Developer LAN mode is turned on (which
disconnects Bambu Cloud / Bambu Handy). When `CONTROL_BRIDGE_URL` and `CONTROL_BRIDGE_SECRET` are
configured (all-or-none), the relay exposes:

- `GET /control/status` — calls the bridge's `GET /printers` (cached briefly for 30s), matches
  returned serial numbers against Bambuddy's printer list, and reports `{ enabled, reachable, actions, printers }`.
  Unreachable bridges fail closed to `{ enabled: true, reachable: false, actions: [], printers: [] }`.
- `POST /control/:printerID/:action` (`pause | resume | stop`) — resolves `:printerID` (normalized
  name or serial) via Bambuddy to its `serial_number`, forwards `POST /printers/:serial/:action`
  to the sidecar, and preserves `400`/`404`/`409`/`502`/`504` status codes. Authentication runs
  before the rate limiter, so unauthenticated traffic cannot use up the limit.

The sidecar wraps [bambu-headless](https://github.com/danielyaa5/bambu-headless) (AGPL v3, not
affiliated with Bambu Lab), which loads Bambu's own `libbambu_networking.so` and replays the
signed task-control commands Bambu Studio sends. Decisions worth knowing:

- **Separate x86-64 host.** Bambu ships the plugin only for Linux x86-64, so the sidecar is its own
  container; the relay (which may run on ARM) only speaks HTTP to it. The image holds no Bambu
  binaries or credentials: Studio's extracted files, the plugin and the signed-in Studio config
  (`BambuStudio.conf`, `BambuNetworkEngine.conf`) are mounts.
- **Each printer needs its own LAN address.** bambu-headless does not discover addresses, so the
  sidecar's `PRINTERS=SERIAL=HOST,...` is both the allow-list and the address book. A printer not
  listed is `404`, and a malformed entry stops the sidecar from starting.
- **Pinned to a commit.** The image fetches `BAMBU_HEADLESS_REF` as a full 40-character SHA and
  refuses anything else. A branch would pull in whatever an outside repository pushed next, beside
  a Bambu login. Bumping it is a deliberate change after re-reading that project's diff.
- **Unconfirmed is not failed.** bambu-headless sends each control once and confirms it from
  telemetry. A timeout or an unconfirmed result after dispatch is reported as "may have been
  applied; check the printer" and is never retried. Timeouts nest: sidecar status 15s + control
  35s inside the relay's 52s, which must stay under the 55s the apps give a control request (the
  CLI's own limit is 95s, so a slow confirmation is reported as unknown, not as a failure).
- **Advertised actions are opt-in.** The apps show pause/resume/stop as soon as `/control/status`
  lists them for a reachable bridge, so the relay lists only `CONTROL_BRIDGE_ACTIONS` (default none).
  The POST route works regardless, so the operator can prove a command with `curl` before
  enabling the buttons.
- **Start is not supported**, only pause, resume and stop.
- **Not validated here.** bambu-headless's docs report physical pause, resume and cancel on a P1S
  (firmware 01.10.00.00, Studio 02.08.02.61, plugin 02.08.02.54). Nothing in this repo has been run
  against a real printer; the apps keep the controls hidden until that is proven.

## Known limitations / open items

- Running both trigger sources simultaneously isn't guarded against — fine since this deploy runs
  only one at a time.
- `DELETE /register`/`DELETE /register-device` aren't wired into NozzleCast (no sign-out concept
  yet) — dead tokens are pruned reactively via APNs error responses instead.
- A print starting while the app happens to already be foreground used to produce a duplicate
  Live Activity card (the app created one locally before this relay's push-to-start arrived, and
  `startPrint()` then dropped the local one's token). NozzleCast now waits 90s for the relay's
  activity before creating one itself when a relay is configured.
- The poller's own state is in memory: a relay restart mid-print re-baselines without a new
  push-to-start (by design), and relies on `onBaselineInactive` only for prints that ended while
  it was down.
- The `remaining_time`-stuck-at-a-low-value case (see above) has no detection/mitigation beyond the
  near-completion-progress floor; a print hitting that specific pathological data pattern again
  would show a perpetually-near estimate rather than `null` or a corrected value.
