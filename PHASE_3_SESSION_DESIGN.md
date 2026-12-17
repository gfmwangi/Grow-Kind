# Grow Kind — Phase 3.1 Study Session Data Design

**Status:** Proposed technical design; no database or API changes are implemented by this document.

## 1. Purpose and scope

This document designs the data model and lifecycle needed for Grow Kind to retain individual study attempts, including completed, unfinished, and abandoned sessions. It covers reliable active-time accounting, recovery after browser interruption, duplicate request protection, and preservation of existing aggregate statistics.

The design follows the current JavaScript, React/Vite, Node.js/Express, REST/JSON stack. PostgreSQL and Prisma are approved future technologies, but neither is installed or integrated. This is a design only; implementing the schema, database, API, or timer changes requires a later approved phase.

No user-account relationship is proposed. Under the current single-learner product assumption, each deployment may have only one unfinished `IN_PROGRESS` study session at a time, including a paused session. Records are not isolated among multiple learners using the same server. Revisit this deployment-wide restriction when accounts and user isolation are introduced.

## 2. Current implementation and limitations

The current backend exposes `GET /api/health`, `GET /api/stats`, and `POST /api/sessions`. The POST accepts `{ "date": "YYYY-MM-DD" }` and increments an overall count and a per-date count in `backend/data/sessions.json`. The file path can be overridden by `GROW_KIND_DATA_FILE`; the file is excluded from Git. `GET /api/stats` returns those aggregate counts. The React frontend submits a completed study session, not a start, pause, resume, or abandon event.

There are currently no individual session records, session identifiers, statuses, active-time totals, browser recovery workflow, or server-side idempotency keys. A browser refresh loses the in-memory timer state. The current API cannot distinguish two attempts or determine how long a learner was actively studying. The current session count must not be treated as a history of individual sessions.

The existing API contract remains unchanged during this design phase. Later implementation must define a deliberate cutover so each new completed session contributes to statistics exactly once, whether it is recorded through the current aggregate endpoint or the future individual-session workflow.

## 3. Session lifecycle and state transitions

The status enum has three values: `IN_PROGRESS`, `COMPLETED`, and `ABANDONED`. Pausing does not add a fourth status: a paused attempt remains `IN_PROGRESS` with no active segment timestamp.

| Event | Result |
| --- | --- |
| Learner starts a study timer | Persist one `IN_PROGRESS` record before treating the study timer as started. Set `startedAt` and `activeSegmentStartedAt`. |
| Learner pauses | Keep `IN_PROGRESS`; add the active segment to accumulated active time and clear `activeSegmentStartedAt`. |
| Learner resumes | Keep the same record and set `activeSegmentStartedAt` to the server's current time. |
| Study duration is completed | Add the final active segment; set `COMPLETED`, `endedAt`, and `completedOn`; clear `activeSegmentStartedAt`. |
| Learner resets/stops an already-started study attempt | Add the active time known at the stop request; set `ABANDONED` and `endedAt`; clear `activeSegmentStartedAt`. |
| Learner resets before starting | Create no record. |
| A break starts, pauses, completes, or is abandoned | Do not create a study-session record in this phase. |
| Browser interruption is detected on return | Offer resume or abandon for the single existing `IN_PROGRESS` record. Do not count time since its last saved checkpoint. |

`COMPLETED` and `ABANDONED` are terminal states. A terminal record is not reset or reused for another attempt; a later study attempt gets a new ID. A reset after starting must first preserve the current attempt as abandoned. An active session remains `IN_PROGRESS` while paused, so a later browser visit can offer the same resume-or-abandon choice. Starting a new attempt is rejected until the deployment's existing `IN_PROGRESS` record is completed or abandoned.

## 4. Proposed Prisma model

The following JavaScript-project Prisma schema is a starting point for a later implementation. It is not installed or generated now.

```prisma
enum StudySessionStatus {
  IN_PROGRESS
  COMPLETED
  ABANDONED
}

model StudySession {
  id                       String             @id @default(uuid()) @db.Uuid
  startedAt                DateTime           @default(now()) @db.Timestamptz(3)
  endedAt                  DateTime?          @db.Timestamptz(3)
  plannedDurationSeconds   Int
  actualDurationSeconds    Int                @default(0)
  activeDurationRemainderMilliseconds Int      @default(0)
  activeSegmentStartedAt   DateTime?          @db.Timestamptz(3)
  status                   StudySessionStatus @default(IN_PROGRESS)
  completedOn              DateTime?          @db.Date
  version                  Int                @default(0)
  checkpointSequence       Int                @default(0)
  createdAt                DateTime           @default(now()) @db.Timestamptz(3)
  updatedAt                DateTime           @updatedAt @db.Timestamptz(3)
  checkpoints              StudySessionCheckpoint[]

  @@index([status, startedAt])
  @@index([status, completedOn])
}

model StudySessionCheckpoint {
  operationId     String       @id @db.Uuid
  sessionId       String       @db.Uuid
  sequence        Int
  accruedMilliseconds Int
  checkpointAt    DateTime     @db.Timestamptz(3)
  resultingVersion Int
  session         StudySession @relation(fields: [sessionId], references: [id], onDelete: Restrict)

  @@unique([sessionId, sequence])
}
```

Field rationale:

- `id` is a stable UUID and the primary key. The client should generate it once for a start operation and reuse it on retries, preventing duplicate starts after a lost response.
- `startedAt`, `endedAt`, `activeSegmentStartedAt`, `createdAt`, and `updatedAt` are PostgreSQL timestamp-with-time-zone values. The server owns lifecycle timestamps.
- `plannedDurationSeconds` snapshots the study duration at start, so later preference changes cannot change an existing attempt's target.
- `actualDurationSeconds` stores only accumulated active time, not wall-clock time. It starts at zero and cannot be negative.
- `activeDurationRemainderMilliseconds` preserves the sub-second part of accumulated active time when a segment is checkpointed, paused, completed, or abandoned. Together with `actualDurationSeconds`, it prevents each pause/checkpoint from rounding away time. It must remain from 0 through 999.
- `activeSegmentStartedAt` is set only while actively studying. It is cleared on pause, completion, abandonment, or recovery. A non-null value identifies an active segment that may have an uncheckpointed tail.
- `status` is the agreed three-value PostgreSQL enum.
- `completedOn` records the learner's browser-local calendar date, validated by the backend and set only on completion. It is stored as a PostgreSQL `DATE`, separately from the authoritative server timestamp `endedAt`.
- `version` supports optimistic concurrency. Every accepted mutation increments it; stale clients cannot overwrite a newer pause, resume, checkpoint, or terminal transition.
- `checkpointSequence` persists checkpoint ordering. Each checkpoint also has a `StudySessionCheckpoint` receipt whose UUID operation ID is unique, and which records its sequence, accrued milliseconds, timestamp, and resulting session version. Retaining receipts lets the backend recognize a retried checkpoint even if later checkpoints have already been processed.
- `createdAt` and `updatedAt` support audit and ordering needs without adding an account or task relationship.

The Prisma schema language does not express the deployment-wide partial uniqueness rule. Add this PostgreSQL index in the future SQL migration:

```sql
CREATE UNIQUE INDEX "StudySession_one_in_progress_per_deployment"
ON "StudySession" ("status")
WHERE "status" = 'IN_PROGRESS';
```

All unfinished sessions, including paused ones, use the same `IN_PROGRESS` enum value, so this partial unique index permits at most one such row per deployment. If session ownership is later added, replace the global invariant with an equivalent partial unique index scoped to the account or learner ID. Update Prisma schema documentation and migration tests at that time.

The migration should add SQL `CHECK` constraints because the Prisma model alone does not express all cross-field invariants:

- `plannedDurationSeconds > 0` and `actualDurationSeconds >= 0`.
- `activeDurationRemainderMilliseconds >= 0 AND activeDurationRemainderMilliseconds < 1000`.
- `IN_PROGRESS` rows have `endedAt IS NULL` and `completedOn IS NULL`.
- `COMPLETED` rows have non-null `endedAt` and `completedOn`, and null `activeSegmentStartedAt`.
- `ABANDONED` rows have non-null `endedAt`, null `completedOn`, and null `activeSegmentStartedAt`.
- Only `IN_PROGRESS` rows may have an `activeSegmentStartedAt` value.
- `COMPLETED` rows have `actualDurationSeconds * 1000 + activeDurationRemainderMilliseconds >= plannedDurationSeconds * 1000`.
- `checkpointSequence >= 0`.

`StudySessionCheckpoint.operationId` is unique by its primary key, and `@@unique([sessionId, sequence])` prevents repeated sequence numbers. Keep creation of the receipt and increment of the session's sequence in the same transaction; application-level transaction logic ensures there are no gaps.

Do not constrain actual duration to be at most planned duration: scheduler delays and checkpoint timing can produce small overages. The completion transition should require the accumulated active time, including the final segment, to meet the planned duration. A later product decision may define how early timer completion or clock anomalies are handled.

## 5. Active-time calculation and checkpoint strategy

Use a server-acknowledged checkpoint about every 15 seconds while a study attempt is running. Each checkpoint request carries a new UUID `operationId`, the expected `checkpointSequence`, and expected `version`. At an accepted checkpoint, the backend calculates elapsed milliseconds from the persisted `activeSegmentStartedAt` to the server's checkpoint time, adds the saved remainder, adds each whole second to `actualDurationSeconds`, stores the new remainder modulo 1,000 in `activeDurationRemainderMilliseconds`, and advances the segment marker to the server checkpoint time. In one database transaction it also increments `checkpointSequence` and `version`, and creates a `StudySessionCheckpoint` receipt containing the operation ID, sequence, accrued milliseconds, checkpoint time, and resulting version. This carries fractional time across checkpoints and pauses without repeatedly rounding it away.

If a response is lost after the transaction commits, retry the same `operationId`. The backend looks up that ID in `StudySessionCheckpoint` and returns the stored receipt without accruing the interval again, even if later checkpoints have been accepted. If an ID is unknown, the backend accepts it only when its sequence and expected version match the current session; otherwise it rejects the stale request. Keep optimistic version checks even with operation IDs: IDs prevent duplicate application, while versions prevent conflicting concurrent writes.

The timer display can continue to use a local monotonic clock between server acknowledgements, but the persisted accumulated duration is authoritative. Do not add time merely because `endedAt - startedAt` is large. Paused time and browser-closed time must never be inferred from wall-clock duration.

On a successfully persisted pause, completion, or intentional stop, the backend accrues the current active segment through the operation's server timestamp, updates whole seconds and the remainder, and clears the active marker in the same transaction. The front end must not present a study attempt as durably started until the start request succeeds. If persistence or checkpointing fails, show clear feedback and do not silently claim unpersisted state or time has been saved.

The backend's accumulated active duration is authoritative for completion. When the frontend countdown reaches zero, it may display a pending completion state and request completion, but it must not mark the session complete or increment statistics based only on its local clock. The backend adds the final active segment using server time and compares `actualDurationSeconds * 1000 + activeDurationRemainderMilliseconds` with `plannedDurationSeconds * 1000`. If the backend has not yet confirmed the planned duration, it keeps the record `IN_PROGRESS`, returns the authoritative duration and version, and the frontend continues or waits for the remaining confirmed time before retrying completion. Only a successful backend transition to `COMPLETED` is shown as saved and counted.

The most recent successful checkpoint is the durable recovery boundary. The uncheckpointed tail can be lost if the browser or network disappears. With a 15-second cadence, expected lost progress is at most approximately one interval plus scheduling/network delay, but background timer throttling or a long outage can make the interval longer. The UI should disclose checkpoint/save failure rather than promise exact recovery. Offline session synchronization is not included in this phase.

## 6. Browser interruption and recovery

Do not rely on `beforeunload`, `pagehide`, or other browser-close events; they are not guaranteed to run. Recovery relies on already persisted records and regular server checkpoints.

On application startup, request the deployment's single unfinished `IN_PROGRESS` session, if present. Present a clear choice to resume or abandon; do not automatically resume. When resuming, the server clears the stale active segment without adding time since the last successful checkpoint, then starts a new active segment at server time. This means time while the browser was closed is excluded. When abandoning after an interruption, preserve the session and its checkpointed duration, and do not add the unknown interval after the last checkpoint.

If the browser was simply paused, `activeSegmentStartedAt` is already null. Resuming starts a new segment on the same record; abandoning ends that record. Recovery actions must be conditional on the current `version` so a stale tab cannot resume or abandon a session already changed in another tab. The deployment-wide partial unique index prevents a second unfinished session from being created during recovery or from another tab.

The backend remains the source of truth. The session UUID may be kept in browser storage to locate the current attempt, but local storage is only a locator/cache, not proof that the session exists or that time elapsed. Since there are no accounts, the design does not provide private cross-device recovery or learner separation.

## 7. Duplicate-request and data-integrity rules

- Reuse the same UUID when retrying a start request. A repeated start with that ID returns the existing session and never creates a second row.
- Require expected `version` (or an equivalent operation token) for mutable operations. Update the row with a conditional version check inside a transaction; reject stale updates without adding time.
- A checkpoint request includes a unique UUID `operationId`, expected `checkpointSequence`, and expected `version`. The backend first checks the persistent `StudySessionCheckpoint` receipt by operation ID; if found, it acknowledges the prior operation without applying its interval again. If not found, it accepts only the next sequence and matching version, then stores the operation ID, sequence, accrued milliseconds, checkpoint timestamp, resulting version, and session update atomically. A stale request is rejected and cannot apply time.
- Keep checkpoint receipts for at least as long as their session records so a retry after a lost response remains recognizable. The client should still send no second checkpoint until the first is acknowledged. After an unknown operation or stale-version conflict, fetch current session state before issuing a new checkpoint.
- Repeated completion or abandonment requests for an already terminal record return its terminal state without changing counts. Conflicting terminal transitions return a conflict response.
- Only one accepted `IN_PROGRESS` to `COMPLETED` transition can count a row. Statistics count distinct completed rows, not requests or browser events.
- Use server timestamps and database constraints for authoritative state. Validate duration bounds and completion date at the API boundary as well.
- Return a conflict for invalid state transitions or stale versions, not a successful response that implies a mutation occurred.
- Keep every state change and its accumulated-time update in a single database transaction.

## 8. Historical aggregate migration strategy

Do not turn old counts into individual `StudySession` rows. Their individual IDs, start/end times, durations, and statuses are unknown and must not be fabricated.

Before any future migration:

1. Locate the actual data file using `GROW_KIND_DATA_FILE` or the default `backend/data/sessions.json` path on the deployment being migrated. The repository cannot establish whether that local or deployed file exists or what it contains.
2. Stop or coordinate writes, make a byte-for-byte backup, record a checksum, and inspect the JSON structure and counts. Never initialize over or delete an existing file during preflight.
3. Validate the overall total and daily map. If the JSON is malformed, stop migration after securing the backup and require manual review. If valid JSON has an unsupported or invalid data shape, also stop for manual review. Do not guess, repair, discard, or fabricate counts.
4. If the valid overall total differs from the sum of daily counts, preserve both values independently and report the discrepancy in the migration record. Do not adjust either value to force agreement.
5. Import the historical totals once into separate aggregate storage in PostgreSQL, using a fixed import key and source checksum so a retry cannot import twice. Preserve the overall total separately from daily counts.
6. Verify imported all-time and per-date values against the source and retain the source backup until the migration is accepted. Make the imported aggregate read-only after verification.

A future `LegacySessionAggregate` table can store one imported overall total, the daily map (or normalized date/count rows), an import key, source checksum, and import timestamp. It must remain separate from `StudySession`; new records must not overwrite or be added into the historical baseline during import.

The legacy JSON file is excluded from Git, so migration must use the actual deployment data and must not rely on a repository checkout or an assumed empty file.

## 9. Statistics rules

- **All-time completed sessions** = imported historical overall count + count of `StudySession` rows with `status = COMPLETED`.
- **Daily completed sessions for date D** = imported historical daily count for D + count of `COMPLETED` rows with `completedOn = D`.
- `IN_PROGRESS` and `ABANDONED` records never contribute to completed-session counts.
- Do not derive the legacy overall total by summing its daily map; preserve both values independently as imported.
- Count database rows, not requests. A terminal status transition is counted once regardless of retries.
- **Recommended date policy:** use the learner's browser-local calendar date for daily statistics, consistent with the current frontend's `getLocalDateKey()` behavior. The frontend supplies the `YYYY-MM-DD` completion date when requesting completion; the backend validates the exact format and that it is a real calendar date, then stores it in `completedOn` as PostgreSQL `DATE`. `endedAt` remains the authoritative server-generated timestamp and is not derived from the browser date. The date label is stored separately because it expresses the learner-facing day bucket. Keep the existing API's omitted-date UTC fallback unchanged until a separately reviewed cutover.

During cutover, a completed session must be recorded in exactly one place: either by the existing aggregate API or by the individual-session workflow. The frontend must not call both for one completion. Preserve the old API contract until a separate implementation decision defines compatibility and cutover behavior.

## 10. API capabilities for later sub-phases

These capabilities are design requirements only; do not add them in Phase 3.1:

- Create/start an individual session with a client-generated stable UUID and planned duration.
- Retrieve the deployment's single unfinished session for recovery, if one exists.
- Pause and resume the same session.
- Persist active-time checkpoints with unique operation IDs, sequence numbers, and optimistic version checks.
- Complete a session, setting the completion date and end time.
- Abandon a started session, including through reset/stop.
- Retrieve a session by ID and expose its status, planned duration, accumulated active duration, and version.
- Update completed-session statistics to combine the separate historical aggregate with newly completed records.

All mutation endpoints should use JSON, validate state and input, and define conflict, not-found, validation, and storage-failure responses. Completion must be decided from backend-calculated active duration, never from the frontend countdown alone. Exact routes, payloads, authentication boundaries, and compatibility behavior belong in a later API design and implementation task. No endpoint in this list currently exists.

## 11. Edge cases and failure handling

- **Refresh or browser close during a run:** retain the last checkpoint; on return offer resume or abandon and discard the unknown uncheckpointed tail.
- **Database or network failure during start:** no confirmed row means no timer start. Keep the ready state, show an error and retry action, and reuse the same session UUID. A retry after a committed-but-unacknowledged start returns that existing row.
- **Failure during pause:** preserve the last confirmed server state. If the session was running, do not claim it is paused; show that the pause was not saved and allow retry. Pause takes effect only when the backend confirms it. If the browser is interrupted before confirmation, recovery uses the last checkpoint and excludes the unknown tail.
- **Failure during resume:** preserve the last confirmed paused state and do not restart the countdown. Show an error and retry action; start the active segment only after server confirmation.
- **Failure during a checkpoint:** retain the last confirmed accumulated duration and version, show a checkpoint/save warning, and retry using the same `operationId` and sequence. If the response was lost after commit, the persisted operation ID acknowledges it without reapplying the interval. If it was not committed and the session is interrupted, recovery discards the uncheckpointed tail.
- **Failure during completion:** do not show `COMPLETED` or increment statistics until a server response confirms it. Preserve the last confirmed record, show a pending/error state, and retry or fetch the session. If the first request committed but its response was lost, the terminal record is returned without counting again.
- **Failure during abandonment:** do not report the session abandoned or allow a new attempt to start until the server confirms. Keep the current `IN_PROGRESS` record as the last confirmed state and show retry feedback. A committed-but-unacknowledged abandonment is resolved by fetching the record.
- **Frontend countdown reaches zero before backend confirmation:** keep a pending completion message; the record stays `IN_PROGRESS`. If the backend reports active duration below the plan, continue/wait for the backend-confirmed remaining duration, then retry completion. The local clock alone never completes or counts the session.
- **Pause at or after the planned end:** the backend calculates active duration through its operation timestamp. It completes only if the planned duration is met; otherwise it preserves `IN_PROGRESS` and returns the authoritative duration and version.
- **Reset before start:** no API call and no row.
- **Reset while running or paused:** abandon the existing row before a fresh study attempt can be started.
- **Duration settings changed during an attempt:** the stored planned duration remains the start-time snapshot; new settings apply only to a later attempt.
- **Two tabs or competing start requests:** the partial unique index permits only one `IN_PROGRESS` row per deployment, and version checks permit only one mutation from a given version. A stale tab reloads the server state and stops conflicting local actions.
- **Database unavailable:** preserve and display the last confirmed server state, never report an unpersisted transition as successful, and offer retry feedback. Offline session creation or synchronization is not supported; the frontend must not queue unconfirmed study time for later upload.
- **Malformed legacy JSON:** after taking a backup, stop migration and require manual review. Do not repair, discard, or fabricate values.
- **Legacy total differs from daily sum:** import and preserve both independently, and report the discrepancy. Do not alter either count to reconcile them.
- **No accounts:** do not imply that one server deployment provides separate learner histories. The one-`IN_PROGRESS`-session index is deployment-wide under the current single-learner assumption and must be revisited when account ownership is introduced.

## 12. Phase 3 acceptance criteria

Before Phase 3 session recording is considered complete, tests and review should demonstrate that:

1. Starting a study timer creates one persisted `IN_PROGRESS` record; a PostgreSQL partial unique index rejects a second unfinished session for the deployment. Pausing and resuming reuse the same record.
2. Completing updates that same row to `COMPLETED`; resetting/stopping after start updates it to `ABANDONED`; resetting before start creates no row.
3. Break phases never create study-session rows.
4. Active time increases only during active segments; paused and browser-closed time is excluded. Backend-calculated duration, not the local countdown, determines completion.
5. Checkpoint retries with the same operation ID are acknowledged without reapplying their interval; optimistic version checks reject stale concurrent updates.
6. Start, pause, resume, checkpoint, completion, and abandonment failures preserve the last confirmed state, show retry feedback, and never present unpersisted changes as successful. Offline session synchronization is absent.
7. A refresh or browser restart discovers the single unfinished session and offers resume or abandon without automatic resumption.
8. Resuming preserves the existing ID and accumulated checkpointed time; abandoning preserves the attempt.
9. Only completed rows contribute to new session counts, and each completion is counted once.
10. Historical JSON totals are imported separately and verified without creating historical session rows or changing the source before backup and approval. Malformed JSON stops for manual review; discrepancies between overall and daily counts are reported while both are preserved.
11. All-time and daily counts combine historical totals with new completed records; daily records use the validated browser-local completion date, while `endedAt` is the server timestamp.
12. Existing API behavior remains unchanged until a separately reviewed cutover plan is implemented.

## 13. Explicitly deferred functionality

- PostgreSQL setup, Prisma installation, schema migrations, and data import execution.
- Authentication, user accounts, learner isolation, cross-device synchronization, and account relationships.
- Study tasks, subjects, goals, notes, analytics, collaboration, and AI features.
- Break-session records, count-up timers, and configurable session cycles.
- Offline creation or synchronization of sessions.
- Detailed event/audit history beyond the fields required for lifecycle and idempotency.
- Changing or removing the current API endpoints before an approved compatibility plan.
- Multi-learner support on a shared deployment.

## Unresolved technical questions

1. Is a fixed 15-second checkpoint cadence acceptable, and what maximum progress-loss window should the product promise when the browser or network is interrupted?
2. What is the rollout policy for the existing `POST /api/sessions` once the React frontend uses individual-session endpoints, so old clients and new records cannot double-count?
