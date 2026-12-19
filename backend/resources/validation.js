"use strict";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dateValue(value) {
  return new Date(`${value}T00:00:00.000Z`);
}

function isoDate(value) {
  if (!value) return null;
  return value.toISOString().slice(0, 10);
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function rejectUnknownFields(body, allowed) {
  if (!isRecord(body)) return "Request body must be a JSON object.";
  const unknown = Object.keys(body).find(key => !allowed.includes(key));
  return unknown ? `Unknown request field: ${unknown}.` : null;
}

function parseName(value, maxLength) {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : null;
}

function parseOptionalText(value, maxLength) {
  if (value === undefined) return { valid: true, value: undefined };
  if (value === null) return { valid: true, value: null };
  if (typeof value !== "string") return { valid: false };
  const trimmed = value.trim();
  if (trimmed.length > maxLength) return { valid: false };
  return { valid: true, value: trimmed || null };
}

module.exports = {
  UUID_PATTERN,
  dateValue,
  isRecord,
  isUuid,
  isValidDate,
  isoDate,
  parseName,
  parseOptionalText,
  rejectUnknownFields
};
