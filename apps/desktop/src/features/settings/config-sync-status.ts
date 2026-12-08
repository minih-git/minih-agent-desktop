import type { ConfigSyncStatus } from "@minih-agent/shared";

/**
 * Badge tone for one sync status.
 *
 * `versionSkew` is an error, not a warning: the only way out is upgrading this
 * build, so the page must not look like an ordinary retry surface.
 */
export function configSyncStatusTone(
  status: ConfigSyncStatus,
): "neutral" | "success" | "error" | "warning" {
  if (status === "upToDate") return "success";
  if (status === "offline" || status === "error" || status === "versionSkew") {
    return "error";
  }
  if (status === "unsupportedServer") return "error";
  if (status === "conflict" || status === "awaitingActivation" || status === "locked") {
    return "warning";
  }
  return "neutral";
}

/**
 * Whether the page may claim the connected account is missing.
 *
 * An unreadable state is not a disconnected account: the host answers with
 * `stateError` (or the request fails) precisely because something local could
 * not be read, and telling the user to connect an account would send them to the
 * wrong place. Only a host that answered `accountConnected: false` with no
 * error at all means the account is gone.
 */
export function accountRequiredShown(
  state: { accountConnected: boolean; stateError?: string } | null,
  loadError: string | null,
): boolean {
  if (!state) return loadError === null;
  if (loadError) return false;
  return !state.accountConnected && !state.stateError;
}

/**
 * Whether the page must offer a reload instead of the setup flow.
 *
 * The state is the page's only source of truth, so a failed read or a reported
 * read error leaves nothing to configure against.
 */
export function stateLoadFailed(
  state: { stateError?: string } | null,
  loadError: string | null,
): boolean {
  return loadError !== null || !!state?.stateError;
}
