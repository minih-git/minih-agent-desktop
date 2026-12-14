/**
 * The relaunch marker and the crash-loop dialog are the two pieces of the crash
 * loop fix that cannot be proven by the decision function: the marker is what
 * survives a restart, and the dialog is what stands between a restart and a loop.
 *
 * A marker that reads as "this launch was a restart" must be narrow: only a
 * well-formed, recent marker for the same exit reason may turn an automatic
 * restart into a prompt.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const {
  RELAUNCH_MARKER_FILE,
  readRelaunchMarker,
  writeRelaunchMarker,
} = await import("../electron/main/renderer-crash-marker.ts");
const { crashLoopAnswerFromResponse, crashLoopDialogOptions } = await import(
  "../electron/main/renderer-crash-dialog.ts"
);
const { catalogs, supportedLocales } = await import("@minih-agent/i18n");
const { requestRendererCrashQuit, requestRendererCrashRelaunch } = await import(
  "../electron/main/renderer-crash-relaunch.ts"
);

/** Electron's `dialog.showMessageBox` result uses this index for the second button. */
const RESTART_BUTTON_INDEX = 1;

describe("relaunch marker", () => {
  let dataDir;
  before(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "renderer-crash-marker-"));
  });
  after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it("round-trips the launch time and exit reason", () => {
    writeRelaunchMarker(dataDir, { at: 1_700_000_000_000, reason: "crashed" });
    assert.deepEqual(readRelaunchMarker(dataDir), {
      at: 1_700_000_000_000,
      reason: "crashed",
    });
  });

  it("reads a missing marker as no previous restart", async () => {
    const empty = await mkdtemp(join(tmpdir(), "renderer-crash-marker-empty-"));
    try {
      assert.equal(readRelaunchMarker(empty), null);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("refuses malformed markers instead of trusting them", async () => {
    const cases = [
      "not json at all",
      "[]",
      "null",
      JSON.stringify({ at: "yesterday", reason: "crashed" }),
      JSON.stringify({ at: 1, reason: "" }),
      JSON.stringify({ reason: "crashed" }),
    ];
    const target = await mkdtemp(join(tmpdir(), "renderer-crash-marker-bad-"));
    try {
      for (const contents of cases) {
        await writeFile(join(target, RELAUNCH_MARKER_FILE), contents, "utf8");
        assert.equal(readRelaunchMarker(target), null, contents);
      }
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });
});

describe("crash-loop dialog", () => {
  it("puts Quit on the cancel path so a dismissed dialog never restarts", () => {
    const options = crashLoopDialogOptions("en");
    assert.deepEqual(options.buttons, [catalogs.en.rendererCrash.quit, catalogs.en.rendererCrash.restart]);
    assert.equal(options.cancelId, 0, "the red-X and Escape land on Quit");
    assert.equal(options.defaultId, RESTART_BUTTON_INDEX, "the restart button is the default");
    assert.equal(options.type, "warning");
  });

  it("localizes every shipped locale instead of reusing English", () => {
    for (const { id } of supportedLocales) {
      const labels = catalogs[id].rendererCrash;
      assert.ok(labels.title.trim(), `${id}: title`);
      assert.ok(labels.body.trim(), `${id}: body`);
      assert.ok(labels.restart.trim(), `${id}: restart`);
      assert.ok(labels.quit.trim(), `${id}: quit`);
      if (id !== "en") {
        assert.notEqual(labels.title, catalogs.en.rendererCrash.title, `${id}: title`);
        assert.notEqual(labels.body, catalogs.en.rendererCrash.body, `${id}: body`);
      }
    }
  });

  it("treats every answer other than the restart button as quit", () => {
    assert.equal(crashLoopAnswerFromResponse(RESTART_BUTTON_INDEX), "restart");
    for (const response of [0, 2, -1, Number.NaN]) {
      assert.equal(crashLoopAnswerFromResponse(response), "quit", String(response));
    }
  });
});

/**
 * The exits themselves: the guard's Quit and the restart both have to register
 * the quit as already agreed. Without that, `before-quit` shows the ordinary
 * confirmation dialog; cancelling it leaves a dead renderer, no further crash
 * event, and the permanent black window this whole policy exists to remove.
 */
describe("crash-loop exits", () => {

  function record() {
    const calls = [];
    return {
      calls,
      confirmQuit: () => calls.push("confirm"),
      relaunchApp: () => calls.push("relaunch"),
      quit: () => calls.push("quit"),
    };
  }

  it("confirms the quit before the guard's Quit answer takes effect", () => {
    const rig = record();
    requestRendererCrashQuit({ confirmQuit: rig.confirmQuit, quit: rig.quit });
    assert.deepEqual(rig.calls, ["confirm", "quit"]);
  });

  it("confirms the quit, then requests the new process, then quits", () => {
    const rig = record();
    requestRendererCrashRelaunch({
      confirmQuit: rig.confirmQuit,
      relaunchApp: rig.relaunchApp,
      quit: rig.quit,
    });
    assert.deepEqual(rig.calls, ["confirm", "relaunch", "quit"]);
  });
});
