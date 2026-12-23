BEGIN;
-- AlterTable
ALTER TABLE "Subject" ADD COLUMN     "userId" UUID;

-- AlterTable
ALTER TABLE "Task" ADD COLUMN     "userId" UUID;

-- AlterTable
ALTER TABLE "StudySession" ADD COLUMN     "userId" UUID;

-- CreateTable
CREATE TABLE "User" (
    "id" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "emailVerifiedAt" TIMESTAMPTZ(3),
    "disabledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthSession" (
    "id" UUID NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idleExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "absoluteExpiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "AuthSession_tokenHash_key" ON "AuthSession"("tokenHash");

-- CreateIndex
CREATE INDEX "AuthSession_userId_revokedAt_idx" ON "AuthSession"("userId", "revokedAt");

-- CreateIndex
CREATE INDEX "AuthSession_idleExpiresAt_idx" ON "AuthSession"("idleExpiresAt");

-- CreateIndex
CREATE INDEX "AuthSession_absoluteExpiresAt_idx" ON "AuthSession"("absoluteExpiresAt");

-- CreateIndex
CREATE INDEX "Subject_userId_name_id_idx" ON "Subject"("userId", "name", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Subject_id_userId_key" ON "Subject"("id", "userId");

-- CreateIndex
CREATE INDEX "Task_subjectId_userId_idx" ON "Task"("subjectId", "userId");

-- CreateIndex
CREATE INDEX "Task_userId_subjectId_status_dueDate_id_idx" ON "Task"("userId", "subjectId", "status", "dueDate", "id");

-- CreateIndex
CREATE INDEX "Task_userId_status_dueDate_id_idx" ON "Task"("userId", "status", "dueDate", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Task_id_subjectId_userId_key" ON "Task"("id", "subjectId", "userId");

-- CreateIndex
CREATE INDEX "StudySession_userId_status_startedAt_idx" ON "StudySession"("userId", "status", "startedAt");

-- CreateIndex
CREATE INDEX "StudySession_userId_status_completedOn_endedAt_id_idx" ON "StudySession"("userId", "status", "completedOn", "endedAt", "id");

-- CreateIndex
CREATE INDEX "StudySession_subjectId_userId_idx" ON "StudySession"("subjectId", "userId");

-- CreateIndex
CREATE INDEX "StudySession_taskId_taskSubjectId_userId_idx" ON "StudySession"("taskId", "taskSubjectId", "userId");

-- CreateIndex
CREATE INDEX "StudySession_userId_subjectId_status_completedOn_idx" ON "StudySession"("userId", "subjectId", "status", "completedOn");

-- CreateIndex
CREATE INDEX "StudySession_userId_taskId_status_completedOn_idx" ON "StudySession"("userId", "taskId", "status", "completedOn");

-- AddForeignKey
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Subject" ADD CONSTRAINT "Subject_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_subjectId_userId_fkey" FOREIGN KEY ("subjectId", "userId") REFERENCES "Subject"("id", "userId") ON DELETE NO ACTION ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Task" ADD CONSTRAINT "Task_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StudySession" ADD CONSTRAINT "StudySession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StudySession" ADD CONSTRAINT "StudySession_subjectId_userId_fkey" FOREIGN KEY ("subjectId", "userId") REFERENCES "Subject"("id", "userId") ON DELETE NO ACTION ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "StudySession" ADD CONSTRAINT "StudySession_taskId_taskSubjectId_userId_fkey" FOREIGN KEY ("taskId", "taskSubjectId", "userId") REFERENCES "Task"("id", "subjectId", "userId") ON DELETE NO ACTION ON UPDATE RESTRICT;

-- Preserve canonical email storage even when writes bypass application validation.
ALTER TABLE "User"
    ADD CONSTRAINT "User_email_normalized_check"
    CHECK ("email" = lower("email") AND "email" = btrim("email", E' \t\n\r') AND length("email") > 0);

-- Expiry durations are enforced by the authentication service; the database
-- guarantees that idle expiry cannot outlive the absolute expiry.
ALTER TABLE "AuthSession"
    ADD CONSTRAINT "AuthSession_expiry_order_check"
    CHECK ("idleExpiresAt" <= "absoluteExpiresAt");

-- Ownership is nullable for all pre-authentication records. These checks make
-- cross-owner links invalid while allowing the legacy all-null case.
CREATE FUNCTION "grow_kind_check_task_subject_owner"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    parent_user_id UUID;
BEGIN
    SELECT s."userId" INTO parent_user_id
    FROM "Subject" AS s
    WHERE s."id" = NEW."subjectId"
    FOR KEY SHARE;

    -- The foreign key reports a missing subject; this trigger checks ownership.
    IF FOUND AND NEW."userId" IS DISTINCT FROM parent_user_id THEN
        RAISE EXCEPTION 'Task and Subject must have matching ownership'
            USING ERRCODE = '23514', CONSTRAINT = 'Task_subject_owner_match';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "Task_check_subject_owner"
BEFORE INSERT OR UPDATE OF "subjectId", "userId" ON "Task"
FOR EACH ROW EXECUTE FUNCTION "grow_kind_check_task_subject_owner"();

CREATE FUNCTION "grow_kind_check_study_session_owners"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    parent_user_id UUID;
    parent_subject_id UUID;
BEGIN
    IF NEW."subjectId" IS NOT NULL THEN
        SELECT s."userId" INTO parent_user_id
        FROM "Subject" AS s
        WHERE s."id" = NEW."subjectId"
        FOR KEY SHARE;

        IF FOUND AND NEW."userId" IS DISTINCT FROM parent_user_id THEN
            RAISE EXCEPTION 'StudySession and Subject must have matching ownership'
                USING ERRCODE = '23514', CONSTRAINT = 'StudySession_subject_owner_match';
        END IF;
    END IF;

    IF NEW."taskId" IS NOT NULL THEN
        SELECT t."userId", t."subjectId"
        INTO parent_user_id, parent_subject_id
        FROM "Task" AS t
        WHERE t."id" = NEW."taskId"
        FOR KEY SHARE;

        IF FOUND THEN
            IF NEW."userId" IS DISTINCT FROM parent_user_id THEN
                RAISE EXCEPTION 'StudySession and Task must have matching ownership'
                    USING ERRCODE = '23514', CONSTRAINT = 'StudySession_task_owner_match';
            END IF;
            IF NEW."taskSubjectId" IS DISTINCT FROM parent_subject_id THEN
                RAISE EXCEPTION 'StudySession task subject does not match Task subject'
                    USING ERRCODE = '23514', CONSTRAINT = 'StudySession_task_subject_match';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER "StudySession_check_association_owners"
BEFORE INSERT OR UPDATE OF "userId", "subjectId", "taskId", "taskSubjectId" ON "StudySession"
FOR EACH ROW EXECUTE FUNCTION "grow_kind_check_study_session_owners"();

-- Legacy NULL ownership remains valid and ordinary updates remain possible.
-- Ownership can only be set at creation and cannot later be transferred/cleared.
CREATE FUNCTION "grow_kind_reject_owner_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."userId" IS DISTINCT FROM OLD."userId" THEN
        RAISE EXCEPTION 'Record ownership is immutable after creation'
            USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_userId_immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "Subject_owner_immutable"
BEFORE UPDATE OF "userId" ON "Subject"
FOR EACH ROW EXECUTE FUNCTION "grow_kind_reject_owner_change"();

CREATE TRIGGER "Task_owner_immutable"
BEFORE UPDATE OF "userId" ON "Task"
FOR EACH ROW EXECUTE FUNCTION "grow_kind_reject_owner_change"();

CREATE TRIGGER "StudySession_owner_immutable"
BEFORE UPDATE OF "userId" ON "StudySession"
FOR EACH ROW EXECUTE FUNCTION "grow_kind_reject_owner_change"();

-- Replace the deployment-wide rule. Legacy ownerless IN_PROGRESS rows remain
-- outside this partial index; each authenticated user may have one active row.
DROP INDEX "StudySession_one_in_progress_per_deployment";
CREATE UNIQUE INDEX "StudySession_one_in_progress_per_user"
    ON "StudySession" ("userId")
    WHERE "status" = 'IN_PROGRESS' AND "userId" IS NOT NULL;
CREATE UNIQUE INDEX "StudySession_one_legacy_in_progress"
    ON "StudySession" ((1))
    WHERE "status" = 'IN_PROGRESS' AND "userId" IS NULL;

-- Deliberately do not reject ownerless inserts here: old application instances
-- may still be running. A coordinated later cutover must add that guard after
-- all pre-authentication writers have stopped.
COMMIT;
