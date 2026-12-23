"use strict";

const SESSION_COOKIE = "growkind_session";
const SECURE_SESSION_COOKIE = "__Host-growkind_session";
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ABSOLUTE_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function cookieName(secure) {
  return secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
}

function readSessionToken(header, name) {
  if (typeof header !== "string") return null;
  let value = null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    if (value !== null) return null;
    value = part.slice(separator + 1).trim();
  }
  return value && SESSION_TOKEN_PATTERN.test(value) ? value : null;
}

function appendCookie(response, value) {
  const current = response.getHeader("Set-Cookie");
  response.setHeader("Set-Cookie", current
    ? [...(Array.isArray(current) ? current : [current]), value]
    : value);
}

function setSessionCookie(response, token, absoluteExpiresAt, secure) {
  if (typeof token !== "string" || !SESSION_TOKEN_PATTERN.test(token)) {
    throw new TypeError("A valid opaque session token is required.");
  }
  const remainingSeconds = Math.max(0, Math.floor((absoluteExpiresAt.getTime() - Date.now()) / 1000));
  const attributes = [
    `${cookieName(secure)}=${token}`,
    "Path=/",
    `Max-Age=${Math.min(ABSOLUTE_SESSION_MAX_AGE_SECONDS, remainingSeconds)}`,
    `Expires=${absoluteExpiresAt.toUTCString()}`,
    "HttpOnly",
    "SameSite=Lax"
  ];
  if (secure) attributes.push("Secure");
  appendCookie(response, attributes.join("; "));
}

function clearSessionCookie(response, secure) {
  const attributes = [
    `${cookieName(secure)}=`,
    "Path=/",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "HttpOnly",
    "SameSite=Lax"
  ];
  if (secure) attributes.push("Secure");
  appendCookie(response, attributes.join("; "));
}

module.exports = { cookieName, readSessionToken, setSessionCookie, clearSessionCookie };
