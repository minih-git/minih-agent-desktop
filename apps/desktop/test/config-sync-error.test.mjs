import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { configSyncErrorKind } = await import(
  "../src/features/settings/config-sync-error.ts"
);

test("cloud sync errors map to a recovery action", () => {
  assert.equal(
    configSyncErrorKind(
      "CONFIG_SYNC_AUTH: enter the WebDAV app password for this server and account",
    ),
    "auth",
  );
  assert.equal(
    configSyncErrorKind("CONFIG_SYNC_REDIRECT: use the direct WebDAV endpoint"),
    "redirect",
  );
  assert.equal(
    configSyncErrorKind("CONFIG_SYNC_CRYPTO: wrong vault password"),
    "password",
  );
  assert.equal(configSyncErrorKind("socket hang up"), "unknown");
});

test("a newer vault format asks for an upgrade, not a retry", () => {
  // The only way out of a version skew is upgrading this build, so it gets its
  // own sentence rather than the generic retry copy.
  assert.equal(
    configSyncErrorKind("CONFIG_SYNC_VERSION_SKEW: remote head format is not supported"),
    "versionSkew",
  );
});

test("a linked local target is not a retry", () => {
  // The write is refused because the folder belongs to an installer, not
  // because the connection failed, so the page must not invite a retry.
  assert.equal(
    configSyncErrorKind(
      "CONFIG_SYNC_SKIPPED_SYMLINK: skill package root is a symbolic link",
    ),
    "skippedSymlink",
  );
});

test("a code from another subsystem reads as a skipped record", () => {
  // A capture can fail one record through a neighbour's validation rule; that is
  // a partial sync, not a broken connection, so it must not land on "unknown".
  for (const message of [
    "SKILL_INVALID: skill package root must be a real directory",
    "MCP_INVALID: a stdio server must not set url or headers",
    "SUBAGENT_INVALID: the name is empty",
  ]) {
    assert.equal(configSyncErrorKind(message), "skippedRecord", message);
  }
});
