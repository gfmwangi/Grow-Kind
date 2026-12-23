"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  canonicalJson,
  resolveSnapshotPath,
  safeDigestEqual,
  snapshotHmac,
  validateHmacKey,
  verifySnapshotHmac,
  writeSnapshotExclusive
} = require("../integration/phase5-legacy-preservation-postgres");

const repositoryRoot = path.resolve(__dirname, "../..");
const key = Buffer.from("5c".repeat(32), "hex");

function signedSnapshot(payload, signingKey = key) {
  return { ...payload, hmacSha256: snapshotHmac(payload, signingKey).toString("hex") };
}

function validPayload() {
  return {
    version: 1,
    identity: { instanceId: "test-instance-identifier-001", systemIdentifier: "123456", databaseName: "grow_kind_test" },
    ids: {
      subject: crypto.randomUUID(), task: crypto.randomUUID(), completedSession: crypto.randomUUID(),
      activeSession: crypto.randomUUID(), checkpoint: crypto.randomUUID(), baseline: crypto.randomUUID()
    },
    fixture: { subject: { name: "snapshot subject" }, sessions: [] }
  };
}

function withTempDirectory(callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "grow-kind-phase5-snapshot-"));
  try {
    callback(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("accepts an unchanged snapshot signed with the correct key", () => {
  const payload = validPayload();
  assert.deepEqual(verifySnapshotHmac(signedSnapshot(payload), key), payload);
});

test("rejects missing, malformed, incorrectly formatted, and undersized HMAC keys", () => {
  for (const candidate of [undefined, "", "not-hex" , "ab".repeat(31), "a".repeat(65)]) {
    assert.throws(() => validateHmacKey(candidate), /PHASE5_PRESERVATION_HMAC_KEY/);
  }
  assert.equal(validateHmacKey("AB".repeat(32)).length, 32);
});

test("rejects altered snapshot content and an incorrect HMAC", () => {
  const snapshot = signedSnapshot(validPayload());
  assert.throws(() => verifySnapshotHmac({ ...snapshot, version: 2 }, key), /authentication failed/);
  const incorrectHmac = { ...snapshot, hmacSha256: "00".repeat(32) };
  assert.throws(() => verifySnapshotHmac(incorrectHmac, key), /authentication failed/);
});

test("rejects malformed snapshot structures before returning payload data", () => {
  for (const malformed of [null, [], {}, { hmacSha256: "zz".repeat(32) }]) {
    assert.throws(() => verifySnapshotHmac(malformed, key), /malformed|unauthenticated/i);
  }
  const incomplete = signedSnapshot({ version: 1, identity: {}, ids: {}, fixture: {} });
  assert.throws(() => verifySnapshotHmac(incomplete, key), /malformed or incomplete/);
});

test("canonical HMAC serialization is stable across object property ordering", () => {
  const first = { ...validPayload(), nested: { z: 1, a: [3, { y: true, x: "v" }] } };
  const reordered = {
    nested: { a: [3, { x: "v", y: true }], z: 1 },
    fixture: first.fixture,
    ids: first.ids,
    identity: first.identity,
    version: first.version
  };
  assert.equal(canonicalJson(first), canonicalJson(reordered));
  assert.deepEqual(verifySnapshotHmac(signedSnapshot(first), key), reordered);
});

test("digest comparison rejects invalid and unequal-length values safely", () => {
  assert.equal(safeDigestEqual(Buffer.from([1]), Buffer.from([1, 2])), false);
  assert.equal(safeDigestEqual("not a buffer", Buffer.from([1])), false);
  assert.equal(safeDigestEqual(Buffer.from([1, 2]), Buffer.from([1, 2])), true);
});

test("rejects repository paths and accepts valid external snapshot paths", () => {
  withTempDirectory(directory => {
    const inside = path.join(repositoryRoot, `.phase5-snapshot-test-${crypto.randomUUID()}.json`);
    assert.throws(() => resolveSnapshotPath(inside, repositoryRoot, "prepare"), /outside the repository/);
    const outside = path.join(directory, "snapshot.json");
    assert.equal(resolveSnapshotPath(outside, repositoryRoot, "prepare"), path.join(fs.realpathSync.native(directory), "snapshot.json"));
  });
});

test("rejects symlinked and junction parent directories that resolve inside the repository", t => {
  withTempDirectory(directory => {
    const linkedParent = path.join(directory, "repo-link");
    try {
      fs.symlinkSync(repositoryRoot, linkedParent, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.skip(`directory symlink/junction unavailable: ${error.code || error.message}`);
      return;
    }
    assert.throws(() => resolveSnapshotPath(path.join(linkedParent, "snapshot.json"), repositoryRoot, "prepare"), /outside the repository/);
  });
});

test("prepare rejects an existing snapshot file", () => {
  withTempDirectory(directory => {
    const existing = path.join(directory, "existing.json");
    fs.writeFileSync(existing, "preserve me", { flag: "wx" });
    assert.throws(() => resolveSnapshotPath(existing, repositoryRoot, "prepare"), /already exists/);
  });
});

test("verify requires an existing regular snapshot file without changing it", () => {
  withTempDirectory(directory => {
    const snapshot = path.join(directory, "snapshot.json");
    assert.throws(() => resolveSnapshotPath(snapshot, repositoryRoot, "verify"), /must exist/);
    fs.writeFileSync(snapshot, "authenticated later", { flag: "wx" });
    const before = fs.readFileSync(snapshot);
    assert.equal(resolveSnapshotPath(snapshot, repositoryRoot, "verify"), path.join(fs.realpathSync.native(directory), "snapshot.json"));
    assert.deepEqual(fs.readFileSync(snapshot), before);
  });
});

test("verify rejects non-file filesystem entries", () => {
  withTempDirectory(directory => {
    const folder = path.join(directory, "snapshot-directory");
    fs.mkdirSync(folder);
    assert.throws(() => resolveSnapshotPath(folder, repositoryRoot, "verify"), /regular file/);
  });
});

test("verify rejects a symlink snapshot without following it", t => {
  withTempDirectory(directory => {
    const target = path.join(directory, "target.json");
    const link = path.join(directory, "snapshot-link.json");
    fs.writeFileSync(target, "target", { flag: "wx" });
    try {
      fs.symlinkSync(target, link, "file");
    } catch (error) {
      t.skip(`File symlink case unavailable: ${error.code || error.message}`);
      return;
    }
    assert.throws(() => resolveSnapshotPath(link, repositoryRoot, "verify"), /regular file/);
    assert.equal(fs.readFileSync(target, "utf8"), "target");
  });
});

test("rejects an invalid stage before inspecting stage-specific destination rules", () => {
  assert.throws(() => resolveSnapshotPath(path.join(os.tmpdir(), "absent-snapshot.json"), repositoryRoot, "unknown"), /valid preservation stage/);
});

test("rejects an existing symlink destination without following it", t => {
  withTempDirectory(directory => {
    const target = path.join(directory, "target.json");
    const link = path.join(directory, "snapshot-link.json");
    fs.writeFileSync(target, "target", { flag: "wx" });
    try {
      fs.symlinkSync(target, link, "file");
    } catch (error) {
      t.skip(`file symlink unavailable: ${error.code || error.message}`);
      return;
    }
    assert.throws(() => resolveSnapshotPath(link, repositoryRoot, "prepare"), /already exists/);
    assert.equal(fs.readFileSync(target, "utf8"), "target");
  });
});

test("exclusive snapshot creation refuses to overwrite an existing file", () => {
  withTempDirectory(directory => {
    const target = path.join(directory, "snapshot.json");
    fs.writeFileSync(target, "original", { flag: "wx" });
    assert.throws(() => writeSnapshotExclusive(target, "replacement"), error => error.code === "EEXIST");
    assert.equal(fs.readFileSync(target, "utf8"), "original");
  });
});

test("uses path-aware Windows containment across drive-case and sibling-boundary differences", () => {
  if (process.platform !== "win32") return;
  withTempDirectory(directory => {
    const temporaryRoot = path.join(directory, "repository-root");
    const sibling = path.join(directory, "repository-root-outside");
    fs.mkdirSync(temporaryRoot);
    fs.mkdirSync(sibling);
    const differentlyCasedRoot = temporaryRoot.replace(/^([a-z]):/i, (_match, drive) => `${drive.toLowerCase()}:`);
    const inside = path.join(differentlyCasedRoot, `.phase5-snapshot-test-${crypto.randomUUID()}.json`);
    assert.throws(() => resolveSnapshotPath(inside, temporaryRoot, "prepare"), /outside the repository/);
    assert.equal(resolveSnapshotPath(path.join(sibling, "snapshot.json"), temporaryRoot, "prepare"), path.join(fs.realpathSync.native(sibling), "snapshot.json"));
  });
});
