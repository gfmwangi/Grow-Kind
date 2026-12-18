"use strict";

const TEST_DATABASE_NAME = "grow_kind_test";
const LOCAL_DATABASE_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function validateIntegrationDatabaseUrl(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("PostgreSQL integration tests require DATABASE_URL in the process environment.");
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PostgreSQL integration tests require a valid PostgreSQL DATABASE_URL.");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("PostgreSQL integration tests require a PostgreSQL DATABASE_URL.");
  }

  let databaseName;
  try {
    databaseName = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error("PostgreSQL integration tests require a valid database name in DATABASE_URL.");
  }
  if (databaseName !== TEST_DATABASE_NAME) {
    throw new Error(`PostgreSQL integration tests may connect only to ${TEST_DATABASE_NAME}.`);
  }

  const redirectingParameters = new Set(["database", "dbname", "host", "hostaddr", "service"]);
  if ([...url.searchParams.keys()].some(parameter => redirectingParameters.has(parameter.toLowerCase()))) {
    throw new Error("PostgreSQL integration tests do not allow DATABASE_URL parameters that can override the database target.");
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!LOCAL_DATABASE_HOSTS.has(host)) {
    throw new Error("PostgreSQL integration tests may connect only to a loopback database host.");
  }

  return { connectionString: value, databaseName, host };
}

module.exports = { validateIntegrationDatabaseUrl };
