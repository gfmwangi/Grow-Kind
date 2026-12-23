"use strict";

const { conflict, invalid, notFound } = require("../resources/errors");
const { isUuid, parseName } = require("../resources/validation");

function subjectDto(subject) {
  return {
    id: subject.id,
    name: subject.name,
    createdAt: subject.createdAt.toISOString(),
    updatedAt: subject.updatedAt.toISOString()
  };
}

function createSubjectService(prisma) {
  async function listSubjects(userId) {
    const rows = await prisma.subject.findMany({
      where: { userId }, orderBy: [{ name: "asc" }, { id: "asc" }]
    });
    return { items: rows.map(subjectDto) };
  }

  async function getSubject(id, userId) {
    if (!isUuid(id)) invalid("Subject ID must be a UUID.");
    const subject = await prisma.subject.findFirst({ where: { id: id.toLowerCase(), userId } });
    if (!subject) notFound("subject");
    return { subject: subjectDto(subject) };
  }

  async function createSubject(userId, { name }) {
    const normalized = parseName(name, 100);
    if (!normalized) invalid("name must be a non-empty string of at most 100 characters.");
    const subject = await prisma.subject.create({ data: { name: normalized, userId } });
    return { subject: subjectDto(subject) };
  }

  async function updateSubject(id, userId, { name }) {
    if (!isUuid(id)) invalid("Subject ID must be a UUID.");
    const normalized = parseName(name, 100);
    if (!normalized) invalid("name must be a non-empty string of at most 100 characters.");
    try {
      const subject = await prisma.subject.update({ where: { id: id.toLowerCase(), userId }, data: { name: normalized } });
      return { subject: subjectDto(subject) };
    } catch (error) {
      if (error?.code === "P2025") notFound("subject");
      throw error;
    }
  }

  async function deleteSubject(id, userId) {
    if (!isUuid(id)) invalid("Subject ID must be a UUID.");
    try {
      await prisma.$transaction(async tx => {
        const subjectId = id.toLowerCase();
        const subject = await tx.subject.findFirst({ where: { id: subjectId, userId } });
        if (!subject) notFound("subject");
        if (await tx.task.count({ where: { subjectId, userId } }) > 0) {
          conflict("SUBJECT_HAS_TASKS", "Delete or move the subject's tasks before deleting this subject.");
        }
        await tx.subject.delete({ where: { id: subjectId, userId } });
      }, { isolationLevel: "Serializable" });
      return { deleted: true };
    } catch (error) {
      if (error?.code === "P2025") notFound("subject");
      if (["P2003", "P2014", "P2034"].includes(error?.code)) {
        conflict("SUBJECT_HAS_TASKS", "This subject cannot be deleted while tasks reference it.");
      }
      throw error;
    }
  }

  return { listSubjects, getSubject, createSubject, updateSubject, deleteSubject };
}

module.exports = { createSubjectService, subjectDto };
