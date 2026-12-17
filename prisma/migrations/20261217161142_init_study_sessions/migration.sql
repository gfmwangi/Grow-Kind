-- CreateEnum
CREATE TYPE "StudySessionStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'ABANDONED');

-- CreateTable
CREATE TABLE "StudySession" (
    "id" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMPTZ(3),
    "plannedDurationSeconds" INTEGER NOT NULL,
    "actualDurationSeconds" INTEGER NOT NULL DEFAULT 0,
    "activeDurationRemainderMilliseconds" INTEGER NOT NULL DEFAULT 0,
    "activeSegmentStartedAt" TIMESTAMPTZ(3),
    "status" "StudySessionStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "completedOn" DATE,
    "version" INTEGER NOT NULL DEFAULT 0,
    "checkpointSequence" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StudySession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StudySessionCheckpoint" (
    "operationId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "accruedMilliseconds" INTEGER NOT NULL,
    "checkpointAt" TIMESTAMPTZ(3) NOT NULL,
    "resultingVersion" INTEGER NOT NULL,

    CONSTRAINT "StudySessionCheckpoint_pkey" PRIMARY KEY ("operationId")
);

-- CreateIndex
CREATE INDEX "StudySession_status_startedAt_idx" ON "StudySession"("status", "startedAt");

-- CreateIndex
CREATE INDEX "StudySession_status_completedOn_idx" ON "StudySession"("status", "completedOn");

-- CreateIndex
CREATE UNIQUE INDEX "StudySessionCheckpoint_sessionId_sequence_key" ON "StudySessionCheckpoint"("sessionId", "sequence");

-- AddForeignKey
ALTER TABLE "StudySessionCheckpoint" ADD CONSTRAINT "StudySessionCheckpoint_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "StudySession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Enforce valid study session values
ALTER TABLE "StudySession"
ADD CONSTRAINT "StudySession_plannedDuration_positive"
CHECK ("plannedDurationSeconds" > 0);

ALTER TABLE "StudySession"
ADD CONSTRAINT "StudySession_actualDuration_nonnegative"
CHECK ("actualDurationSeconds" >= 0);

ALTER TABLE "StudySession"
ADD CONSTRAINT "StudySession_remainder_valid"
CHECK ("activeDurationRemainderMilliseconds" BETWEEN 0 AND 999);

ALTER TABLE "StudySession"
ADD CONSTRAINT "StudySession_version_nonnegative"
CHECK ("version" >= 0);

ALTER TABLE "StudySession"
ADD CONSTRAINT "StudySession_checkpointSequence_nonnegative"
CHECK ("checkpointSequence" >= 0);

-- Enforce valid session lifecycle timestamps
ALTER TABLE "StudySession"
ADD CONSTRAINT "StudySession_status_consistency"
CHECK (
    (
        "status" = 'IN_PROGRESS'
        AND "endedAt" IS NULL
        AND "completedOn" IS NULL
    )
    OR
    (
        "status" = 'COMPLETED'
        AND "endedAt" IS NOT NULL
        AND "completedOn" IS NOT NULL
        AND "activeSegmentStartedAt" IS NULL
    )
    OR
    (
        "status" = 'ABANDONED'
        AND "endedAt" IS NOT NULL
        AND "completedOn" IS NULL
        AND "activeSegmentStartedAt" IS NULL
    )
);

-- Ensure completed sessions meet their planned duration
ALTER TABLE "StudySession"
ADD CONSTRAINT "StudySession_completion_duration_valid"
CHECK (
    "status" <> 'COMPLETED'
    OR (
        "actualDurationSeconds"::BIGINT * 1000
        + "activeDurationRemainderMilliseconds"::BIGINT
        >= "plannedDurationSeconds"::BIGINT * 1000
    )
);

-- Enforce valid checkpoint values
ALTER TABLE "StudySessionCheckpoint"
ADD CONSTRAINT "StudySessionCheckpoint_sequence_positive"
CHECK ("sequence" > 0);

ALTER TABLE "StudySessionCheckpoint"
ADD CONSTRAINT "StudySessionCheckpoint_accruedMilliseconds_nonnegative"
CHECK ("accruedMilliseconds" >= 0);

ALTER TABLE "StudySessionCheckpoint"
ADD CONSTRAINT "StudySessionCheckpoint_resultingVersion_positive"
CHECK ("resultingVersion" > 0);

-- Allow only one unfinished session per deployment
CREATE UNIQUE INDEX "StudySession_one_in_progress_per_deployment"
ON "StudySession" ("status")
WHERE "status" = 'IN_PROGRESS';
