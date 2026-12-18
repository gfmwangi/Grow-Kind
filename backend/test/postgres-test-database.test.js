"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { validateIntegrationDatabaseUrl } = require("../test-support/postgres-test-database");

test("integration database guard accepts only the named test database on loopback", () => {
  const target = validateIntegrationDatabaseUrl("postgresql://test-user:secret@localhost:5432/grow_kind_test");
  assert.equal(target.databaseName, "grow_kind_test");
  assert.equal(target.host, "localhost");
});

test("integration database guard rejects a missing URL", () => {
  assert.throws(() => validateIntegrationDatabaseUrl(undefined), /require DATABASE_URL/);
});

test("integration database guard rejects malformed URLs without echoing them", () => {
  const invalidUrl = "not-a-url-with-secret-value";
  assert.throws(
    () => validateIntegrationDatabaseUrl(invalidUrl),
    error => error.message.includes("valid PostgreSQL DATABASE_URL") && !error.message.includes(invalidUrl)
  );
});

test("integration database guard refuses grow_kind_dev", () => {
  const developmentUrl = "postgresql://test-user:secret@localhost:5432/grow_kind_dev";
  assert.throws(
    () => validateIntegrationDatabaseUrl(developmentUrl),
    error => error.message.includes("only to grow_kind_test") && !error.message.includes(developmentUrl)
  );
});

test("integration database guard refuses non-loopback hosts", () => {
  assert.throws(
    () => validateIntegrationDatabaseUrl("postgresql://test-user:secret@db.example.test:5432/grow_kind_test"),
    /loopback database host/
  );
});

test("integration database guard refuses URL parameters that can redirect the database target", () => {
  assert.throws(
    () => validateIntegrationDatabaseUrl("postgresql://test-user:secret@localhost:5432/grow_kind_test?dbname=grow_kind_dev"),
    /override the database target/
  );
  assert.throws(
    () => validateIntegrationDatabaseUrl("postgresql://test-user:secret@localhost:5432/grow_kind_test?host=db.example.test"),
    /override the database target/
  );
});

test("integration database guard rejects non-PostgreSQL protocols", () => {
  assert.throws(
    () => validateIntegrationDatabaseUrl("mysql://test-user:secret@localhost:3306/grow_kind_test"),
    /require a PostgreSQL DATABASE_URL/
  );
});
