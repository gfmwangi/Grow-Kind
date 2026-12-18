"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach, test } = require("node:test");
const { importLegacyStatistics, parseImportTarget, validateLegacyData } = require("../statistics/legacy-import");

const directories = [];
afterEach(() => { for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

function sourceFile(contents) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "grow-kind-import-test-"));
  directories.push(directory);
  const sourcePath = path.join(directory, "sessions.json");
  fs.writeFileSync(sourcePath, contents);
  return { directory, sourcePath, original: fs.readFileSync(sourcePath) };
}

function fakePrisma() {
  let row = null;
  const client = {
    $transaction: async callback => callback({
      legacyStatisticsBaseline: {
        findUnique: async () => row,
        create: async ({ data }) => { row = { id: data.id, sourceSha256: data.sourceSha256, totalSessions: data.totalSessions, cutoverOn: data.cutoverOn, dailyCounts: data.dailyCounts.create }; return row; }
      }
    }),
    legacyStatisticsBaseline: { findUnique: async () => row }
  };
  return { client, getRow: () => row };
}

test("legacy aggregate validation preserves overall and daily values and reports mismatch", () => {
  const result = validateLegacyData({ totalSessions: 8, dailySessions: { "2026-12-17": 3, "2026-12-18": 2 } });
  assert.equal(result.totalSessions, 8);
  assert.equal(result.dailySessionsTotal, 5);
  assert.equal(result.totalSessions - result.dailySessionsTotal, 3);
});

test("legacy import makes and verifies a byte-identical backup, then imports transactionally and idempotently", async () => {
  const fixture = sourceFile('{\n  "totalSessions": 8,\n  "dailySessions": {"2026-12-17": 3}\n}\n');
  const { client, getRow } = fakePrisma();
  const now = new Date("2026-12-18T12:00:00.000Z");
  const first = await importLegacyStatistics({ sourcePath: fixture.sourcePath, prisma: client, cutoverOn: "2026-12-18", now });
  assert.equal(fs.readFileSync(first.backup.backupPath).compare(fixture.original), 0);
  assert.equal(fs.readFileSync(first.backup.checksumPath, "utf8").startsWith(crypto.createHash("sha256").update(fixture.original).digest("hex")), true);
  assert.equal(fs.readFileSync(fixture.sourcePath).compare(fixture.original), 0);
  assert.equal(first.discrepancy, 5);
  assert.equal(getRow().totalSessions, 8);
  assert.equal(getRow().dailyCounts[0].sessions, 3);

  const second = await importLegacyStatistics({ sourcePath: fixture.sourcePath, prisma: client, cutoverOn: "2026-12-18", now: new Date("2026-12-18T12:00:01.000Z") });
  assert.equal(second.replayed, true);
  assert.equal(getRow().totalSessions, 8);
});

test("malformed or unsupported legacy data fails after backup and before database writes", async () => {
  const fixture = sourceFile('{"totalSessions": 1, "dailySessions": {"2026-02-30": 1}}');
  const { client, getRow } = fakePrisma();
  await assert.rejects(importLegacyStatistics({ sourcePath: fixture.sourcePath, prisma: client, cutoverOn: "2026-12-18" }), /Unsupported dailySessions entry/);
  assert.equal(getRow(), null);
  const backupDirectory = path.join(fixture.directory, "backups");
  assert.equal(fs.readdirSync(backupDirectory).length, 1);
});

test("import target requires explicit database confirmation and a parseable URL", () => {
  assert.deepEqual(parseImportTarget("postgresql://private:secret@localhost:5432/grow_kind_test", "grow_kind_test"), {
    host: "localhost", database: "grow_kind_test"
  });
  assert.throws(() => parseImportTarget("postgresql://localhost:5432/grow_kind_dev", "grow_kind_test"), /must match/);
  assert.throws(() => parseImportTarget("postgresql://localhost:5432/grow_kind_test?dbname=grow_kind_dev", "grow_kind_test"), /redirect/);
  assert.throws(() => parseImportTarget("postgresql://db.example.test:5432/grow_kind_test", "grow_kind_test"), /loopback/);
  assert.throws(() => parseImportTarget("mysql://localhost:3306/grow_kind_test", "grow_kind_test"), /PostgreSQL/);
  assert.throws(() => parseImportTarget("invalid", "grow_kind_test"), /malformed/);
});
