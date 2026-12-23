"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { validateIntegrationDatabaseUrl } = require("../test-support/postgres-test-database");

// Validate both explicitly supplied targets before importing a database driver.
// Use two separately provisioned disposable loopback clusters, each exposing
// only a grow_kind_test database: one already migrated, one pre-Phase-5.
const migratedTarget = validateIntegrationDatabaseUrl(process.env.DATABASE_URL);
const rollbackTarget = validateIntegrationDatabaseUrl(process.env.PHASE5_ROLLBACK_DATABASE_URL);
const migratedUrl = new URL(migratedTarget.connectionString);
const rollbackUrl = new URL(rollbackTarget.connectionString);
if (migratedUrl.host === rollbackUrl.host) {
  throw new Error("Phase 5 migration and rollback tests require separate disposable PostgreSQL endpoints.");
}

const { Client } = require("pg");
const migrationPath = path.resolve(__dirname, "../../prisma/migrations/20261220100000_phase5_auth_ownership/migration.sql");

async function scalar(client, sql, values = []) {
  const result = await client.query(sql, values);
  return result.rows[0]?.value ?? null;
}

test("an injected failure rolls back every Phase 5 migration object and preserves the old active index", async () => {
  const client = new Client({ connectionString: rollbackTarget.connectionString });
  await client.connect();
  try {
    const hasMigrationLedger = await scalar(client, `SELECT to_regclass('"_prisma_migrations"')::text AS value`);
    if (hasMigrationLedger) {
      assert.equal(await scalar(client,
        "SELECT count(*)::text AS value FROM \"_prisma_migrations\" WHERE migration_name = $1",
        ["20261220100000_phase5_auth_ownership"]), "0");
    }
    assert.equal(await scalar(client, `SELECT to_regclass('"StudySession_one_in_progress_per_deployment"')::text AS value`),
      "StudySession_one_in_progress_per_deployment");
    assert.equal(await scalar(client, `
      SELECT count(*)::text AS value FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'userId'
        AND table_name IN ('Subject', 'Task', 'StudySession')
    `), "0");
    for (const relation of [
      "User", "AuthSession", "User_email_key", "AuthSession_tokenHash_key",
      "AuthSession_userId_revokedAt_idx", "AuthSession_idleExpiresAt_idx", "AuthSession_absoluteExpiresAt_idx",
      "Subject_userId_name_id_idx", "Subject_id_userId_key", "Task_subjectId_userId_idx",
      "Task_userId_subjectId_status_dueDate_id_idx", "Task_userId_status_dueDate_id_idx",
      "Task_id_subjectId_userId_key", "StudySession_userId_status_startedAt_idx",
      "StudySession_userId_status_completedOn_endedAt_id_idx", "StudySession_subjectId_userId_idx",
      "StudySession_taskId_taskSubjectId_userId_idx", "StudySession_userId_subjectId_status_completedOn_idx",
      "StudySession_userId_taskId_status_completedOn_idx", "StudySession_one_in_progress_per_user",
      "StudySession_one_legacy_in_progress"
    ]) {
      assert.equal(await scalar(client, "SELECT to_regclass($1)::text AS value", [`\"${relation}\"`]), null,
        `${relation} must not exist before the test migration`);
    }
    assert.equal(await scalar(client, `SELECT to_regclass('"User"')::text AS value`), null);

    const source = fs.readFileSync(migrationPath, "utf8");
    assert.match(source, /^BEGIN;\s/m);
    assert.match(source, /COMMIT;\s*$/);
    const injected = source.replace(/\nCOMMIT;\s*$/i,
      "\nSELECT 1 / 0; -- controlled failure injected by this test only\nCOMMIT;\n");
    assert.notEqual(injected, source);

    await assert.rejects(client.query(injected), error => error.code === "22012");
    await client.query("ROLLBACK");

    assert.equal(await scalar(client, `SELECT to_regclass('"StudySession_one_in_progress_per_deployment"')::text AS value`),
      "StudySession_one_in_progress_per_deployment");
    for (const relation of [
      "User", "AuthSession", "User_email_key", "AuthSession_tokenHash_key",
      "AuthSession_userId_revokedAt_idx", "AuthSession_idleExpiresAt_idx", "AuthSession_absoluteExpiresAt_idx",
      "Subject_userId_name_id_idx", "Subject_id_userId_key", "Task_subjectId_userId_idx",
      "Task_userId_subjectId_status_dueDate_id_idx", "Task_userId_status_dueDate_id_idx",
      "Task_id_subjectId_userId_key", "StudySession_userId_status_startedAt_idx",
      "StudySession_userId_status_completedOn_endedAt_id_idx", "StudySession_subjectId_userId_idx",
      "StudySession_taskId_taskSubjectId_userId_idx", "StudySession_userId_subjectId_status_completedOn_idx",
      "StudySession_userId_taskId_status_completedOn_idx", "StudySession_one_in_progress_per_user",
      "StudySession_one_legacy_in_progress"
    ]) {
      assert.equal(await scalar(client, "SELECT to_regclass($1)::text AS value", [`\"${relation}\"`]), null, `${relation} must be rolled back`);
    }
    const ownerColumns = await scalar(client, `
      SELECT count(*)::text AS value FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'userId'
        AND table_name IN ('Subject', 'Task', 'StudySession')
    `);
    assert.equal(ownerColumns, "0");
    const phase5Functions = await scalar(client, `
      SELECT count(*)::text AS value FROM pg_proc
      WHERE proname IN ('grow_kind_check_task_subject_owner',
        'grow_kind_check_study_session_owners', 'grow_kind_reject_owner_change')
    `);
    assert.equal(phase5Functions, "0");
    const phase5Triggers = await scalar(client, `
      SELECT count(*)::text AS value FROM pg_trigger
      WHERE NOT tgisinternal AND tgname IN ('Task_check_subject_owner',
        'StudySession_check_association_owners', 'Subject_owner_immutable',
        'Task_owner_immutable', 'StudySession_owner_immutable')
    `);
    assert.equal(phase5Triggers, "0");
    const phase5Constraints = await scalar(client, `
      SELECT count(*)::text AS value FROM pg_constraint
      WHERE conname IN ('User_email_normalized_check', 'AuthSession_expiry_order_check',
        'AuthSession_userId_fkey', 'Subject_userId_fkey', 'Task_subjectId_userId_fkey',
        'Task_userId_fkey', 'StudySession_userId_fkey', 'StudySession_subjectId_userId_fkey',
        'StudySession_taskId_taskSubjectId_userId_fkey')
    `);
    assert.equal(phase5Constraints, "0");
    // This test runs the injected SQL copy directly, not Prisma Migrate. It
    // confirms no ledger row is created by the failed SQL transaction; the
    // Prisma engine's failed-migration bookkeeping still needs a separately
    // authorized disposable migration-runner check.
    if (hasMigrationLedger) {
      assert.equal(await scalar(client,
        "SELECT count(*)::text AS value FROM \"_prisma_migrations\" WHERE migration_name = $1",
        ["20261220100000_phase5_auth_ownership"]), "0");
    }
  } finally {
    await client.end();
  }
});
