# Grow Kind API

## Overview

Grow Kind exposes a JSON REST API for authentication, Subjects, Tasks, study-session lifecycle, personal statistics and history, health checks, and the shared legacy statistics read endpoint.

## Base URL

- **Development:** The Vite frontend runs at `http://localhost:5173` and proxies `/api` requests to the Express server at `http://localhost:3000`. The backend can also be called directly at `http://localhost:3000`.
- **Production:** Use the origin serving the application, for example `http://localhost:3000` for a local production server. Express serves the built frontend and API from the same origin. No fixed public production hostname is configured; the deployed origin depends on the hosting environment.

The backend listens on port `3000` by default. Setting the `PORT` environment variable changes that port.

## Authentication

The authentication foundation provides email/password registration and login, a database-backed session, session inspection, and logout. Successful registration signs the learner in. Passwords require at least 12 characters and are limited to 1,024 UTF-8 bytes. Passwords are hashed with Argon2id. The API stores only SHA-256 hashes of opaque random session tokens.

Authentication requests use the same origin as the application. Every unsafe authentication request must include the exact configured `Origin`; missing or mismatched origins are rejected. Logout also requires the session-bound `X-CSRF-Token` returned by registration, login, or `GET /api/auth/session`. Session cookies are HttpOnly, SameSite=Lax, host-only, and Secure in production. Sessions expire after seven idle days or thirty absolute days, whichever comes first.

### `POST /api/auth/register`

Request body: `{ "email": "learner@example.com", "password": "at least twelve characters" }`. Email is trimmed and lowercased. Unknown fields are rejected.

Returns `201 Created`, sets the session cookie, and returns `{ "user": { "id", "email", "createdAt" }, "csrfToken": "..." }`. A duplicate email returns `409 REGISTRATION_UNAVAILABLE` without exposing database details. This response difference reveals that the email is already registered; this is an accepted initial registration trade-off. Invalid input returns `400 VALIDATION_ERROR`; invalid production configuration prevents server startup.

### `POST /api/auth/login`

Accepts the same request fields and returns the same user/CSRF response with `200 OK`, setting a new session cookie. Unknown, incorrect, and disabled-account credentials share `401 INVALID_CREDENTIALS`. Invalid input returns `400 VALIDATION_ERROR`.

### `GET /api/auth/session`

Returns `{ "authenticated": false, "user": null, "csrfToken": null }` when no valid session cookie is present. A valid session returns `{ "authenticated": true, "user": { "id", "email", "createdAt" }, "csrfToken": "..." }` and renews idle expiry without extending absolute expiry. Expired or revoked cookies are cleared.

### `POST /api/auth/logout`

Requires the configured `Origin`. A valid session also requires its `X-CSRF-Token`. Revokes the session, clears the matching cookie, and returns `204 No Content`. Repeating logout after the session has expired or been revoked remains safe.

Login is limited to 10 requests per IP and 5 per normalized-email/IP pair per 15 minutes. Registration is limited to 5 requests per IP per hour. Limits are process-local and reset when the server restarts; a multi-instance deployment would need shared rate-limit storage.

For production, set `NODE_ENV=production`, `GROW_KIND_PUBLIC_ORIGIN` to the exact public HTTPS origin (scheme and host, without a path), and `GROW_KIND_CSRF_SECRET` to a value generated from at least 32 cryptographically random bytes (base64url encoding is suitable). The server refuses to start in production mode if these settings are missing or invalid. `npm start` also refuses to start unless `NODE_ENV=production`; use `npm run dev` for local development. Development may use a process-local random CSRF secret, which invalidates CSRF tokens after restart. Do not enable broad proxy trust or derive the allowed origin from request headers. Subjects, Tasks, study-session lifecycle, personal statistics, and history routes require an authenticated session and are scoped to that user's records; unsafe methods additionally require the exact configured Origin and session-bound CSRF token. Ownerless legacy records are excluded from personal resources. `GET /api/stats` remains public and shared, and is not the personal statistics endpoint. `POST /api/sessions` is retired in all modes and returns `410 ENDPOINT_RETIRED`. The Phase 5 schema migration is prepared but has not been applied. Before enabling owned writes in a deployment, operators must stop and verify removal of every pre-ownership application instance; see the deployment gate in [ARCHITECTURE.md](ARCHITECTURE.md).

## Endpoints

### `GET /api/health`

Reports that the API route is responding. This check does not verify that the JSON statistics file or PostgreSQL database is available.

**Parameters:** None.

**Success — `200 OK`:**

```json
{
  "status": "ok"
}
```

### `GET /api/stats`

Returns the overall completed-session total and the total for a requested date.

**Query parameters:**

| Name | Required | Description |
| --- | --- | --- |
| `date` | No | Date whose daily total is returned as `todaySessions`, in the exact `YYYY-MM-DD` format. If omitted, the current UTC date is used. |

The date must be a real calendar date. For example, `2026-02-30` is invalid.

**Success — `200 OK`:**

Request: `GET /api/stats?date=2026-12-17`

```json
{
  "totalSessions": 12,
  "todaySessions": 3
}
```

`totalSessions` is the overall count. `todaySessions` is the count for the requested date (or current UTC date when no date is supplied). A date with no recorded sessions returns `0`.

This compatibility endpoint is public and shared; it is not a personal statistics view.

**Errors:**

- `400 Bad Request` when a supplied `date` is malformed or impossible. Omitting `date` is valid and uses the current UTC date:

  ```json
  { "error": "Date must use YYYY-MM-DD format." }
  ```
- `500 Internal Server Error` if stored session totals cannot be read or parsed:

  ```json
  { "error": "Could not read session totals." }
  ```
- `503 Service Unavailable` if `GROW_KIND_STATISTICS_SOURCE=postgres` is enabled but the baseline or PostgreSQL storage is unavailable.

### `POST /api/sessions`

This legacy write endpoint is retired in all configurations. It never modifies the shared JSON aggregate and returns `410 Gone` with code `ENDPOINT_RETIRED`:

```json
{
  "error": "This endpoint is retired. PostgreSQL-backed study sessions are the supported completion source.",
  "code": "ENDPOINT_RETIRED"
}
```

Clients must record new completions through the authenticated study-session lifecycle API. Do not dual-write a completion.

## Study-session lifecycle API

These endpoints create and update individual study-session records in PostgreSQL through Prisma. They do not track breaks. All routes in this family require an authenticated session, and reads and mutations are scoped to that authenticated user. Ownerless legacy sessions are excluded. Unsafe requests also require the exact configured Origin and session-bound CSRF token. The Phase 5 ownership migration is prepared but has not been applied. Once applied, its partial indexes enforce at most one unfinished session per authenticated user while retaining a separate constraint for ownerless legacy sessions.

Session IDs and checkpoint operation IDs must be UUIDs. Mutations use the current `version` as an optimistic concurrency check. The backend returns server-generated timestamps and calculates active duration from the persisted active segment. Clients must not submit duration totals or authoritative timestamps.

### `POST /api/study-sessions`

Starts a session. Generate `id` once and reuse it if the start request must be retried. `plannedDurationSeconds` is the immutable duration snapshot for this attempt and must be an integer from 60 through 10,800 seconds (1–180 minutes).

```json
{
  "id": "11111111-1111-4111-8111-111111111111",
  "plannedDurationSeconds": 1500,
  "subjectId": "22222222-2222-4222-8222-222222222222",
  "taskId": "33333333-3333-4333-8333-333333333333"
}
```

`subjectId` and `taskId` are optional. A session may be unassociated, associated with a subject, or associated with a task and its subject. `taskId` requires `subjectId`; both values must identify existing records, and the task must belong to that subject. The server reads subject names and task titles from PostgreSQL and stores them with the session as `subjectNameAtStart` and `taskTitleAtStart` snapshots. Client-supplied names and titles are not used. Invalid or mismatched associations return `400`; missing records return `404`.

**New session — `201 Created`:**

```json
{
  "replayed": false,
  "session": {
    "id": "11111111-1111-4111-8111-111111111111",
    "status": "IN_PROGRESS",
    "plannedDurationSeconds": 1500,
    "actualDurationSeconds": 0,
    "activeDurationRemainderMilliseconds": 0,
    "actualDurationMilliseconds": 0,
    "activeSegmentStartedAt": "2026-12-17T10:00:00.000Z",
    "startedAt": "2026-12-17T10:00:00.000Z",
    "endedAt": null,
    "completedOn": null,
    "version": 0,
    "checkpointSequence": 0,
    "subjectId": "22222222-2222-4222-8222-222222222222",
    "taskId": "33333333-3333-4333-8333-333333333333",
    "taskSubjectId": "22222222-2222-4222-8222-222222222222",
    "subjectNameAtStart": "Biology",
    "taskTitleAtStart": "Read chapter"
  }
}
```

Retrying the same ID with the same planned duration and association IDs returns `200 OK` and the existing session with `replayed: true`. Reusing the ID with a different duration or association returns `409 Conflict`; the original session and snapshots are not changed. Starting while another session is unfinished also returns `409 Conflict`.

### `GET /api/study-sessions/current`

Returns the authenticated user's unfinished session, including a paused session, or `null` when there is none. Ownerless legacy sessions and other users' sessions are not returned.

```json
{ "session": null }
```

The session object uses the fields shown in the start response, including association IDs and snapshots. Existing unassociated sessions return `null` for those fields. `activeSegmentStartedAt` is `null` while paused. On recovery, the client must offer a choice; the API does not resume a session automatically.

### `POST /api/study-sessions/{id}/pause`

Pauses the running session and persists the active segment through the server's transaction timestamp.

```json
{ "expectedVersion": 3 }
```

Returns `200 OK` with `{ "session": { ... }, "replayed": false }`. An already-paused session returns its current representation without adding time. Only an `IN_PROGRESS` session can be paused.

### `POST /api/study-sessions/{id}/resume`

Resumes the same paused session. After browser interruption, set `recover` to `true`; this discards the unknown interval since the last persisted checkpoint and starts a new active segment at server time. Do not set it for a session that is already running in the current browser.

```json
{ "expectedVersion": 4, "recover": false }
```

`recover` is optional and defaults to `false`. Returns `200 OK` with the updated session. Stale versions or invalid transitions return `409 Conflict`.

### `POST /api/study-sessions/{id}/checkpoints`

Persists an active-time checkpoint. Send a new operation UUID for each checkpoint; reuse that exact UUID, sequence, and version when retrying the same operation.

```json
{
  "operationId": "22222222-2222-4222-8222-222222222222",
  "expectedSequence": 1,
  "expectedVersion": 4
}
```

The backend calculates elapsed milliseconds from the stored segment marker using database time, preserves fractional milliseconds, advances the sequence and version, and stores the receipt in the same transaction as the session update. A retry with a previously processed operation ID returns its receipt without adding the interval again, even if later checkpoints have been processed.

**Success — `200 OK`:**

```json
{
  "replayed": false,
  "checkpoint": {
    "operationId": "22222222-2222-4222-8222-222222222222",
    "sessionId": "11111111-1111-4111-8111-111111111111",
    "sequence": 1,
    "accruedMilliseconds": 15000,
    "checkpointAt": "2026-12-17T10:00:15.000Z",
    "resultingVersion": 5
  },
  "session": {
    "id": "11111111-1111-4111-8111-111111111111",
    "status": "IN_PROGRESS",
    "plannedDurationSeconds": 1500,
    "actualDurationSeconds": 15,
    "activeDurationRemainderMilliseconds": 0,
    "actualDurationMilliseconds": 15000,
    "activeSegmentStartedAt": "2026-12-17T10:00:15.000Z",
    "startedAt": "2026-12-17T10:00:00.000Z",
    "endedAt": null,
    "completedOn": null,
    "version": 5,
    "checkpointSequence": 1
  }
}
```

The session object contains the full session fields described above. A stale sequence or version returns `409 Conflict`; fetch the current session before creating a new checkpoint operation.

### `POST /api/study-sessions/{id}/complete`

Completes the existing session only after server-calculated active duration meets the stored plan. `completedOn` is the learner's browser-local calendar date; the backend validates it as a real `YYYY-MM-DD` date and stores it separately from the server timestamp `endedAt`.

```json
{
  "expectedVersion": 5,
  "completedOn": "2026-12-17"
}
```

Returns `200 OK` with `{ "session": { ... }, "replayed": false }`. Repeating a request for an already completed session returns its terminal state with `replayed: true`; it does not create another record or affect aggregate totals.

If the countdown reaches zero before the server confirms the planned duration, the API returns `409 Conflict` with `code: "DURATION_NOT_MET"`, the persisted `session`, and `remainingMilliseconds`. The record remains `IN_PROGRESS`; the client must not report it as completed or count it based on its local clock.

### `POST /api/study-sessions/{id}/abandon`

Abandons an unfinished session, for example when the learner resets or intentionally stops studying.

```json
{ "expectedVersion": 5, "discardUncheckpointed": false }
```

`discardUncheckpointed` defaults to `false`, so an intentional live stop includes the active segment through the server timestamp. Set it to `true` only when abandoning after interruption; this retains the last confirmed checkpoint and discards the unknown tail. Returns `200 OK` with the terminal session. Repeating abandonment returns the existing terminal state.

### Lifecycle API errors

All lifecycle errors use JSON with an `error` message and a machine-readable `code`. Validation errors return `400`; missing sessions return `404`; invalid transitions, active-session conflicts, and stale versions or sequences return `409`; database or transaction failures return `503`. Storage failures do not expose credentials, SQL, or stack traces and do not report uncommitted changes as successful. Offline session synchronization is not supported.

## Subjects and tasks API

Subject and task records are stored in PostgreSQL. These route families require an authenticated session and scope list, lookup, mutation, relationship validation, counts, and pagination queries to that user. Ownerless legacy records and other users' records are not exposed. Unsafe requests require the exact configured Origin and session-bound CSRF token. Subject names are trimmed and must contain 1–100 characters. Task titles are trimmed and must contain 1–200 characters. Task descriptions may be `null` or trimmed text up to 5,000 characters. Longer values are rejected with `400 VALIDATION_ERROR`; they are never truncated. Errors use `{ "error": "...", "code": "..." }`; missing records return `404`, conflicts return `409`, and storage failures return `503`.

### Subjects

| Method | Endpoint | Behavior |
|---|---|---|
| `GET` | `/api/subjects` | Returns `{ "items": [...] }`, ordered by name and ID. |
| `POST` | `/api/subjects` | Creates a subject from `{ "name": "Biology" }`; returns `201` and `{ "subject": {...} }`. |
| `GET` | `/api/subjects/{id}` | Returns `{ "subject": {...} }`. |
| `PATCH` | `/api/subjects/{id}` | Renames a subject using `{ "name": "Life Science" }`. |
| `DELETE` | `/api/subjects/{id}` | Deletes a subject only when no tasks reference it; otherwise returns `409` with `SUBJECT_HAS_TASKS`. |

### Tasks

| Method | Endpoint | Behavior |
|---|---|---|
| `GET` | `/api/tasks` | Returns a filtered, cursor-paginated task list. |
| `GET` | `/api/subjects/{subjectId}/tasks` | Returns the task list restricted to that subject. |
| `POST` | `/api/subjects/{subjectId}/tasks` | Creates a task under the subject; returns `201` and `{ "task": {...} }`. |
| `GET` | `/api/tasks/{id}` | Returns `{ "task": {...} }`. |
| `PATCH` | `/api/tasks/{id}` | Updates supplied task fields. Set status to `COMPLETED` to complete the task. |
| `DELETE` | `/api/tasks/{id}` | Deletes a task while the database clears only its task reference from linked sessions; session subject references and snapshots remain. |

Task creation accepts `title` (required), `description`, `priority`, `status`, and `dueDate`. Description and due date may be `null`; due dates use a real `YYYY-MM-DD` calendar date. Status values are `TODO`, `IN_PROGRESS`, and `COMPLETED`; priority values are `LOW`, `MEDIUM`, and `HIGH`. Defaults are `TODO` and `MEDIUM`. The server sets `completedAt` when status changes to `COMPLETED` and clears it when status changes to an incomplete value. Clients cannot set snapshot or completion timestamp fields directly.

Task updates may include `title`, `description`, `priority`, `status`, `dueDate`, and `subjectId`. Reassigning a task after a study session references it returns `409` with `TASK_SUBJECT_LOCKED`. Task CRUD endpoints do not modify study-session associations. Session associations are supported by `POST /api/study-sessions`: clients may supply `subjectId`, or both `subjectId` and `taskId`; the server verifies that the task belongs to the supplied subject and stores trusted name/title snapshots. See the lifecycle start endpoint above.

`GET /api/tasks` and the subject-scoped list accept these query parameters:

| Name | Meaning |
|---|---|
| `subjectId` | Filter by subject UUID. |
| `status` | `TODO`, `IN_PROGRESS`, or `COMPLETED`. |
| `priority` | `LOW`, `MEDIUM`, or `HIGH`. |
| `dueFrom`, `dueTo` | Optional inclusive due-date bounds; either bound may be supplied alone. |
| `dueState` | `upcoming` or `overdue`; both exclude completed tasks. |
| `asOf` | Real `YYYY-MM-DD` date required with `dueState`. Upcoming means due on or after this date; overdue means due before it. |
| `limit` | Page size from `1` through `100`; defaults to `20`. |
| `cursor` | Signed cursor returned as `nextCursor` for the next page. |

Tasks are ordered by due date ascending, undated tasks last, then ID ascending. Cursors are HMAC-SHA256 signed, validated before their values are used, and bound to the normalized filters. Malformed, modified, or filter-mismatched cursors return `400` with `VALIDATION_ERROR`; they do not restart at the first page. The signing key is `GROW_KIND_HISTORY_CURSOR_SECRET` (at least 32 UTF-8 bytes), shared with study-history cursors. If unset, the process uses a cryptographically random in-memory key, so cursors may become invalid after restart and are not shared across server processes.

Subject deletion is restricted while tasks exist. Task deletion does not manually change study-session rows; the database referential action clears `taskId` and its composite subject-pair column while retaining the session’s independent `subjectId` and historical name/title snapshots.

## Study-session statistics and history

These read endpoints use PostgreSQL and are scoped to the authenticated user. They require the relevant database schema migrations to have been applied, but personal statistics do not require or include the shared legacy aggregate baseline. Ownerless sessions and sessions belonging to other users are excluded. Neither endpoint creates historical session records.

### `GET /api/study-sessions/statistics`

Optional `from` and `to` query parameters must be supplied together as valid `YYYY-MM-DD` dates, with `from` no later than `to`. The inclusive range may not exceed 367 calendar days. Without a range, `daily` is empty and overall totals are returned.

Request: `GET /api/study-sessions/statistics?from=2026-12-18&to=2026-12-18`

```json
{
  "totalSessions": 4,
  "todaySessions": 4,
  "historicalBaseline": null,
  "postgresCompletedSessions": 4,
  "actualStudyTimeMilliseconds": 5400000,
  "actualStudyTimeSource": "completed_postgresql_sessions_only",
  "daily": [
    { "date": "2026-12-18", "completedSessions": 4, "actualStudyTimeMilliseconds": 5400000 }
  ]
}
```

`totalSessions`, `postgresCompletedSessions`, daily counts, and actual study time include only completed PostgreSQL sessions owned by the authenticated user. The shared `LegacyStatisticsBaseline`, ownerless sessions, and other users' sessions are excluded. `historicalBaseline` is `null` for this personal endpoint. Actual study time retains millisecond remainders; abandoned and unfinished sessions are excluded. Invalid date ranges return `400`; unavailable database storage returns `503`.

### `GET /api/study-sessions/history`

Returns completed PostgreSQL session records only, ordered by `completedOn`, `endedAt`, and ID in descending order. Optional `from` and `to` use the same inclusive validation as statistics. `limit` defaults to `20` and must be from `1` through `100`. Pass the returned `nextCursor` as `cursor` to retrieve the next page, keeping the same date filters for every page.

Cursors contain the keyset position, authenticated owner ID, and normalized date filters, authenticated with HMAC-SHA256. The payload is encoded, not encrypted. The server verifies the signature with a timing-safe comparison before using its fields, then checks the cursor owner against the authenticated user. A cursor cannot be reused by another user. Modified, malformed, unsupported-version, owner-mismatched, or filter-mismatched cursors return `400 Bad Request` with code `VALIDATION_ERROR`; they do not restart pagination from the first page.

Configure `GROW_KIND_HISTORY_CURSOR_SECRET` with a secret containing at least 32 UTF-8 bytes. Keep the value private and use the same secret for all server processes that must accept one another's cursors. If it is unset, the process generates a cryptographically random in-memory key. With that fallback, cursors become invalid after a process restart and are not shared across processes.

```json
{
  "items": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "completedOn": "2026-12-18",
      "endedAt": "2026-12-18T11:00:00.000Z",
      "plannedDurationSeconds": 1500,
      "actualDurationSeconds": 1500,
      "actualDurationMilliseconds": 1500725,
      "subjectId": "22222222-2222-4222-8222-222222222222",
      "taskId": "33333333-3333-4333-8333-333333333333",
      "taskSubjectId": "22222222-2222-4222-8222-222222222222",
      "subjectNameAtStart": "Biology",
      "taskTitleAtStart": "Read chapter"
    }
  ],
  "nextCursor": null
}
```

History includes the session's subject/task IDs and the trusted `subjectNameAtStart` and `taskTitleAtStart` snapshots. These fields are `null` for sessions without the corresponding association and remain available after related records are renamed or deleted. History does not include imported aggregates, abandoned sessions, or unfinished sessions. Invalid filters, limits, or cursors return `400` with code `VALIDATION_ERROR`.

## Statistics compatibility during transition

`GET /api/stats` remains public and reads JSON by default. Set `GROW_KIND_STATISTICS_SOURCE=postgres` only after applying the Phase 3.5 migration and successfully importing the legacy baseline. In this mode, `GET /api/stats` keeps `totalSessions` and `todaySessions` and adds PostgreSQL duration/source and baseline details. `POST /api/sessions` is retired in either mode and returns `410 Gone` with code `ENDPOINT_RETIRED`. Do not dual-write completions. The checked-in default remains `legacy` until an explicit cutover.

## Other API paths

An unrecognized path under `/api` returns `404 Not Found`:

```json
{
  "error": "API route not found."
}
```

## Storage and limitations

Legacy aggregate totals returned by the public `/api/stats` endpoint are stored in a **server-side JSON file**, not in the browser. By default, the file is `backend/data/sessions.json`; the `GROW_KIND_DATA_FILE` environment variable can select another file. The backend creates the parent directory and initializes an empty totals file when needed. The file stores an overall total and counts grouped by date. The legacy `/api/sessions` write endpoint is retired and does not modify this file.

Individual lifecycle records and checkpoint receipts are stored in PostgreSQL using Prisma 7 and the `pg` driver adapter, configured with `DATABASE_URL`. Authenticated Subjects, Tasks, study sessions, personal statistics, and history are scoped to the authenticated user's records; ownerless legacy records are excluded. Personal statistics do not read or include `LegacyStatisticsBaseline`. The public shared `/api/stats` endpoint remains a separate compatibility view: it reads the JSON aggregate by default and can use the shared imported baseline only when the explicit PostgreSQL compatibility mode is enabled. The Phase 3.5 baseline migration/import and Phase 5 ownership migration are prepared but have not been applied/executed; no deployment cutover is claimed. The ownership migration defines one unfinished session per authenticated user and separately protects ownerless legacy active sessions.

The import command is `npm run stats:import-legacy -- --confirm-target <database-name> --cutover-on YYYY-MM-DD`. It reads `GROW_KIND_DATA_FILE` when configured, otherwise the default JSON path. It is restricted to a loopback host, requires the explicit database name to match `DATABASE_URL`, and creates a checksum-verified backup before validation. Run it only after the migration is applied and the target database has been separately authorized. It does not delete or rewrite the source JSON file.

The JSON aggregate store remains a simple single-file mechanism; it does not provide database transactions and is not designed for concurrent multi-instance writes. The lifecycle API uses database transactions, but the legacy statistics API continues to have those JSON-file limitations. `GET /api/health` confirms that the Express route responds; it does not check PostgreSQL availability.
