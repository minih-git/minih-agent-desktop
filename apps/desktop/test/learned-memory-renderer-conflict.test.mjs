import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

/*
 * What a conflict looks like once it reaches the renderer.
 *
 * What is being pinned: `invoke` in `src/lib/api.ts` rebuilds the failure as an
 * `Error` carrying ONLY a string `code` (the IPC boundary already normalized
 * the main-process shape away). Both readers here looked for `errorCode` /
 * `data.errorCode`, so a refused edit or undo — the two cases where the dialog
 * must say "someone moved this" and reload — fell through to the generic error
 * path instead.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { editConflicted } = await import("../src/lib/learned-memory-manager.ts");
const { undoConflict } = await import("../src/lib/learned-memory-curation.ts");

/** Exactly what `invoke` throws: an Error whose only code is the string `code`. */
const rendererFailure = (code) => Object.assign(new Error("refused"), { code });

test("an edit conflict is recognized on the renderer's error shape", () => {
  assert.equal(editConflicted(rendererFailure("MEMORY_REVISION_CONFLICT")), true);
});

test("an undo conflict is recognized on the renderer's error shape", () => {
  assert.equal(undoConflict(rendererFailure("MEMORY_UNDO_CONFLICT")), true);
});

test("a different refusal stays a different problem", () => {
  assert.equal(editConflicted(rendererFailure("MEMORY_CREDENTIAL_DETECTED")), false);
  assert.equal(undoConflict(rendererFailure("MEMORY_UNDO_ALREADY_DONE")), false);
});
