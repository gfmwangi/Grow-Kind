CREATE TABLE "LegacyStatisticsBaseline" (
    "id" VARCHAR(64) NOT NULL DEFAULT 'legacy-json-v1',
    "sourceSha256" CHAR(64) NOT NULL,
    "totalSessions" INTEGER NOT NULL,
    "cutoverOn" DATE NOT NULL,
    "importedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LegacyStatisticsBaseline_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LegacyStatisticsBaseline_sourceSha256_key" UNIQUE ("sourceSha256"),
    CONSTRAINT "LegacyStatisticsBaseline_totalSessions_check" CHECK ("totalSessions" >= 0)
);

CREATE TABLE "LegacyStatisticsDailyCount" (
    "baselineId" VARCHAR(64) NOT NULL,
    "date" DATE NOT NULL,
    "sessions" INTEGER NOT NULL,

    CONSTRAINT "LegacyStatisticsDailyCount_pkey" PRIMARY KEY ("baselineId", "date"),
    CONSTRAINT "LegacyStatisticsDailyCount_sessions_check" CHECK ("sessions" >= 0),
    CONSTRAINT "LegacyStatisticsDailyCount_baselineId_fkey"
        FOREIGN KEY ("baselineId") REFERENCES "LegacyStatisticsBaseline"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "LegacyStatisticsDailyCount_date_idx" ON "LegacyStatisticsDailyCount"("date");
CREATE INDEX "StudySession_status_completedOn_endedAt_id_idx"
    ON "StudySession"("status", "completedOn", "endedAt", "id");
