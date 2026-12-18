# Grow Kind — Phase 3.1 Study Session Data Design

**Status:** Approved in Phase 3.1; lifecycle backend implemented in Phases 3.2 and 3.3; React timer integrated in Phase 3.4; statistics/history APIs and React views plus legacy-baseline migration/import tooling prepared in Phase 3.5. The migration is unapplied and import is unexecuted pending separate authorization.

## 1. Purpose and scope

This document defines the data model and lifecycle needed for Grow Kind to retain individual study attempts, including completed, unfinished, and abandoned sessions. It covers reliable active-time accounting, recovery after browser interruption, duplicate-request protection, and preservation of existing aggregate statistics.

The original proposal preceded implementation and followed the JavaScript, React/Vite, Node.js/Express, and REST/JSON stack. PostgreSQL and Prisma 7 are now integrated for the individual study-session lifecycle API. The backend model, migration, service, and routes described in this document were implemented in Phases 3.2 and 3.3. Phase 3.4 connected the React timer to these lifecycle routes, including explicit recovery, lifecycle controls, and periodic checkpoints. The statistics cutover remains future work.

No user-account relationship is included in this phase. Under the current single-learner product assumption, each deployment may have only one unfinished `IN_PROGRESS` study session at a time, including a paused session. Records are not isolated among multiple learners using the same server. This deployment-wide restriction must be revisited when accounts and user isolation are introduced.

## 2. Current implementation and limitations

The backend retains `GET /api/health`, `GET /api/stats`, and `POST /api/sessions`. The POST endpoint accepts `{ "date": "YYYY-MM-DD" }` and increments an overall count and a per-date count in `backend/data/sessions.json`. The file path can be overridden by `GROW_KIND_DATA_FILE`, and the data file is excluded from Git. `GET /api/stats` returns these legacy aggregate counts.

Individual study-session records are persisted in PostgreSQL using the Prisma schema and migration. The backend exposes start, current-session retrieval, pause, resume/recovery, checkpoint, completion, and abandonment operations. It calculates active duration on the server, uses checkpoint operation IDs and version checks, and enforces one unfinished session per deployment.

The React frontend uses the lifecycle API for study-session records and can recover an unfinished server-side session after a refresh. The smooth countdown remains browser state, while the server-confirmed duration and status are authoritative. Phase 3.5 adds frontend views backed by the PostgreSQL statistics and history APIs. The statistics view combines preserved legacy counts and completed PostgreSQL records, while study time and individual history include only PostgreSQL records. These views require the unapplied migration and imported baseline before they can load successfully.

The legacy aggregate API remains JSON-backed by default. Phase 3.5 adds a PostgreSQL baseline schema and an explicit `GROW_KIND_STATISTICS_SOURCE=postgres` compatibility mode for `GET /api/stats`; in that mode, `POST /api/sessions` returns `410 Gone`. The migration is not applied, historical totals have not been imported, and compatibility mode has not been enabled. The React frontend records study completion only through the lifecycle API and does not call the legacy aggregate completion endpoint.

## 3. Session lifecycle and state transitions

The implemented backend status enum has three values: `IN_PROGRESS`, `COMPLETED`, and `ABANDONED`.

Pausing does not introduce a fourth status. A paused attempt remains `IN_PROGRESS`, but its `activeSegmentStartedAt` timestamp is cleared. The following table describes the implemented backend lifecycle and React integration behavior.

| Event | Result |
| --- | --- |
| Learner starts a study timer | Persist one `IN_PROGRESS` record before treating the study timer as started. Set `startedAt` and `activeSegmentStartedAt`. |
| Learner pauses | Keep `IN_PROGRESS`; add the active segment to accumulated active time and clear `activeSegmentStartedAt`. |
| Learner resumes | Keep the same record and set `activeSegmentStartedAt` to the server's current time. |
| Study duration is completed | Add the final active segment; set `COMPLETED`, `endedAt`, and `completedOn`; clear `activeSegmentStartedAt`. |
| Learner resets or stops an already-started study attempt | Add the active time known at the stop request; set `ABANDONED` and `endedAt`; clear `activeSegmentStartedAt`. |
| Learner resets before starting | Create no record. |
| A break starts, pauses, completes, or is abandoned | Do not create a study-session record in this phase. |
| Browser interruption is detected on return | Offer resume or abandon for the single existing `IN_PROGRESS` record. Do not count time since its last saved checkpoint. |

`COMPLETED` and `ABANDONED` are terminal states. A terminal record is not reset or reused for another attempt; a later study attempt receives a new ID.

A reset after starting must first preserve the current attempt as abandoned. An active session remains `IN_PROGRESS` while paused, so a later browser visit can offer the same resume-or-abandon choice. Starting a new attempt is rejected until the deployment's existing `IN_PROGRESS` record is completed or abandoned.

## 4. Implemented Prisma model and database constraints

The lifecycle model is implemented in `prisma/schema.prisma` and generated into the ignored `generated/prisma` directory. The applied lifecycle migration is `prisma/migrations/20261217161142_init_study_sessions/migration.sql`. The Phase 3.5 aggregate-baseline models are also in the schema; their prepared migration is not applied.

```prisma
enum StudySessionStatus {
  IN_PROGRESS
  COMPLETED
  ABANDONED
}

model StudySession {
  id                                  String             @id @default(uuid()) @db.Uuid
  startedAt                           DateTime           @default(now()) @db.Timestamptz(3)
  endedAt                             DateTime?          @db.Timestamptz(3)
  plannedDurationSeconds              Int
  actualDurationSeconds               Int                @default(0)
  activeDurationRemainderMilliseconds Int                @default(0)
  activeSegmentStartedAt              DateTime?          @db.Timestamptz(3)
  status                              StudySessionStatus @default(IN_PROGRESS)
  completedOn                         DateTime?          @db.Date
  version                             Int                @default(0)
  checkpointSequence                  Int                @default(0)
  createdAt                           DateTime           @default(now()) @db.Timestamptz(3)
  updatedAt                           DateTime           @updatedAt @db.Timestamptz(3)
  checkpoints                         StudySessionCheckpoint[]

  @@index([status, startedAt])
  @@index([status, completedOn])
}

model StudySessionCheckpoint {
  operationId         String       @id @db.Uuid
  sessionId           String       @db.Uuid
  sequence            Int
  accruedMilliseconds Int
  checkpointAt        DateTime     @db.Timestamptz(3)
  resultingVersion    Int
  session             StudySession @relation(fields: [sessionId], references: [id], onDelete: Restrict)

  @@unique([sessionId, sequence])
}

model LegacyStatisticsBaseline {
  id            String                       @id @default("legacy-json-v1") @db.VarChar(64)
  sourceSha256  String                       @unique @db.Char(64)
  totalSessions Int
  cutoverOn     DateTime                     @db.Date
  importedAt    DateTime                     @default(now()) @db.Timestamptz(3)
  dailyCounts   LegacyStatisticsDailyCount[]
}

model LegacyStatisticsDailyCount {
  baselineId String                   @db.VarChar(64)
  date       DateTime                 @db.Date
  sessions   Int
  baseline   LegacyStatisticsBaseline @relation(fields: [baselineId], references: [id], onDelete: Restrict)

  @@id([baselineId, date])
  @@index([date])
}
```

### Field rationale

- `id` is a stable UUID and the primary key. The client should generate it once for a start operation and reuse it on retries, preventing duplicate starts after a lost response.
- `startedAt`, `endedAt`, `activeSegmentStartedAt`, `createdAt`, and `updatedAt` are PostgreSQL timestamp-with-time-zone values. The server owns lifecycle timestamps.
- `plannedDurationSeconds` snapshots the study duration at start, so later preference changes cannot change an existing attempt's target.
- `actualDurationSeconds` stores only accumulated active time, not wall-clock time. It starts at zero and cannot be negative.
- `activeDurationRemainderMilliseconds` preserves the sub-second part of accumulated active time when a segment is checkpointed, paused, completed, or abandoned. Together with `actualDurationSeconds`, it prevents each pause or checkpoint from rounding away time. It must remain between 0 and 999.
- `activeSegmentStartedAt` is set while actively studying. It is cleared on pause, completion, and abandonment. During recovery, the stale segment is discarded and a new active segment is started using the server timestamp. A non-null value identifies an active segment that may contain an uncheckpointed tail.
- `status` is the agreed three-value PostgreSQL enum.
- `completedOn` records the learner's browser-local calendar date, validated by the backend and set only on completion. It is stored as a PostgreSQL `DATE`, separately from the authoritative server timestamp `endedAt`.
- `version` supports optimistic concurrency. Every accepted mutation increments it; stale clients cannot overwrite a newer pause, resume, checkpoint, or terminal transition.
- `checkpointSequence` persists checkpoint ordering. Each checkpoint also has a `StudySessionCheckpoint` receipt whose UUID operation ID is unique. The receipt records its sequence, accrued milliseconds, timestamp, and resulting session version. Retaining receipts lets the backend recognize a retried checkpoint even if later checkpoints have already been processed.
- `createdAt` and `updatedAt` support audit and ordering needs without adding an account or task relationship.

### Database constraints

The Prisma schema language does not express the deployment-wide partial uniqueness rule. The applied PostgreSQL migration adds this index:

```sql
CREATE UNIQUE INDEX "StudySession_one_in_progress_per_deployment"
ON "StudySession" ("status")
WHERE "status" = 'IN_PROGRESS';
```

All unfinished sessions, including paused ones, use the same `IN_PROGRESS` enum value. Therefore, this partial unique index permits at most one such row per deployment.

If session ownership is later added, replace the global invariant with an equivalent partial unique index scoped to the account or learner ID.

The applied migration adds SQL `CHECK` constraints because the Prisma model alone does not express all cross-field invariants:

- `plannedDurationSeconds > 0` and `actualDurationSeconds >= 0`.
- `activeDurationRemainderMilliseconds >= 0 AND activeDurationRemainderMilliseconds < 1000`.
- `IN_PROGRESS` rows have `endedAt IS NULL` and `completedOn IS NULL`.
- `COMPLETED` rows have non-null `endedAt` and `completedOn`, and null `activeSegmentStartedAt`.
- `ABANDONED` rows have non-null `endedAt`, null `completedOn`, and null `activeSegmentStartedAt`.
- Only `IN_PROGRESS` rows may have an `activeSegmentStartedAt` value.
- `COMPLETED` rows have `actualDurationSeconds * 1000 + activeDurationRemainderMilliseconds >= plannedDurationSeconds * 1000`.
- `checkpointSequence >= 0`.

`StudySessionCheckpoint.operationId` is unique through its primary key, and `@@unique([sessionId, sequence])` prevents repeated sequence numbers. Creation of the receipt and increment of the session's sequence must remain in the same transaction. The application-level transaction logic ensures that these operations are atomic.

Do not constrain actual duration to be at most planned duration. Scheduler delays and checkpoint timing can produce small overages. The completion transition should require the accumulated active time, including the final segment, to meet the planned duration.

Completion is governed by server-calculated active duration. The backend remains authoritative if the client clock differs.

## 5. Active-time calculation and checkpoint strategy

The backend accepts server-acknowledged checkpoint requests. The React frontend schedules a checkpoint every 15 seconds while a study attempt is running. A checkpoint is not considered saved until the server acknowledges it; retries reuse the operation ID so an interval is not applied twice.

Each checkpoint request carries:

- A new UUID `operationId`.
- The expected `checkpointSequence`.
- The expected `version`.

At an accepted checkpoint, the backend calculates elapsed milliseconds from the persisted `activeSegmentStartedAt` to the server's checkpoint time. It adds the saved remainder, adds each whole second to `actualDurationSeconds`, stores the new remainder modulo 1,000 in `activeDurationRemainderMilliseconds`, and advances the segment marker to the server checkpoint time.

In one database transaction, the backend also increments `checkpointSequence` and `version`, and creates a `StudySessionCheckpoint` receipt containing the operation ID, sequence, accrued milliseconds, checkpoint time, and resulting version.

This carries fractional time across checkpoints and pauses without repeatedly rounding it away.

### Checkpoint retries and concurrency

If a response is lost after the transaction commits, the client must retry the same `operationId`. The backend looks up that ID in `StudySessionCheckpoint` and returns the stored receipt without accruing the interval again, even if later checkpoints have been accepted.

If an operation ID is unknown, the backend accepts it only when its sequence and expected version match the current session. Otherwise, it rejects the stale request.

Keep optimistic version checks even with operation IDs. Operation IDs prevent duplicate application, while versions prevent conflicting concurrent writes.

### Active-time authority

The timer display can continue to use a local monotonic clock between server acknowledgements, but the persisted accumulated duration is authoritative.

Do not add time merely because `endedAt - startedAt` is large. Paused time and browser-closed time must never be inferred from wall-clock duration.

On a successfully persisted pause, completion, or intentional stop, the backend accrues the current active segment through the operation's server timestamp, updates whole seconds and the remainder, and clears the active marker in the same transaction.

The frontend must not present a study attempt as durably started until the start request succeeds. If persistence or checkpointing fails, it must show clear feedback and must not silently claim that unpersisted state or time has been saved.

The backend's accumulated active duration is authoritative for completion. When the frontend countdown reaches zero, it may display a pending completion state and request completion, but it must not mark the session complete or increment statistics based only on its local clock.

The backend adds the final active segment using server time and compares:

`actualDurationSeconds * 1000 + activeDurationRemainderMilliseconds`

with:

`plannedDurationSeconds * 1000`.

If the backend has not yet confirmed the planned duration, it keeps the record `IN_PROGRESS` and returns the authoritative duration and version. The frontend must continue or wait for the remaining confirmed time before retrying completion.

Only a successful backend transition to `COMPLETED` is shown as saved and counted.

### Recovery boundary and progress loss

The most recent successful checkpoint is the durable recovery boundary. The uncheckpointed tail can be lost if the browser or network disappears.

With a 15-second cadence, expected lost progress is at most approximately one interval plus scheduling and network delay. However, background timer throttling or a long outage can make the interval longer.

The UI should disclose checkpoint or save failure rather than promise exact recovery. Offline session synchronization is not included in this phase.

## 6. Browser interruption and recovery

Do not rely on `beforeunload`, `pagehide`, or other browser-close events. They are not guaranteed to run. Recovery relies on already persisted records and regular server checkpoints.

The backend implements retrieval of the deployment's current unfinished session and a recovery resume operation.

On application startup, the frontend requests the current unfinished session, if present, and presents a clear choice to resume or abandon. It does not automatically resume.

When resuming with recovery enabled, the server discards the stale active segment without adding time since the last successful checkpoint. It then starts a new active segment at server time. This means time while the browser was closed is excluded.

When abandoning after an interruption, the frontend uses `discardUncheckpointed: true` to preserve the checkpointed duration without adding the unknown interval.

If the browser was simply paused, `activeSegmentStartedAt` is already null. Resuming starts a new segment on the same record; abandoning ends that record.

Recovery actions must be conditional on the current `version` so a stale tab cannot resume or abandon a session already changed in another tab. The deployment-wide partial unique index prevents a second unfinished session from being created during recovery or from another tab.

The backend remains the source of truth. The session UUID may be kept in browser storage to locate the current attempt, but local storage is only a locator or cache, not proof that the session exists or that time elapsed.

Since there are no accounts, the design does not provide private cross-device recovery or learner separation.

## 7. Duplicate-request and data-integrity rules

- Reuse the same UUID when retrying a start request. A repeated start with that ID returns the existing session and never creates a second row.
- Require an expected `version` or an equivalent operation token for mutable operations. Update the row with a conditional version check inside a transaction; reject stale updates without adding time.
- A checkpoint request includes a unique UUID `operationId`, expected `checkpointSequence`, and expected `version`. The backend first checks the persistent `StudySessionCheckpoint` receipt by operation ID. If found, it acknowledges the prior operation without applying its interval again. If not found, it accepts only the next sequence and matching version, then stores the operation ID, sequence, accrued milliseconds, checkpoint timestamp, resulting version, and session update atomically. A stale request is rejected and cannot apply time.
- Keep checkpoint receipts for at least as long as their session records so a retry after a lost response remains recognizable. The client should not send a second checkpoint until the first is acknowledged. After an unknown operation or stale-version conflict, fetch the current session state before issuing a new checkpoint.
- Repeated completion or abandonment requests for an already terminal record return its terminal state without changing counts. Conflicting terminal transitions return a conflict response.
- Only one accepted `IN_PROGRESS` to `COMPLETED` transition can count a row. Statistics count distinct completed rows, not requests or browser events.
- Use server timestamps and database constraints for authoritative state. Validate duration bounds and completion date at the API boundary as well.
- Return a conflict for invalid state transitions or stale versions, not a successful response that implies a mutation occurred.
- Keep every state change and its accumulated-time update in a single database transaction.

## 8. Historical aggregate migration strategy

Do not turn old counts into individual `StudySession` rows. Their individual IDs, start and end times, durations, and statuses are unknown and must not be fabricated.

Before any future migration:

1. Locate the actual data file using `GROW_KIND_DATA_FILE` or the default `backend/data/sessions.json` path on the deployment being migrated. The repository cannot establish whether that local or deployed file exists or what it contains.
2. Stop or coordinate writes, make a byte-for-byte backup, record a checksum, and inspect the JSON structure and counts. Never initialize over or delete an existing file during preflight.
3. Validate the overall total and daily map. If the JSON is malformed, stop migration after securing the backup and require manual review. If valid JSON has an unsupported or invalid data shape, also stop for manual review. Do not guess, repair, discard, or fabricate counts.
4. If the valid overall total differs from the sum of daily counts, preserve both values independently and report the discrepancy in the migration record. Do not adjust either value to force agreement.
5. Import the historical totals once into separate aggregate storage in PostgreSQL, using a fixed import key and source checksum so a retry cannot import twice. Preserve the overall total separately from daily counts.
6. Verify imported all-time and per-date values against the source and retain the source backup until the migration is accepted. Make the imported aggregate read-only after verification.

A `LegacyStatisticsBaseline` row stores the imported overall total, source checksum, cutover date, and import timestamp. Related `LegacyStatisticsDailyCount` rows preserve each date/count value independently. These actual Prisma models are defined in `prisma/schema.prisma`; the Phase 3.5 migration creates them and adds the completed-history index.

It must remain separate from `StudySession`. New records must not overwrite or be added into the historical baseline during import.

The legacy JSON file is excluded from Git, so migration must use the actual deployment data and must not rely on a repository checkout or an assumed empty file.

## 9. Statistics rules

The Phase 3.5 statistics service implements the rules below. `GET /api/stats` continues to read the legacy JSON by default; its opt-in PostgreSQL mode and the new statistics endpoint require the migration and baseline import, neither of which has been applied/executed in this change.

- **All-time completed sessions** = imported historical overall count + count of `StudySession` rows with `status = COMPLETED`.
- **Daily completed sessions for date D** = imported historical daily count for D + count of `COMPLETED` rows with `completedOn = D`.
- `IN_PROGRESS` and `ABANDONED` records never contribute to completed-session counts.
- Do not derive the legacy overall total by summing its daily map. Preserve both values independently as imported.
- Count database rows, not requests. A terminal status transition is counted once regardless of retries.
- **Recommended date policy:** use the learner's browser-local calendar date for daily statistics, consistent with the current frontend's `getLocalDateKey()` behavior. The lifecycle API accepts a `YYYY-MM-DD` completion date. The backend validates the exact format and that it is a real calendar date, then stores it in `completedOn` as PostgreSQL `DATE`. The React frontend sends this date when requesting completion. `endedAt` remains the authoritative server-generated timestamp and is not derived from the browser date. The date label is stored separately because it expresses the learner-facing day bucket. Keep the existing API's omitted-date UTC fallback unchanged until a separately reviewed cutover.

During cutover, a completed session must be recorded in exactly one place: either through the existing aggregate API or through the individual-session workflow. The frontend must not call both for one completion.

`GET /api/study-sessions/statistics` combines the baseline and completed PostgreSQL records. `GET /api/study-sessions/history` returns only completed PostgreSQL rows with stable cursor pagination. The UI requests these new endpoints. For compatibility, `GET /api/stats` keeps the legacy response fields by default; `GROW_KIND_STATISTICS_SOURCE=postgres` switches its source after migration/import and makes `POST /api/sessions` return `410 Gone`. The cutover setting remains off in this change.

## 10. API capabilities and frontend integration

The backend lifecycle API is implemented under `/api/study-sessions`:

- `POST /api/study-sessions` starts a session using a caller-provided UUID and planned duration. Reusing the same ID makes start retries idempotent.
- `GET /api/study-sessions/current` retrieves the deployment's unfinished session, if any.
- `POST /api/study-sessions/:id/pause` and `/resume` pause or resume the same record. Resume accepts recovery mode.
- `POST /api/study-sessions/:id/checkpoints` persists an operation-ID checkpoint with sequence and version checks.
- `POST /api/study-sessions/:id/complete` completes only when backend-calculated active duration meets the planned duration.
- `POST /api/study-sessions/:id/abandon` abandons an unfinished session.

The routes validate inputs and return validation, conflict, not-found, and storage-unavailable responses.

There is no endpoint to retrieve an arbitrary session by ID. The existing `/api/stats` and `/api/sessions` routes remain JSON-backed and unchanged. No statistics aggregation or historical-data cutover is implemented.

Phase 3.4 integrates the React timer with these lifecycle endpoints. The frontend offers explicit recovery, surfaces pending and failed saves, reconciles uncertain pause, resume, and completion outcomes against the current server session before retrying, and uses backend-calculated duration and status as the completion authority. It does not call the legacy aggregate completion API for the same session.

The implemented frontend checkpoint cadence is 15 seconds. The statistics/history frontend integration and API behavior are implemented, but the schema migration and baseline import must be completed before deployment can use them. The legacy JSON endpoint remains the default compatibility source until that authorized cutover.

## 11. Edge cases and failure handling

The service and routes implement the backend persistence and error behavior described below. The React integration preserves the last confirmed server state and gives the learner pending, success, or retry feedback for lifecycle operations.

- **Refresh or browser close during a run:** retain the last checkpoint. On return, offer resume or abandon and discard the unknown uncheckpointed tail.
- **Database or network failure during start:** no confirmed row means no timer start. Keep the ready state, show an error and retry action, and reuse the same session UUID. A retry after a committed-but-unacknowledged start returns that existing row.
- **Failure during pause:** preserve the last confirmed server state. If the session was running, do not claim it is paused. Show that the pause was not saved and allow retry. Pause takes effect only when the backend confirms it. If the browser is interrupted before confirmation, recovery uses the last checkpoint and excludes the unknown tail.
- **Failure during resume:** preserve the last confirmed paused state and do not restart the countdown. Show an error and retry action. Start the active segment only after server confirmation.
- **Failure during a checkpoint:** retain the last confirmed accumulated duration and version, show a checkpoint or save warning, and retry using the same `operationId` and sequence. If the response was lost after commit, the persisted operation ID acknowledges it without reapplying the interval. If it was not committed and the session is interrupted, recovery discards the uncheckpointed tail.
- **Failure during completion:** do not show `COMPLETED` or increment statistics until a server response confirms it. Preserve the last confirmed record, show a pending or error state, and retry the same completion request. If the first request committed but its response was lost, the retry returns the existing terminal state without counting the session again. If it did not commit, retrieve the current unfinished session before retrying.
- **Failure during abandonment:** do not report the session abandoned or allow a new attempt to start until the server confirms. Keep the current `IN_PROGRESS` record as the last confirmed state and show retry feedback. If the response is lost after the request commits, retry the same `POST /api/study-sessions/:id/abandon` request with the same session ID, `expectedVersion`, and `discardUncheckpointed` value. The service returns the existing `ABANDONED` session as a replay without applying the transition again. No endpoint retrieves an arbitrary session by ID.
- **Frontend countdown reaches zero before backend confirmation:** keep a pending completion message; the record stays `IN_PROGRESS`. If the backend reports active duration below the plan, continue or wait for the backend-confirmed remaining duration, then retry completion. The local clock alone never completes or counts the session.
- **Pause at or after the planned end:** the backend pause operation accrues active duration and leaves the session `IN_PROGRESS` but paused. Completion still requires a separate explicit completion request, which succeeds only when the planned duration is met.
- **Reset before start:** make no API call and create no row.
- **Reset while running or paused:** abandon the existing row before a fresh study attempt can be started.
- **Duration settings changed during an attempt:** the stored planned duration remains the start-time snapshot. New settings apply only to a later attempt.
- **Two tabs or competing start requests:** the partial unique index permits only one `IN_PROGRESS` row per deployment, and version checks permit only one mutation from a given version. A stale tab reloads the server state and stops conflicting local actions.
- **Database unavailable:** preserve and display the last confirmed server state. Never report an unpersisted transition as successful, and offer retry feedback. Offline session creation or synchronization is not supported. The frontend must not queue unconfirmed study time for later upload.
- **Malformed legacy JSON:** after taking a backup, stop migration and require manual review. Do not repair, discard, or fabricate values.
- **Legacy total differs from daily sum:** import and preserve both independently, and report the discrepancy. Do not alter either count to reconcile them.
- **No accounts:** do not imply that one server deployment provides separate learner histories. The one-`IN_PROGRESS`-session index is deployment-wide under the current single-learner assumption and must be revisited when account ownership is introduced.

## 12. Phase 3 acceptance criteria and status

### Backend implementation

The lifecycle backend capabilities below are implemented. Unit tests cover lifecycle service and API behavior. Real PostgreSQL lifecycle tests are defined in `backend/integration/study-sessions-postgres.js` and run separately against the guarded test database. Phase 3.5 also defines a separate guarded statistics integration test, which requires the new migration and has not been run because the migration remains unapplied.

1. Starting creates a persisted `IN_PROGRESS` row. The partial unique index rejects another unfinished session for the deployment. Start retries reuse the same ID.
2. Pause, resume, checkpoint, completion, and abandonment update the same row using backend timestamps and optimistic version checks.
3. Recovery resume discards the uncheckpointed interval from before recovery. Paused time and browser-closed time are not inferred from wall-clock session duration.
4. Checkpoint operation IDs and the unique session/sequence constraint make retries idempotent. Session updates and receipts are transactional.
5. Completion is rejected until backend-calculated active duration meets the planned duration. The migration enforces the lifecycle and duration invariants.
6. Invalid input, stale versions, invalid transitions, missing records, and storage failures return the documented API errors. Storage failures do not report unpersisted changes as successful.
7. The deployment-wide unfinished-session constraint and its scope under the current single-learner assumption are enforced in PostgreSQL.

### React integration and statistics implementation

Phase 3.4 implements the following frontend criteria:

1. Study start, pause, resume/recovery, checkpoint, completion, and abandonment use the lifecycle API; a persisted current session requires an explicit recovery choice.
2. Checkpoints run every 15 seconds and retry with the same operation ID. The UI reports pending and failed operations, and offline session synchronization remains excluded.
3. Break phases remain outside the study-session records. Reset abandons an unfinished session only after backend confirmation.
4. The local countdown cannot declare completion. The UI waits for server status and resumes from server-confirmed remaining duration if completion is premature.
5. Uncertain pause, resume, and completion outcomes are reconciled against current server state before retrying with a fresh version where applicable.

The following Phase 3.5 code is implemented but requires the unapplied migration and import before use:

1. PostgreSQL stores the legacy overall count separately from date-keyed counts. Statistics add these aggregates to completed PostgreSQL sessions; duration uses persisted PostgreSQL active time only; history contains only individual PostgreSQL rows.
2. The importer creates and checksum-verifies a byte-for-byte backup, validates the full JSON shape, reports discrepancies without changing values, and imports transactionally and idempotently. It has not been executed.
3. `GET /api/stats` remains JSON-backed by default. The explicit PostgreSQL compatibility setting preserves its count fields and retires the legacy write route only after cutover. Neither this setting nor database cutover has been enabled here.

## 13. Explicitly deferred functionality

- Applying the prepared migration and executing the legacy JSON baseline import after separate authorization.
- Authentication, user accounts, learner isolation, cross-device synchronization, and account relationships.
- Study tasks, subjects, goals, notes, analytics, collaboration, and AI features.
- Break-session records, count-up timers, and configurable session cycles.
- Offline creation or synchronization of sessions.
- Detailed event or audit history beyond the fields required for lifecycle and idempotency.
- Changing or removing the current API endpoints before an approved compatibility plan.
- Multi-learner support on a shared deployment.

## Unresolved technical questions

1. What compatibility and retirement policy should apply to `POST /api/sessions` after a separately reviewed statistics cutover?
