import { readMainModule, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  followOsAppearance,
  resolvePluginPanelBase,
} from "../electron/main/bootstrap/appearance-os-follow.ts";

/**
 * A `system` theme preference resolves through the OS, but the host captured
 * the plugin panel base only when the preference was written — so switching
 * macOS between light and dark left open plugin panels and docked plugin views
 * on the stale palette. These tests drive the `nativeTheme` subscription the
 * host installs for that, so a host that stops re-resolving the base on the OS
 * `updated` event fails here.
 */

const lifecycleSource = await readMainModule("bootstrap/app-lifecycle.ts");
const mainSource = await readMainSource();

/** The `nativeTheme` slice the host subscribes to, with a hand-driven OS. */
function fakeNativeTheme(shouldUseDarkColors) {
  const listeners = new Set();
  return {
    shouldUseDarkColors,
    on(event, listener) {
      assert.equal(event, "updated");
      listeners.add(listener);
    },
    removeListener(event, listener) {
      assert.equal(event, "updated");
      listeners.delete(listener);
    },
    /** Flip the OS appearance and emit the event Electron would emit. */
    setOsDark(dark) {
      this.shouldUseDarkColors = dark;
      for (const listener of [...listeners]) listener();
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

/**
 * A host with the appearance state the real one keeps: the stored preference,
 * the resolved plugin panel base, and the broadcast the base is pushed through.
 */
function host({
  preference,
  pluginPanelTheme = "light",
  nativeTheme = fakeNativeTheme(false),
  themes = {},
}) {
  const state = { preference, pluginPanelTheme };
  const broadcasts = [];
  const dispose = followOsAppearance({
    source: nativeTheme,
    currentPreference: () => state.preference,
    pluginThemeBase: (id) => themes[id],
    applyBase: (base) => {
      state.pluginPanelTheme = base;
    },
    notifyChanged: () => broadcasts.push(state.pluginPanelTheme),
  });
  return { state, broadcasts, nativeTheme, dispose };
}

test("a system preference repaints plugin panels when the OS switches appearance", () => {
  const { state, broadcasts, nativeTheme } = host({ preference: "system" });

  nativeTheme.setOsDark(true);
  assert.equal(state.pluginPanelTheme, "dark");
  assert.deepEqual(broadcasts, ["dark"]);

  nativeTheme.setOsDark(false);
  assert.equal(state.pluginPanelTheme, "light");
  assert.deepEqual(broadcasts, ["dark", "light"]);
});

test("an explicit light or dark preference is never overridden by the OS", () => {
  const dark = host({ preference: "dark", pluginPanelTheme: "dark" });
  dark.nativeTheme.setOsDark(false);
  assert.equal(
    dark.state.pluginPanelTheme,
    "dark",
    "the OS must not reach an explicit preference",
  );
  assert.deepEqual(dark.broadcasts, []);

  const light = host({ preference: "light", pluginPanelTheme: "light" });
  light.nativeTheme.setOsDark(true);
  assert.equal(light.state.pluginPanelTheme, "light");
  assert.deepEqual(light.broadcasts, []);
});

test("a contributed theme keeps its own base when the OS switches", () => {
  const { state, broadcasts, nativeTheme } = host({
    preference: "plugin:minih.inbox-mail:paper",
    themes: { "plugin:minih.inbox-mail:paper": "light" },
  });

  nativeTheme.setOsDark(true);
  assert.equal(state.pluginPanelTheme, "light");
  assert.deepEqual(broadcasts, []);
});

test("a retired plugin theme falls back to the OS, like system", () => {
  const { state, nativeTheme } = host({ preference: "plugin:removed:gone" });

  nativeTheme.setOsDark(true);
  assert.equal(state.pluginPanelTheme, "dark");
  const resolved = resolvePluginPanelBase("plugin:removed:gone", undefined, nativeTheme);
  assert.deepEqual(resolved, { base: "dark", followsOs: true });
});

test("the host's own themeSource write neither loops nor overrides the preference", () => {
  const explicit = host({ preference: "dark", pluginPanelTheme: "dark" });

  // `applyNativeThemeSource` writes `nativeTheme.themeSource`, which makes
  // Electron emit the same `updated` event an OS switch emits.
  explicit.nativeTheme.setOsDark(true);
  assert.equal(explicit.state.pluginPanelTheme, "dark");
  assert.deepEqual(explicit.broadcasts, [], "an explicit preference is not recomputed");

  // A later switch back to `system` follows the OS again.
  explicit.state.preference = "system";
  explicit.nativeTheme.setOsDark(false);
  assert.equal(explicit.state.pluginPanelTheme, "light");
  explicit.nativeTheme.setOsDark(true);
  assert.equal(explicit.state.pluginPanelTheme, "dark");
  assert.deepEqual(explicit.broadcasts, ["light", "dark"]);
});

test("disposing removes the OS listener", () => {
  const { state, broadcasts, nativeTheme, dispose } = host({ preference: "system" });
  assert.equal(nativeTheme.listenerCount, 1);

  dispose();
  assert.equal(nativeTheme.listenerCount, 0);
  nativeTheme.setOsDark(true);
  assert.equal(state.pluginPanelTheme, "light");
  assert.deepEqual(broadcasts, []);
});

test("the main process subscribes to the OS appearance from its owner", () => {
  assert.match(lifecycleSource, /followOsAppearance\(\{/);
  assert.match(lifecycleSource, /source: nativeTheme,/);
  assert.match(
    lifecycleSource,
    /currentPreference: \(\) => appearanceState\.appThemePreference/,
  );
  assert.match(lifecycleSource, /notifyChanged: broadcastAppearance/);
  // The listener has an owner and a release path (AGENTS §9): it is dropped
  // when the app quits rather than living on through teardown.
  assert.match(lifecycleSource, /app\.once\("will-quit", disposeOsAppearanceFollow\)/);
  // The hotspot entry file must not grow the subscription.
  assert.doesNotMatch(mainSource, /nativeTheme\.on\(\s*"updated"/);
});
