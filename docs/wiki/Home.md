# nozzlecast-relay REST API Wiki

Welcome to the REST API reference for **nozzlecast-relay**, the self-hosted push, alert, and
cover-image companion service for [NozzleCast](https://github.com/hibikipr/NozzleCast) (iOS and
Android) and [Bambuddy](https://github.com/karliky/bambuddy).

## Endpoint Index

| Category | Endpoints | Auth | Details |
|---|---|---|---|
| **Health** | `GET /healthz` | None | [[Health API\|Health-API]] |
| **APNs & Broadcast Channels (iOS)** | `POST /register`, `DELETE /register`, `POST /register-device`, `DELETE /register-device`, `POST /register-activity`, `GET /channel/:printerID` | `RELAY_AUTH_SECRET` | [[APNs Registration and Channels API\|APNs-Registration-and-Channels-API]] |
| **UnifiedPush (Android)** | `POST /unifiedpush/register`, `DELETE /unifiedpush/register` + outbound push payloads | `RELAY_AUTH_SECRET` | [[UnifiedPush API\|UnifiedPush-API]] |
| **Alerts, Muting & Feed** | `POST /bambuddy/alerts`, `GET /alerts/status`, `GET /alerts`, `PUT /muted-alerts`, `GET /alert-photo/:id` | `RELAY_AUTH_SECRET` | [[Alerts API\|Alerts-API]] |
| **Covers & Archived Prints** | `GET /cover/:printerID`, `GET /cover/archive/:archiveId` | `RELAY_AUTH_SECRET` or `COVER_API_KEY` | [[Covers API\|Covers-API]] |

## Guides

- [[Authentication and Errors|Authentication-and-Errors]] — Bearer headers, URL `?key=` support for displays, and standard error payloads
- [[Configuration and Deployment|Configuration-and-Deployment]] — Environment variables, APNs-free mode, Docker Compose, and `scripts/replay-run.js`
