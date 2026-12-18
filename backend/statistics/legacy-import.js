"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_POSTGRES_INTEGER = 2147483647;
const BASELINE_ID = "legacy-json-v1";

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateLegacyData(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "dailySessions,totalSessions") {
    throw new Error("Legacy JSON must contain exactly totalSessions and dailySessions.");
  }
  const validCount = count => Number.isSafeInteger(count) && count >= 0 && count <= MAX_POSTGRES_INTEGER;
  if (!validCount(value.totalSessions)) {
    throw new Error("totalSessions must be a non-negative PostgreSQL integer.");
  }
  if (!value.dailySessions || typeof value.dailySessions !== "object" || Array.isArray(value.dailySessions)) {
    throw new Error("dailySessions must be an object keyed by YYYY-MM-DD dates.");
  }
  const daily = [];
  for (const [date, sessions] of Object.entries(value.dailySessions)) {
    if (!isCalendarDate(date) || !validCount(sessions)) {
      throw new Error(`Unsupported dailySessions entry: ${date}.`);
    }
    daily.push({ date, sessions });
  }
  const dailySessionsTotal = daily.reduce((sum, row) => sum + row.sessions, 0);
  if (!Number.isSafeInteger(dailySessionsTotal)) {
    throw new Error("The sum of dailySessions exceeds the supported exact integer range.");
  }
  return {
    totalSessions: value.totalSessions,
    dailySessions: daily.sort((left, right) => left.date.localeCompare(right.date)),
    dailySessionsTotal
  };
}

function createVerifiedBackup(sourcePath, { fsImpl = fs, now = new Date(), backupRoot } = {}) {
  const bytes = fsImpl.readFileSync(sourcePath);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const directory = path.join(backupRoot || path.join(path.dirname(sourcePath), "backups"), `phase-3.5-legacy-${now.toISOString().replace(/[-:.]/g, "").replace(/Z$/, "Z")}`);
  fsImpl.mkdirSync(directory, { recursive: true });
  const backupPath = path.join(directory, path.basename(sourcePath));
  const checksumPath = `${backupPath}.sha256`;
  if (fsImpl.existsSync(backupPath) || fsImpl.existsSync(checksumPath)) {
    throw new Error("Backup path already exists; refusing to overwrite a previous backup.");
  }
  fsImpl.writeFileSync(backupPath, bytes, { flag: "wx" });
  const backupHash = crypto.createHash("sha256").update(fsImpl.readFileSync(backupPath)).digest("hex");
  if (backupHash !== sha256) throw new Error("Backup checksum verification failed.");
  fsImpl.writeFileSync(checksumPath, `${sha256}  ${path.basename(sourcePath)}\n`, { flag: "wx" });
  return { backupPath, checksumPath, sha256, sourceBytes: bytes };
}

function parseImportTarget(databaseUrl, confirmedDatabase) {
  if (typeof databaseUrl !== "string" || !databaseUrl) throw new Error("DATABASE_URL must be explicitly set in the process environment.");
  let parsed;
  try { parsed = new URL(databaseUrl); } catch { throw new Error("DATABASE_URL is malformed."); }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use PostgreSQL.");
  }
  const redirectingParameters = new Set(["database", "dbname", "host", "hostaddr", "service"]);
  if ([...parsed.searchParams.keys()].some(parameter => redirectingParameters.has(parameter.toLowerCase()))) {
    throw new Error("DATABASE_URL must not contain parameters that can redirect the database target.");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!new Set(["localhost", "127.0.0.1", "::1"]).has(host)) {
    throw new Error("Legacy import is restricted to a loopback PostgreSQL host.");
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!database || confirmedDatabase !== database) {
    throw new Error("Explicit --confirm-target <database-name> must match the DATABASE_URL database.");
  }
  return { host, database };
}

async function importLegacyStatistics({ sourcePath, prisma, cutoverOn, fsImpl = fs, now = new Date(), backupRoot }) {
  const backup = createVerifiedBackup(sourcePath, { fsImpl, now, backupRoot });
  let parsed;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(backup.sourceBytes);
    parsed = JSON.parse(decoded);
  }
  catch { throw new Error(`Legacy JSON is malformed. Backup preserved at ${backup.backupPath}; manual review is required.`); }
  const data = validateLegacyData(parsed);
  if (!isCalendarDate(cutoverOn)) throw new Error("cutoverOn must be a valid YYYY-MM-DD date.");
  const discrepancy = data.totalSessions - data.dailySessionsTotal;
  const createData = {
    id: BASELINE_ID,
    sourceSha256: backup.sha256,
    totalSessions: data.totalSessions,
    cutoverOn: new Date(`${cutoverOn}T00:00:00.000Z`),
    dailyCounts: { create: data.dailySessions.map(row => ({
      date: new Date(`${row.date}T00:00:00.000Z`), sessions: row.sessions
    })) }
  };

  try {
    const result = await prisma.$transaction(async tx => {
      const existing = await tx.legacyStatisticsBaseline.findUnique({ where: { id: BASELINE_ID } });
      if (existing) {
        if (existing.sourceSha256 === backup.sha256) return { imported: false, replayed: true };
        throw new Error("A different legacy statistics baseline already exists; manual review is required.");
      }
      await tx.legacyStatisticsBaseline.create({ data: createData });
      return { imported: true, replayed: false };
    }, { isolationLevel: "Serializable" });
    return { ...result, backup, totalSessions: data.totalSessions, dailySessionsTotal: data.dailySessionsTotal, discrepancy };
  } catch (error) {
    if (error?.code === "P2002") {
      const existing = await prisma.legacyStatisticsBaseline.findUnique({ where: { id: BASELINE_ID } }).catch(() => null);
      if (existing?.sourceSha256 === backup.sha256) {
        return { imported: false, replayed: true, backup, totalSessions: data.totalSessions, dailySessionsTotal: data.dailySessionsTotal, discrepancy };
      }
    }
    throw error;
  }
}

module.exports = { createVerifiedBackup, importLegacyStatistics, parseImportTarget, validateLegacyData };
