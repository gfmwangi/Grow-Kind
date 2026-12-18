"use strict";

const path = require("node:path");
const { disconnectPrismaClient, getPrismaClient } = require("../db/prisma-client");
const { importLegacyStatistics, parseImportTarget } = require("../statistics/legacy-import");

async function main() {
  const targetIndex = process.argv.indexOf("--confirm-target");
  const targetConfirmation = targetIndex >= 0 ? process.argv[targetIndex + 1] : null;
  const cutoverIndex = process.argv.indexOf("--cutover-on");
  const cutoverOn = cutoverIndex >= 0 ? process.argv[cutoverIndex + 1] : null;
  const target = parseImportTarget(process.env.DATABASE_URL, targetConfirmation);
  if (!cutoverOn) throw new Error("Supply the operational cutover date with --cutover-on YYYY-MM-DD.");
  const result = await importLegacyStatistics({
    sourcePath: process.env.GROW_KIND_DATA_FILE || path.join(__dirname, "..", "data", "sessions.json"),
    backupRoot: path.join(__dirname, "..", "data", "backups"),
    prisma: getPrismaClient(),
    cutoverOn
  });
  console.log(JSON.stringify({
    databaseHost: target.host,
    database: target.database,
    imported: result.imported,
    replayed: result.replayed,
    backupPath: result.backup.backupPath,
    sha256: result.backup.sha256,
    totalSessions: result.totalSessions,
    dailySessionsTotal: result.dailySessionsTotal,
    discrepancy: result.discrepancy
  }, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(async () => {
  await disconnectPrismaClient().catch(() => {});
});
