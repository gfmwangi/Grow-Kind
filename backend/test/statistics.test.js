"use strict";

const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { test } = require("node:test");
const { createStatisticsService } = require("../statistics/service");

const cursorSecret = "test-only-history-cursor-secret-with-32-bytes-minimum";
const USER_A = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER_B = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function signPayload(payload) {
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", cursorSecret).update(encodedPayload).digest("base64url");
  return `${encodedPayload}.${signature}`;
}

function changeCursorPayload(cursor, update) {
  const [encodedPayload] = cursor.split(".");
  const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  return signPayload(update(payload));
}

const rows = [
  { id: "00000000-0000-4000-8000-00000000000b", userId: USER_A, status: "COMPLETED", completedOn: new Date("2026-12-18T00:00:00Z"), endedAt: new Date("2026-12-18T11:00:00Z"), plannedDurationSeconds: 1500, actualDurationSeconds: 1500, activeDurationRemainderMilliseconds: 725, subjectId: "11111111-1111-4111-8111-111111111111", taskId: "22222222-2222-4222-8222-222222222222", taskSubjectId: "11111111-1111-4111-8111-111111111111", subjectNameAtStart: "Biology", taskTitleAtStart: "Read chapter" },
  { id: "00000000-0000-4000-8000-00000000000a", userId: USER_A, status: "COMPLETED", completedOn: new Date("2026-12-18T00:00:00Z"), endedAt: new Date("2026-12-18T10:00:00Z"), plannedDurationSeconds: 1500, actualDurationSeconds: 1499, activeDurationRemainderMilliseconds: 999 },
  { id: "00000000-0000-4000-8000-00000000000c", userId: USER_A, status: "ABANDONED", completedOn: new Date("2026-12-18T00:00:00Z"), endedAt: null, plannedDurationSeconds: 1500, actualDurationSeconds: 500, activeDurationRemainderMilliseconds: 0 }
];

function matches(row, where = {}) {
  if (where.status && row.status !== where.status) return false;
  if (where.userId !== undefined && row.userId !== where.userId) return false;
  const date = where.completedOn;
  if (date?.gte && row.completedOn < date.gte) return false;
  if (date?.lte && row.completedOn > date.lte) return false;
  if (where.OR && !where.OR.some(clause => {
    if (clause.completedOn?.lt) return row.completedOn < clause.completedOn.lt;
    if (clause.completedOn && clause.endedAt?.lt) return row.completedOn.getTime() === clause.completedOn.getTime() && row.endedAt < clause.endedAt.lt;
    if (clause.completedOn && clause.endedAt && clause.id?.lt) return row.completedOn.getTime() === clause.completedOn.getTime()
      && row.endedAt.getTime() === clause.endedAt.getTime() && row.id < clause.id.lt;
    return false;
  })) return false;
  return true;
}

function fakePrisma(sessionRows = rows, baseline = { totalSessions: 10, cutoverOn: new Date("2026-12-01T00:00:00Z"), dailyCounts: [
  { date: new Date("2026-12-18T00:00:00Z"), sessions: 7 },
  { date: new Date("2026-12-17T00:00:00Z"), sessions: 1 }
] }) {
  return {
    legacyStatisticsBaseline: {
      findUnique: async () => typeof baseline === "function" ? baseline() : baseline
    },
    studySession: {
      aggregate: async ({ where }) => {
        const selected = sessionRows.filter(row => matches(row, where));
        return { _sum: {
          actualDurationSeconds: selected.reduce((sum, row) => sum + row.actualDurationSeconds, 0),
          activeDurationRemainderMilliseconds: selected.reduce((sum, row) => sum + row.activeDurationRemainderMilliseconds, 0)
        } };
      },
      groupBy: async ({ where }) => {
        const groups = new Map();
        for (const row of sessionRows.filter(record => matches(record, where))) {
          const key = row.completedOn.toISOString();
          const group = groups.get(key) || { completedOn: row.completedOn, _count: { _all: 0 }, _sum: { actualDurationSeconds: 0, activeDurationRemainderMilliseconds: 0 } };
          group._count._all += 1;
          group._sum.actualDurationSeconds += row.actualDurationSeconds;
          group._sum.activeDurationRemainderMilliseconds += row.activeDurationRemainderMilliseconds;
          groups.set(key, group);
        }
        return [...groups.values()];
      },
      count: async ({ where }) => sessionRows.filter(row => matches(row, where)).length,
      findMany: async ({ where, take }) => sessionRows.filter(row => matches(row, where))
        .sort((left, right) => right.completedOn - left.completedOn || right.endedAt - left.endedAt || right.id.localeCompare(left.id))
        .slice(0, take)
    }
  };
}

test("statistics add preserved historical counts and completed PostgreSQL sessions while retaining duration remainders", async () => {
  const result = await createStatisticsService(fakePrisma()).getStatistics({ from: "2026-12-18", to: "2026-12-18" });
  assert.equal(result.totalSessions, 12);
  assert.equal(result.todaySessions, 9);
  assert.equal(result.actualStudyTimeMilliseconds, 3000724);
  assert.equal(result.historicalBaseline.dailySessionsTotal, 8);
  assert.equal(result.historicalBaseline.discrepancy, 2);
  assert.deepEqual(result.daily, [{ date: "2026-12-18", completedSessions: 9, actualStudyTimeMilliseconds: 3000724 }]);
});

test("history includes only completed PostgreSQL sessions in deterministic newest-first order", async () => {
  const service = createStatisticsService(fakePrisma(), { cursorSecret });
  const filters = { from: "2026-12-18", to: "2026-12-18" };
  const page = await service.getHistory({ ...filters, limit: 1, userId: USER_A });
  assert.equal(page.items.length, 1);
  assert.ok(page.items[0].id.endsWith("b"));
  assert.equal(page.items[0].actualDurationMilliseconds, 1500725);
  assert.equal(page.items[0].subjectNameAtStart, "Biology");
  assert.equal(page.items[0].taskTitleAtStart, "Read chapter");
  assert.equal(page.items[0].taskId, "22222222-2222-4222-8222-222222222222");
  assert.ok(page.nextCursor);
  const secondPage = await service.getHistory({ ...filters, limit: 1, cursor: page.nextCursor, userId: USER_A });
  assert.ok(secondPage.items[0].id.endsWith("a"));
  assert.equal(secondPage.nextCursor, null);
});

test("history rejects modified payloads, modified signatures, malformed cursors, and unsupported versions", async () => {
  const service = createStatisticsService(fakePrisma(), { cursorSecret });
  const filters = { from: "2026-12-18", to: "2026-12-18" };
  const first = await service.getHistory({ ...filters, limit: 1, userId: USER_A });
  const [payloadPart, signaturePart] = first.nextCursor.split(".");
  const modifiedPayload = `${Buffer.from(JSON.stringify({
    ...JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")), id: "tampered"
  })).toString("base64url")}.${signaturePart}`;
  const modifiedSignature = `${payloadPart}.${signaturePart[0] === "A" ? "B" : "A"}${signaturePart.slice(1)}`;
  const base64urlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const finalSignatureIndex = base64urlAlphabet.indexOf(signaturePart.at(-1));
  const nonCanonicalSignature = `${payloadPart}.${signaturePart.slice(0, -1)}${base64urlAlphabet[finalSignatureIndex ^ 1]}`;
  const unsupportedVersion = changeCursorPayload(first.nextCursor, payload => ({ ...payload, version: 2 }));

  for (const cursor of [modifiedPayload, modifiedSignature, nonCanonicalSignature, "not-a-cursor", unsupportedVersion]) {
    assert.deepEqual(await service.getHistory({ ...filters, limit: 1, cursor, userId: USER_A }), { error: "cursor is malformed." });
  }
});

test("history cursor is bound to the exact date filters that created it", async () => {
  const service = createStatisticsService(fakePrisma(), { cursorSecret });
  const originalFilters = { from: "2026-12-18", to: "2026-12-18" };
  const first = await service.getHistory({ ...originalFilters, limit: 1, userId: USER_A });

  const exactRange = await service.getHistory({ ...originalFilters, limit: 1, cursor: first.nextCursor, userId: USER_A });
  assert.ok(exactRange.items[0].id.endsWith("a"));
  assert.deepEqual(await service.getHistory({ from: "2026-12-17", to: "2026-12-18", limit: 1, cursor: first.nextCursor, userId: USER_A }), {
    error: "cursor is malformed."
  });
  assert.deepEqual(await service.getHistory({ limit: 1, cursor: first.nextCursor, userId: USER_A }), { error: "cursor is malformed." });
});

test("history pagination uses ID as a stable tie-breaker when completion date and end time match", async () => {
  const tiedRows = [
    rows[0],
    { ...rows[1], id: "00000000-0000-4000-8000-00000000000a" },
    { ...rows[1], id: "00000000-0000-4000-8000-00000000000e" },
    rows[2]
  ];
  const service = createStatisticsService(fakePrisma(tiedRows), { cursorSecret });
  const filters = { from: "2026-12-18", to: "2026-12-18", limit: 1 };
  const first = await service.getHistory({ ...filters, userId: USER_A });
  const second = await service.getHistory({ ...filters, cursor: first.nextCursor, userId: USER_A });
  const third = await service.getHistory({ ...filters, cursor: second.nextCursor, userId: USER_A });

  assert.deepEqual([first.items[0].id.slice(-1), second.items[0].id.slice(-1), third.items[0].id.slice(-1)], ["b", "e", "a"]);
});

test("personal statistics include only the authenticated user's completed PostgreSQL sessions", async () => {
  const userRows = [
    ...rows,
    { ...rows[1], id: "00000000-0000-4000-8000-00000000000d", userId: USER_B, actualDurationSeconds: 900 },
    { ...rows[1], id: "00000000-0000-4000-8000-00000000000e", userId: null, actualDurationSeconds: 800 },
    { ...rows[1], id: "00000000-0000-4000-8000-00000000000f", userId: USER_A, status: "IN_PROGRESS", actualDurationSeconds: 700 }
  ];
  const service = createStatisticsService(fakePrisma(userRows, () => {
    throw new Error("Personal statistics must not read the shared legacy baseline.");
  }));
  const userA = await service.getStatistics({ from: "2026-12-18", to: "2026-12-18", userId: USER_A });
  const userB = await service.getStatistics({ from: "2026-12-18", to: "2026-12-18", userId: USER_B });

  assert.equal(userA.totalSessions, 2);
  assert.equal(userA.postgresCompletedSessions, 2);
  assert.equal(userA.actualStudyTimeMilliseconds, 3000724);
  assert.equal(userA.historicalBaseline, null);
  assert.deepEqual(userA.daily, [{ date: "2026-12-18", completedSessions: 2, actualStudyTimeMilliseconds: 3000724 }]);
  assert.equal(userB.totalSessions, 1);
  assert.equal(userB.postgresCompletedSessions, 1);
  assert.equal(userB.actualStudyTimeMilliseconds, 900999);
  assert.deepEqual(userB.daily, [{ date: "2026-12-18", completedSessions: 1, actualStudyTimeMilliseconds: 900999 }]);
});

test("personal history excludes other owners and ownerless sessions and binds cursors to the user", async () => {
  const userRows = [
    ...rows,
    { ...rows[1], id: "00000000-0000-4000-8000-00000000000d", userId: USER_B, endedAt: new Date("2026-12-18T12:00:00Z") },
    { ...rows[1], id: "00000000-0000-4000-8000-00000000000e", userId: null, endedAt: new Date("2026-12-18T13:00:00Z") }
  ];
  const service = createStatisticsService(fakePrisma(userRows), { cursorSecret });
  const filters = { from: "2026-12-18", to: "2026-12-18", limit: 1 };
  const first = await service.getHistory({ ...filters, userId: USER_A });
  assert.ok(first.items[0].id.endsWith("b"));
  assert.ok(first.nextCursor);

  const second = await service.getHistory({ ...filters, cursor: first.nextCursor, userId: USER_A });
  assert.ok(second.items[0].id.endsWith("a"));
  assert.equal(second.nextCursor, null);
  assert.deepEqual(await service.getHistory({ ...filters, cursor: first.nextCursor, userId: USER_B }), {
    error: "cursor is malformed."
  });

  const userB = await service.getHistory({ ...filters, userId: USER_B });
  assert.equal(userB.items.length, 1);
  assert.ok(userB.items[0].id.endsWith("d"));
});
