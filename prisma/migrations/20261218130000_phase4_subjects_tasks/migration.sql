-- Add subjects and tasks without changing existing study-session behavior.
CREATE TYPE "TaskStatus" AS ENUM ('TODO', 'IN_PROGRESS', 'COMPLETED');
CREATE TYPE "TaskPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

CREATE TABLE "Subject" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Subject_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Subject_name_nonempty" CHECK (length(btrim("name")) > 0)
);

CREATE TABLE "Task" (
    "id" UUID NOT NULL,
    "subjectId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "priority" "TaskPriority" NOT NULL DEFAULT 'MEDIUM',
    "status" "TaskStatus" NOT NULL DEFAULT 'TODO',
    "dueDate" DATE,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Task_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Task_title_nonempty" CHECK (length(btrim("title")) > 0),
    CONSTRAINT "Task_completion_consistency" CHECK (
        ("status" = 'COMPLETED' AND "completedAt" IS NOT NULL)
        OR ("status" <> 'COMPLETED' AND "completedAt" IS NULL)
    ),
    CONSTRAINT "Task_subjectId_fkey" FOREIGN KEY ("subjectId")
        REFERENCES "Subject"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- The composite unique key is the target of the session task/subject foreign key.
CREATE UNIQUE INDEX "Task_id_subjectId_key" ON "Task"("id", "subjectId");
CREATE INDEX "Subject_name_idx" ON "Subject"("name");
CREATE INDEX "Task_subjectId_status_dueDate_id_idx"
    ON "Task"("subjectId", "status", "dueDate", "id");
CREATE INDEX "Task_status_dueDate_id_idx" ON "Task"("status", "dueDate", "id");

ALTER TABLE "StudySession"
    ADD COLUMN "subjectId" UUID,
    ADD COLUMN "taskId" UUID,
    ADD COLUMN "taskSubjectId" UUID,
    ADD COLUMN "subjectNameAtStart" TEXT,
    ADD COLUMN "taskTitleAtStart" TEXT;

-- Existing rows retain NULL associations and remain valid.
ALTER TABLE "StudySession"
    ADD CONSTRAINT "StudySession_subject_task_consistency" CHECK (
        ("taskId" IS NULL AND "taskSubjectId" IS NULL)
        OR (
            "taskId" IS NOT NULL
            AND "taskSubjectId" IS NOT NULL
            AND "subjectId" IS NOT NULL
            AND "taskSubjectId" = "subjectId"
        )
    );

ALTER TABLE "StudySession"
    ADD CONSTRAINT "StudySession_subjectId_fkey" FOREIGN KEY ("subjectId")
        REFERENCES "Subject"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- On task deletion only the task relation columns are cleared. The independent
-- subjectId and both historical snapshots are deliberately preserved.
ALTER TABLE "StudySession"
    ADD CONSTRAINT "StudySession_task_subject_fkey"
        FOREIGN KEY ("taskId", "taskSubjectId")
        REFERENCES "Task"("id", "subjectId")
        ON DELETE SET NULL ("taskId", "taskSubjectId")
        ON UPDATE RESTRICT;

CREATE INDEX "StudySession_subjectId_status_completedOn_idx"
    ON "StudySession"("subjectId", "status", "completedOn");
CREATE INDEX "StudySession_taskId_status_completedOn_idx"
    ON "StudySession"("taskId", "status", "completedOn");
