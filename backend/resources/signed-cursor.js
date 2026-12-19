"use strict";

const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");

const CURSOR_VERSION = 1;
const processKey = randomBytes(32);

function signingKey(configured = process.env.GROW_KIND_HISTORY_CURSOR_SECRET) {
  if (configured === undefined) return processKey;
  if (typeof configured !== "string" || Buffer.byteLength(configured, "utf8") < 32) {
    throw new Error("GROW_KIND_HISTORY_CURSOR_SECRET must contain at least 32 bytes.");
  }
  return Buffer.from(configured, "utf8");
}

function sign(payload, key) {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

function encodeSignedCursor(payload, key) {
  const encoded = Buffer.from(JSON.stringify({ version: CURSOR_VERSION, ...payload })).toString("base64url");
  return `${encoded}.${sign(encoded, key)}`;
}

function decodeSignedCursor(value, key, validatePayload) {
  if (typeof value !== "string" || value.length > 2048) return null;
  const parts = value.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return null;
  try {
    const supplied = Buffer.from(parts[1], "base64url");
    if (supplied.toString("base64url") !== parts[1]) return null;
    const expected = Buffer.from(sign(parts[0], key), "base64url");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
    const bytes = Buffer.from(parts[0], "base64url");
    if (bytes.toString("base64url") !== parts[0]) return null;
    const payload = JSON.parse(bytes.toString("utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || payload.version !== CURSOR_VERSION || !validatePayload(payload)) return null;
    return payload;
  } catch {
    return null;
  }
}

module.exports = { CURSOR_VERSION, decodeSignedCursor, encodeSignedCursor, signingKey };
