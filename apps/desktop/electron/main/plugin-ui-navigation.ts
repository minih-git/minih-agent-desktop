import type { PluginManifest } from "@minih-agent/plugin-sdk";
import type { PluginUiActivation } from "@minih-agent/shared";

/**
 * `pi.ui.openSession` / `pi.ui.openView` — the two host APIs a plugin page uses
 * to send the shell somewhere (spec 07-plugins/03 §ui).
 *
 * The module owns only what the broker decides before the shell is told: which
 * input shape a call may carry, and which view ids count as the plugin's own.
 * The permission, the task-ledger check and the renderer jump stay with the
 * runtime and the renderer, so this file stays flat and testable without a
 * plugin process or a window.
 *
 * Both calls stand for a click the person made inside the plugin's own page.
 * That is why they exist on the panel bridge and not on the plugin process: a
 * background service has nobody to navigate, and a plugin that could move the
 * person's screen on its own schedule would be a different capability.
 */

/** What the renderer is asked to open. The renderer resolves the view itself. */
export type PluginUiTarget = PluginUiActivation;


/** Longest id any of these two calls accepts, matching the task surface. */
const MAX_ID_CHARS = 256;

function uiError(
  api: "ui.openSession" | "ui.openView",
  code: "INVALID_ARGUMENT",
  message: string,
): Error & { code: string } {
  return Object.assign(new Error(`${api}: ${message}`), { code });
}

function inputObject(
  api: "ui.openSession" | "ui.openView",
  raw: unknown,
): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw uiError(api, "INVALID_ARGUMENT", "input must be an object");
  }
  return raw as Record<string, unknown>;
}

function requiredId(
  api: "ui.openSession" | "ui.openView",
  value: unknown,
  field: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw uiError(api, "INVALID_ARGUMENT", `${field} must be a non-empty string`);
  }
  if (value.length > MAX_ID_CHARS) {
    throw uiError(
      api,
      "INVALID_ARGUMENT",
      `${field} must be at most ${MAX_ID_CHARS} characters`,
    );
  }
  return value;
}

/** `{ sessionId }`, bounded. Whether that session is a task's is the host's call. */
export function normalizePluginOpenSessionInput(raw: unknown): { sessionId: string } {
  const input = inputObject("ui.openSession", raw);
  return { sessionId: requiredId("ui.openSession", input.sessionId, "sessionId") };
}

/**
 * `{ viewId }`, resolved against this plugin's own declarations.
 *
 * Both spellings a plugin already knows are accepted: the local
 * `contributes.views[].id` and the namespaced `<pluginId>/<id>` form used by
 * work-panel tabs and by `notify.center` links. Another plugin's namespace is
 * not a view this caller may open, so it is `INVALID_ARGUMENT` exactly like an
 * id nobody declared — one error for "not yours" and "not there" keeps the call
 * from becoming a way to probe what else is installed.
 */
export function normalizePluginOpenViewInput(
  raw: unknown,
  pluginId: string,
  manifest: PluginManifest,
): { viewId: string } {
  const input = inputObject("ui.openView", raw);
  const requested = requiredId("ui.openView", input.viewId, "viewId");
  // `<pluginId>/<id>`, or the local id this manifest declares. Anything with a
  // slash belongs to a namespace, and a namespace that is not this plugin's is
  // not a view the caller may open.
  const localId = requested.startsWith(`${pluginId}/`)
    ? requested.slice(pluginId.length + 1)
    : requested.includes("/")
      ? ""
      : requested;
  const declared = (manifest.contributes?.views ?? []).some(
    (view) => view.id === localId,
  );
  if (!localId || !declared) {
    throw uiError(
      "ui.openView",
      "INVALID_ARGUMENT",
      `viewId "${requested}" is not a view this plugin declares`,
    );
  }
  return { viewId: localId };
}