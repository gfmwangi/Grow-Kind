"use strict";

// Two-stage preservation test. This script never applies migrations.
//
// Stage A (before Phase 5 migration):
//   node backend/integration/phase5-legacy-preservation-postgres.js prepare
// Stage B (after a separately authorized migration):
//   node backend/integration/phase5-legacy-preservation-postgres.js verify
//
// Both stages require DATABASE_URL, PHASE5_TEST_INSTANCE_ID,
// PHASE5_PRESERVATION_SNAPSHOT, PHASE5_PRESERVATION_HMAC_KEY, and an explicit
// operator isolation attestation. Supply the same key independently to both
// invocations from an approved secret manager or protected process environment:
// it must be at least 32 cryptographically random bytes encoded as 64+ hex
// characters. Do not put it in source control, the snapshot, command history,
// or this script. HMAC cannot protect a snapshot from someone with both files
// and the independently supplied key.
// The snapshot must be stored outside this repository and is created without
// overwriting an existing file. A PostgreSQL system identifier binds both
// stages to the same cluster; the test database name binds them to the same DB.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { validateIntegrationDatabaseUrl } = require("../test-support/postgres-test-database");

const SNAPSHOT_VERSION = 1;
const ISOLATION_ATTESTATION = "I_CONFIRMED_GROW_KIND_TEST_IS_A_DISPOSABLE_ISOLATED_LOCAL_POSTGRES_CLUSTER";
const repoRoot = path.resolve(__dirname, "../..");
const HMAC_KEY_ENV = "PHASE5_PRESERVATION_HMAC_KEY";

function validateHmacKey(hmacKeyHex, envName = HMAC_KEY_ENV) {
  if (typeof hmacKeyHex !== "string" || !/^[a-f0-9]{64,}$/i.test(hmacKeyHex) || hmacKeyHex.length % 2 !== 0) {
    throw new Error(`${envName} must be supplied independently to both stages as at least 32 cryptographically random bytes encoded in hexadecimal.`);
  }
  return Buffer.from(hmacKeyHex, "hex");
}

function resolveSnapshotPath(snapshotPath, repositoryRoot, stage) {
  if (stage !== "prepare" && stage !== "verify") {
    throw new Error("Specify a valid preservation stage before resolving the snapshot path.");
  }
  if (typeof snapshotPath !== "string" || !path.isAbsolute(snapshotPath)) {
    throw new Error("PHASE5_PRESERVATION_SNAPSHOT must be an absolute path outside the repository.");
  }
  const canonicalRepoRoot = fs.realpathSync.native(repositoryRoot);
  const requestedPath = path.resolve(snapshotPath);
  const parent = fs.realpathSync.native(path.dirname(requestedPath));
  const canonicalSnapshotPath = path.join(parent, path.basename(requestedPath));
  const relative = path.relative(canonicalRepoRoot, canonicalSnapshotPath);
  const insideRepository = relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  if (insideRepository) {
    throw new Error("The preservation snapshot must be outside the repository.");
  }
  let destination;
  try {
    destination = fs.lstatSync(canonicalSnapshotPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stage === "prepare" && destination) {
    throw new Error("The preservation snapshot path already exists; refusing to follow or overwrite it.");
  }
  if (stage === "verify") {
    if (!destination) {
      throw new Error("The preservation snapshot must exist before the verify stage.");
    }
    if (destination.isSymbolicLink() || !destination.isFile()) {
      throw new Error("The preservation snapshot must be an existing regular file, not a symlink or other filesystem entry.");
    }
  }
  return canonicalSnapshotPath;
}

function writeSnapshotExclusive(snapshotPath, serializedSnapshot, onCreated = () => {}) {
  const descriptor = fs.openSync(snapshotPath, "wx", 0o600);
  try {
    onCreated();
    fs.writeFileSync(descriptor, serializedSnapshot, { encoding: "utf8" });
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function requireConfiguration(mode) {
  if (mode !== "prepare" && mode !== "verify") {
    throw new Error("Specify exactly one stage: prepare or verify.");
  }
  if (process.env.PHASE5_TEST_ISOLATION_CONFIRMATION !== ISOLATION_ATTESTATION) {
    throw new Error("Refusing to connect: explicitly verify the isolated disposable local test cluster first.");
  }
  const target = validateIntegrationDatabaseUrl(process.env.DATABASE_URL);
  const instanceId = process.env.PHASE5_TEST_INSTANCE_ID;
  if (typeof instanceId !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(instanceId)) {
    throw new Error("PHASE5_TEST_INSTANCE_ID must be a stable operator-supplied identifier of 16–128 safe characters.");
  }
  const hmacKey = validateHmacKey(process.env[HMAC_KEY_ENV]);
  const canonicalSnapshotPath = resolveSnapshotPath(process.env.PHASE5_PRESERVATION_SNAPSHOT, repoRoot, mode);
  return {
    target,
    instanceId,
    snapshotPath: canonicalSnapshotPath,
    hmacKey
  };
}

const { Client } = require("pg");

function normalize(value) {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function snapshotHmac(value, hmacKey) {
  return crypto.createHmac("sha256", hmacKey).update(canonicalJson(value)).digest();
}

function safeDigestEqual(supplied, expected) {
  if (!Buffer.isBuffer(supplied) || !Buffer.isBuffer(expected) || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(supplied, expected);
}

function verifySnapshotHmac(snapshot, hmacKey) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)
      || typeof snapshot.hmacSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(snapshot.hmacSha256)) {
    throw new Error("Preservation snapshot is malformed or unauthenticated.");
  }
  const payload = { ...snapshot };
  delete payload.hmacSha256;
  const supplied = Buffer.from(snapshot.hmacSha256, "hex");
  const expected = snapshotHmac(payload, hmacKey);
  if (!safeDigestEqual(supplied, expected)) {
    throw new Error("Preservation snapshot authentication failed.");
  }
  validateSnapshotStructure(payload);
  return payload;
}

function validateSnapshotStructure(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)
      || snapshot.version !== SNAPSHOT_VERSION
      || !snapshot.identity || typeof snapshot.identity !== "object"
      || typeof snapshot.identity.instanceId !== "string"
      || typeof snapshot.identity.systemIdentifier !== "string"
      || typeof snapshot.identity.databaseName !== "string"
      || !snapshot.ids || typeof snapshot.ids !== "object"
      || !snapshot.fixture || typeof snapshot.fixture !== "object") {
    throw new Error("Preservation snapshot data is malformed or incomplete.");
  }
  for (const key of ["subject", "task", "completedSession", "activeSession", "checkpoint", "baseline"]) {
    if (typeof snapshot.ids[key] !== "string") {
      throw new Error("Preservation snapshot data is malformed or incomplete.");
    }
  }
  return snapshot;
}

async function query(client, sql, values = []) {
  return (await client.query(sql, values)).rows;
}

async function databaseIdentity(client, config) {
  // pg_control_system() requires elevated visibility. Fail closed before any
  // fixture writes if the isolated test account cannot verify cluster identity.
  const rows = await query(client, `
    SELECT current_database() AS database_name,
           inet_server_addr()::text AS server_address,
           inet_server_port() AS server_port,
           (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier
  `);
  const identity = rows[0];
  assert.equal(identity.database_name, "grow_kind_test", "connected database name must match the test guard");
  assert.ok(["127.0.0.1", "::1"].includes(identity.server_address), "PostgreSQL must report a loopback server address");
  assert.ok(identity.system_identifier, "PostgreSQL cluster system identifier must be available");
  const url = new URL(config.target.connectionString);
  const expectedPort = Number(url.port || 5432);
  assert.equal(Number(identity.server_port), expectedPort, "connected PostgreSQL port must match DATABASE_URL");
  return {
    instanceId: config.instanceId,
    databaseName: identity.database_name,
    serverAddress: identity.server_address,
    serverPort: Number(identity.server_port),
    systemIdentifier: identity.system_identifier
  };
}

async function assertPrePhase5Schema(client) {
  const result = await query(client, `
    SELECT
      to_regclass('"Subject"') IS NOT NULL AS has_subject,
      to_regclass('"Task"') IS NOT NULL AS has_task,
      to_regclass('"StudySession"') IS NOT NULL AS has_session,
      to_regclass('"StudySessionCheckpoint"') IS NOT NULL AS has_checkpoint,
      to_regclass('"LegacyStatisticsBaseline"') IS NOT NULL AS has_baseline,
      to_regclass('"StudySession_one_in_progress_per_deployment"') IS NOT NULL AS has_old_active_index,
      to_regclass('"User"') IS NOT NULL AS has_user
  `);
  const state = result[0];
  for (const table of ["has_subject", "has_task", "has_session", "has_checkpoint", "has_baseline", "has_old_active_index"]) {
    assert.equal(state[table], true, `pre-Phase-5 schema is missing ${table}`);
  }
  assert.equal(state.has_user, false, "Phase 5 User table must not exist before preparation");
  const ownerColumns = await query(client, `
    SELECT count(*)::integer AS count FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name IN ('Subject', 'Task', 'StudySession') AND column_name = 'userId'
  `);
  assert.equal(ownerColumns[0].count, 0, "owner columns must not exist before preparation");
  const counts = await query(client, `
    SELECT
      (SELECT count(*) FROM "Subject") AS subjects,
      (SELECT count(*) FROM "Task") AS tasks,
      (SELECT count(*) FROM "StudySession") AS sessions,
      (SELECT count(*) FROM "StudySessionCheckpoint") AS checkpoints,
      (SELECT count(*) FROM "LegacyStatisticsBaseline") AS baselines,
      (SELECT count(*) FROM "LegacyStatisticsDailyCount") AS daily_counts
  `);
  for (const [table, count] of Object.entries(counts[0])) {
    assert.equal(Number(count), 0, `disposable pre-migration database must have no existing ${table}`);
  }
}

async function captureFixture(client, fixtureIds) {
  const [subject] = await query(client, `SELECT "id", "name", "createdAt", "updatedAt" FROM "Subject" WHERE "id" = $1::uuid`, [fixtureIds.subject]);
  const [task] = await query(client, `SELECT "id", "subjectId", "title", "description", "priority"::text AS "priority", "status"::text AS "status", "dueDate", "completedAt", "createdAt", "updatedAt" FROM "Task" WHERE "id" = $1::uuid`, [fixtureIds.task]);
  const sessions = await query(client, `
    SELECT "id", "startedAt", "endedAt", "plannedDurationSeconds", "actualDurationSeconds",
           "activeDurationRemainderMilliseconds", "activeSegmentStartedAt", "status"::text AS "status",
           "completedOn", "version", "checkpointSequence", "createdAt", "updatedAt",
           "subjectId", "taskId", "taskSubjectId", "subjectNameAtStart", "taskTitleAtStart"
    FROM "StudySession" WHERE "id" = ANY($1::uuid[]) ORDER BY "id"
  `, [[fixtureIds.completedSession, fixtureIds.activeSession]]);
  const [checkpoint] = await query(client, `SELECT "operationId", "sessionId", "sequence", "accruedMilliseconds", "checkpointAt", "resultingVersion" FROM "StudySessionCheckpoint" WHERE "operationId" = $1::uuid`, [fixtureIds.checkpoint]);
  const [baseline] = await query(client, `SELECT "id", "sourceSha256", "totalSessions", "cutoverOn", "importedAt" FROM "LegacyStatisticsBaseline" WHERE "id" = $1`, [`phase5-preservation-${fixtureIds.baseline}`]);
  const dailyCounts = await query(client, `SELECT "baselineId", "date", "sessions" FROM "LegacyStatisticsDailyCount" WHERE "baselineId" = $1 ORDER BY "date"`, [baseline.id]);
  assert.ok(subject && task && checkpoint && baseline);
  assert.equal(sessions.length, 2);
  return normalize({ subject, task, sessions, checkpoint, baseline, dailyCounts });
}

async function prepare(client, identity, config, generatedIds) {
  await client.query("BEGIN");
  let snapshotWritten = false;
  let commitAttempted = false;
  let commitConfirmed = false;
  let rollbackConfirmed = false;
  let snapshotRemoved = false;
  try {
    await assertPrePhase5Schema(client);
    const now = new Date("2026-12-20T10:00:00.000Z");
    const completedOn = "2026-12-19";
    await client.query(`INSERT INTO "Subject" ("id", "name", "createdAt", "updatedAt") VALUES ($1, $2, $3, $3)`, [generatedIds.subject, "Legacy Preservation Subject", now]);
    await client.query(`INSERT INTO "Task" ("id", "subjectId", "title", "description", "priority", "status", "dueDate", "completedAt", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'HIGH', 'COMPLETED', $5::date, $6, $7, $7)`, [generatedIds.task, generatedIds.subject, "Legacy Preservation Task", "pre-migration task description", "2026-12-21", now, now]);
    await client.query(`INSERT INTO "StudySession" ("id", "startedAt", "endedAt", "plannedDurationSeconds", "actualDurationSeconds", "activeDurationRemainderMilliseconds", "activeSegmentStartedAt", "status", "completedOn", "version", "checkpointSequence", "subjectId", "taskId", "taskSubjectId", "subjectNameAtStart", "taskTitleAtStart", "createdAt", "updatedAt") VALUES ($1, $2, $3, 60, 61, 237, NULL, 'COMPLETED', $4::date, 4, 1, $5, $6, $5, $7, $8, $2, $3)`, [generatedIds.completedSession, new Date("2026-12-19T09:00:00.000Z"), new Date("2026-12-19T09:01:01.237Z"), completedOn, generatedIds.subject, generatedIds.task, "Subject name at start", "Task title at start"]);
    await client.query(`INSERT INTO "StudySession" ("id", "startedAt", "plannedDurationSeconds", "activeSegmentStartedAt", "status", "version", "checkpointSequence", "createdAt", "updatedAt") VALUES ($1, $2, 60, $2, 'IN_PROGRESS', 0, 0, $2, $2)`, [generatedIds.activeSession, now]);
    await client.query(`INSERT INTO "StudySessionCheckpoint" ("operationId", "sessionId", "sequence", "accruedMilliseconds", "checkpointAt", "resultingVersion") VALUES ($1, $2, 1, 15237, $3, 1)`, [generatedIds.checkpoint, generatedIds.completedSession, now]);
    await client.query(`INSERT INTO "LegacyStatisticsBaseline" ("id", "sourceSha256", "totalSessions", "cutoverOn", "importedAt") VALUES ($1, $2, 17, $3::date, $4)`, [`phase5-preservation-${generatedIds.baseline}`, crypto.createHash("sha256").update(generatedIds.baseline).digest("hex"), "2026-12-01", now]);
    await client.query(`INSERT INTO "LegacyStatisticsDailyCount" ("baselineId", "date", "sessions") VALUES ($1, $2::date, 9)`, [`phase5-preservation-${generatedIds.baseline}`, "2026-12-19"]);

    const data = await captureFixture(client, generatedIds);
    const payload = { version: SNAPSHOT_VERSION, identity, ids: generatedIds, fixture: data };
    payload.hmacSha256 = snapshotHmac(payload, config.hmacKey).toString("hex");
    // Exclusive creation prevents overwriting an earlier or unrelated snapshot.
    writeSnapshotExclusive(config.snapshotPath, `${JSON.stringify(payload, null, 2)}\n`, () => {
      snapshotWritten = true;
    });
    commitAttempted = true;
    await client.query("COMMIT");
    commitConfirmed = true;
  } catch (error) {
    if (!commitAttempted) {
      try {
        await client.query("ROLLBACK");
        rollbackConfirmed = true;
      } catch {}
      if (rollbackConfirmed && snapshotWritten) {
        try {
          fs.unlinkSync(config.snapshotPath);
          snapshotRemoved = true;
        } catch {}
      }
      error.stageDiagnostic = !rollbackConfirmed
        ? "Stage A failed before COMMIT; rollback could not be confirmed, so any snapshot was retained for inspection."
        : (!snapshotWritten || snapshotRemoved
          ? "Stage A failed before COMMIT; rollback was confirmed and its newly-created snapshot was removed (or no snapshot had been created)."
          : "Stage A failed before COMMIT; rollback was confirmed, but the newly-created snapshot could not be removed and was retained.");
    } else if (commitConfirmed) {
      error.stageDiagnostic = "Stage A COMMIT was confirmed; the snapshot was retained. Verify through Stage B.";
    } else {
      error.stageDiagnostic = "Stage A COMMIT was attempted but its outcome is uncertain; the snapshot was retained. Do not rerun prepare; use Stage B to inspect the seeded records.";
    }
    throw error;
  }
}

function readSnapshot(config) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(config.snapshotPath, "utf8"));
  } catch {
    throw new Error("Preservation snapshot is missing or malformed.");
  }
  const snapshot = verifySnapshotHmac(parsed, config.hmacKey);
  validateSnapshotStructure(snapshot);
  return snapshot;
}

async function expectConstraintFailure(client, sql, values) {
  await client.query("SAVEPOINT expected_constraint_failure");
  let rejected = false;
  try {
    await client.query(sql, values);
  } catch (error) {
    rejected = ["23503", "23505", "23514"].includes(error.code);
  }
  await client.query("ROLLBACK TO SAVEPOINT expected_constraint_failure");
  await client.query("RELEASE SAVEPOINT expected_constraint_failure");
  assert.equal(rejected, true, "expected a Phase 5 ownership or uniqueness constraint rejection");
}

async function verifyConstraints(client, fixtureIds) {
  const ownerA = crypto.randomUUID();
  const ownerB = crypto.randomUUID();
  await client.query("BEGIN");
  try {
    await client.query(`INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt") VALUES ($1, $2, 'test-only-hash', now()), ($3, $4, 'test-only-hash', now())`, [ownerA, `${ownerA}@phase5-preservation.test`, ownerB, `${ownerB}@phase5-preservation.test`]);
    const subjectA = crypto.randomUUID();
    const subjectB = crypto.randomUUID();
    await client.query(`INSERT INTO "Subject" ("id", "userId", "name", "updatedAt") VALUES ($1, $2, 'owned A', now()), ($3, $4, 'owned B', now())`, [subjectA, ownerA, subjectB, ownerB]);
    const ownedTaskA = crypto.randomUUID();
    const ownedTaskB = crypto.randomUUID();
    await client.query(`INSERT INTO "Task" ("id", "subjectId", "userId", "title", "updatedAt") VALUES ($1, $2, $3, 'same owner A', now()), ($4, $5, $6, 'same owner B', now())`, [ownedTaskA, subjectA, ownerA, ownedTaskB, subjectB, ownerB]);
    await client.query(`INSERT INTO "StudySession" ("id", "userId", "subjectId", "taskId", "taskSubjectId", "plannedDurationSeconds", "subjectNameAtStart", "taskTitleAtStart") VALUES ($1, $2, $3, $4, $3, 60, 'owned A', 'same owner task')`, [crypto.randomUUID(), ownerA, subjectA, ownedTaskA]);
    await expectConstraintFailure(client, `INSERT INTO "Task" ("id", "subjectId", "userId", "title", "updatedAt") VALUES ($1, $2, $3, 'cross owner', now())`, [crypto.randomUUID(), subjectB, ownerA]);
    await expectConstraintFailure(client, `INSERT INTO "StudySession" ("id", "userId", "subjectId", "plannedDurationSeconds") VALUES ($1, $2, $3, 60)`, [crypto.randomUUID(), ownerA, subjectB]);
    await expectConstraintFailure(client, `INSERT INTO "StudySession" ("id", "userId", "subjectId", "taskId", "taskSubjectId", "plannedDurationSeconds") VALUES ($1, $2, $3, $4, $5, 60)`, [crypto.randomUUID(), ownerA, subjectA, ownedTaskB, subjectB]);
    await expectConstraintFailure(client, `UPDATE "Subject" SET "userId" = $2 WHERE "id" = $1`, [fixtureIds.subject, ownerA]);

    const activeA = crypto.randomUUID();
    const activeB = crypto.randomUUID();
    await client.query(`INSERT INTO "StudySession" ("id", "userId", "plannedDurationSeconds") VALUES ($1, $2, 60)`, [activeA, ownerA]);
    await expectConstraintFailure(client, `INSERT INTO "StudySession" ("id", "userId", "plannedDurationSeconds") VALUES ($1, $2, 60)`, [crypto.randomUUID(), ownerA]);
    await client.query(`INSERT INTO "StudySession" ("id", "userId", "plannedDurationSeconds") VALUES ($1, $2, 60)`, [activeB, ownerB]);
    await expectConstraintFailure(client, `INSERT INTO "StudySession" ("id", "plannedDurationSeconds") VALUES ($1, 60)`, [crypto.randomUUID()]);
    await client.query("ROLLBACK");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  }
}

async function verify(client, identity, config) {
  let legacySnapshotMatched = false;
  try {
    const snapshot = readSnapshot(config);
    assert.deepEqual(snapshot.identity, identity, "Stage B is not connected to the Stage A PostgreSQL instance and database");
    const phase5State = await query(client, `
    SELECT to_regclass('"User"') IS NOT NULL AS has_user,
           to_regclass('"StudySession_one_in_progress_per_user"') IS NOT NULL AS has_user_index,
           to_regclass('"StudySession_one_legacy_in_progress"') IS NOT NULL AS has_legacy_index
  `);
    assert.equal(phase5State[0].has_user, true, "the Phase 5 migration must be applied before Stage B");
    assert.equal(phase5State[0].has_user_index, true);
    assert.equal(phase5State[0].has_legacy_index, true);
    const [subject] = await query(client, `
    SELECT (SELECT count(*) FROM "Subject" WHERE "id" = $1::uuid AND "userId" IS NULL) AS subject_ok,
           (SELECT count(*) FROM "Task" WHERE "id" = $2::uuid AND "userId" IS NULL) AS task_ok,
           (SELECT count(*) FROM "StudySession" WHERE "id" = ANY($3::uuid[]) AND "userId" IS NULL) AS sessions_ok
  `, [snapshot.ids.subject, snapshot.ids.task, [snapshot.ids.completedSession, snapshot.ids.activeSession]]);
    assert.equal(Number(subject.subject_ok), 1, "legacy Subject must remain ownerless");
    assert.equal(Number(subject.task_ok), 1, "legacy Task must remain ownerless");
    assert.equal(Number(subject.sessions_ok), 2, "legacy StudySessions must remain ownerless");
    const actual = await captureFixture(client, snapshot.ids);
    assert.deepEqual(actual, snapshot.fixture, "pre-Phase-5 legacy records, relationships, snapshots, checkpoints, or baseline changed");
    legacySnapshotMatched = true;
    await verifyConstraints(client, snapshot.ids);
    return snapshot;
  } catch (error) {
    error.stageDiagnostic = legacySnapshotMatched
      ? "Stage B confirmed the legacy snapshot match, but a Phase 5 constraint check failed; fixtures and snapshot were retained for inspection."
      : "Stage B did not confirm an exact match for the authenticated Stage A snapshot. The preservation outcome remains unverified; fixtures and snapshot were retained for inspection.";
    throw error;
  }
}

async function cleanupFixture(client, fixtureIds) {
  await client.query("BEGIN");
  try {
    await client.query(`DELETE FROM "StudySessionCheckpoint" WHERE "operationId" = $1::uuid`, [fixtureIds.checkpoint]);
    await client.query(`DELETE FROM "StudySession" WHERE "id" = ANY($1::uuid[])`, [[fixtureIds.completedSession, fixtureIds.activeSession]]);
    await client.query(`DELETE FROM "Task" WHERE "id" = $1::uuid`, [fixtureIds.task]);
    await client.query(`DELETE FROM "Subject" WHERE "id" = $1::uuid`, [fixtureIds.subject]);
    const baselineId = `phase5-preservation-${fixtureIds.baseline}`;
    await client.query(`DELETE FROM "LegacyStatisticsDailyCount" WHERE "baselineId" = $1`, [baselineId]);
    await client.query(`DELETE FROM "LegacyStatisticsBaseline" WHERE "id" = $1`, [baselineId]);
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  }
}

async function run(mode, config) {
  const generatedIds = Object.fromEntries([
    "subject", "task", "completedSession", "activeSession", "checkpoint", "baseline"
  ].map(key => [key, crypto.randomUUID()]));
  const client = new Client({ connectionString: config.target.connectionString, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const identity = await databaseIdentity(client, config);
    if (mode === "prepare") await prepare(client, identity, config, generatedIds);
    else {
      const snapshot = readSnapshot(config);
      await verify(client, identity, config);
      await cleanupFixture(client, snapshot.ids);
    }
    process.stdout.write(mode === "prepare"
      ? "Stage A complete: legacy fixtures and verified snapshot prepared; no migration was run.\n"
      : "Stage B complete: legacy fixtures matched the snapshot and Phase 5 constraints passed.\n");
  } catch (error) {
    const diagnostic = error?.stageDiagnostic;
    process.stderr.write(`${diagnostic || "Preservation stage failed. Review the test database and snapshot without printing credentials; no migration was run by this script."}\n`);
    process.exitCode = 1;
  } finally {
    try { await client.end(); } catch {}
  }
}

if (require.main === module) {
  const mode = process.argv[2];
  const config = requireConfiguration(mode);
  run(mode, config);
}

module.exports = {
  canonicalJson,
  resolveSnapshotPath,
  safeDigestEqual,
  snapshotHmac,
  validateHmacKey,
  validateSnapshotStructure,
  verifySnapshotHmac,
  writeSnapshotExclusive
};
