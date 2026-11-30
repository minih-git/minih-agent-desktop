import { isThemeColorScheme } from "@minih-agent/shared";

/**
 * OS-appearance follow for the plugin surfaces (ADR 0260).
 *
 * `appearanceState.pluginPanelTheme` is captured once, when a settings write or
 * boot resolves the preference, so a `system` preference kept the palette the
 * OS happened to have at that moment: switching macOS between light and dark
 * left open plugin panels and docked plugin views on the stale base, because
 * nothing in the main process listened to `nativeTheme`. This module owns that
 * subscription and the resolution it needs; the appearance state itself stays
 * with `app-lifecycle`.
 */

/** Palette a theme preference can resolve to without asking the OS. */
export type ThemeBase = "light" | "dark";

/** The `nativeTheme` surface this module needs, so a test can drive the OS. */
export type OsThemeSource = {
  readonly shouldUseDarkColors: boolean;
  on(event: "updated", listener: () => void): unknown;
  removeListener(event: "updated", listener: () => void): unknown;
};

export type PluginPanelBase = {
  base: ThemeBase;
  /** True when `base` came from the OS instead of the stored preference. */
  followsOs: boolean;
};

/**
 * Resolve the plugin panel palette for a stored theme preference.
 *
 * `pluginThemeBase` is the contributed theme's base, or `undefined` when the
 * preference selects no theme or the theme is gone — a retired `plugin:` id
 * falls back to the OS, exactly like `system` (ADR 0260).
 */
export function resolvePluginPanelBase(
  preference: string,
  pluginThemeBase: ThemeBase | undefined,
  source: { shouldUseDarkColors: boolean },
): PluginPanelBase {
  if (isThemeColorScheme(preference)) return { base: preference, followsOs: false };
  if (pluginThemeBase) return { base: pluginThemeBase, followsOs: false };
  return { base: source.shouldUseDarkColors ? "dark" : "light", followsOs: true };
}

export type OsAppearanceFollowOptions = {
  source: OsThemeSource;
  /** Stored preference after normalization (`AppSettings.theme`). */
  currentPreference: () => string;
  /** Contributed theme base by id; `undefined` when the registry has none. */
  pluginThemeBase: (id: string) => ThemeBase | undefined;
  /** Write the re-resolved base into the host's appearance state. */
  applyBase: (base: ThemeBase) => void;
  /** Push the new appearance to panels and plugin processes (deduped). */
  notifyChanged: () => void;
};

/**
 * Re-resolve the plugin panel base whenever the OS appearance changes, and
 * only then.
 *
 * Electron also emits `updated` for the host's own `nativeTheme.themeSource`
 * writes, so the handler re-resolves first and acts only when the preference
 * still follows the OS: an explicit light/dark or a live plugin theme keeps its
 * base, which is what stops the host's own writes from overriding it. The
 * handler never writes `themeSource`, so the event cannot feed itself, and
 * `notifyChanged` is signature-deduped on the host side.
 *
 * Returns the disposer; the caller owns the listener lifetime.
 */
export function followOsAppearance(options: OsAppearanceFollowOptions): () => void {
  const onUpdated = () => {
    const preference = options.currentPreference();
    const { base, followsOs } = resolvePluginPanelBase(
      preference,
      preference.startsWith("plugin:") ? options.pluginThemeBase(preference) : undefined,
      options.source,
    );
    if (!followsOs) return;
    options.applyBase(base);
    options.notifyChanged();
  };
  options.source.on("updated", onUpdated);
  return () => options.source.removeListener("updated", onUpdated);
}
