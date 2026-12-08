import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { skippedPackageMessageKey, skippedEntityMessageKey, skippedEntityList } = await import(
  "../src/features/settings/config-sync-skipped.ts"
);

test("each package bound gets its own sentence", () => {
  assert.equal(
    skippedPackageMessageKey("files"),
    "settings.configSync.skippedPackageFiles",
  );
  assert.equal(
    skippedPackageMessageKey("resourceBytes"),
    "settings.configSync.skippedPackageResourceBytes",
  );
  assert.equal(
    skippedPackageMessageKey("packageBytes"),
    "settings.configSync.skippedPackageBytes",
  );
  // A reason this build does not know reports the file-count sentence rather
  // than an untranslated key: the list still names the skill and the bound.
  assert.equal(
    skippedPackageMessageKey("somethingNew"),
    "settings.configSync.skippedPackageFiles",
  );
});
test("every skip reason a capture can report has its own sentence", () => {
  // A linked package folder is left alone because an installer owns it, an
  // unreadable record could not be read, and an invalid one was refused: each
  // is a different cause, so each is a different sentence.
  assert.equal(
    skippedEntityMessageKey("symlinkRoot"),
    "settings.configSync.skippedEntitySymlinkRoot",
  );
  assert.equal(
    skippedEntityMessageKey("unreadable"),
    "settings.configSync.skippedEntityUnreadable",
  );
  assert.equal(
    skippedEntityMessageKey("invalid"),
    "settings.configSync.skippedEntityInvalid",
  );
  assert.equal(
    skippedEntityMessageKey("files"),
    "settings.configSync.skippedEntityFiles",
  );
  assert.equal(
    skippedEntityMessageKey("resourceBytes"),
    "settings.configSync.skippedEntityResourceBytes",
  );
  assert.equal(
    skippedEntityMessageKey("packageBytes"),
    "settings.configSync.skippedEntityPackageBytes",
  );
});

test("the skipped list keeps every entity and its choice", () => {
  // A skill that broke a bound is listed once with its document/skip choice
  // attached; dropping it from the list would hide the skill the user must
  // answer for.
  const entities = [
    { domain: "skills", entityId: "skills:linked", name: "linked", reason: "symlinkRoot" },
    { domain: "skills", entityId: "skills:big", name: "big", reason: "packageBytes", choice: "document" },
  ];
  assert.deepEqual(skippedEntityList(entities), entities);
  assert.deepEqual(skippedEntityList(undefined), []);
});
