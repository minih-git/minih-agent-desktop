/**
 * Recovery copy for a failed cloud-sync request.
 *
 * The host answers with a stable code prefix (`CONFIG_SYNC_<KIND>`) and, for a
 * few failures, a code owned by another subsystem (`SKILL_INVALID`, `MCP_INVALID`,
 * `PROVIDER_INVALID`). Both are mapped here so the page always shows a sentence
 * the user can act on instead of the raw host text, which stays behind
 * "Technical details".
 */
const ERROR_KINDS = {
  AUTH: "auth",
  PERMISSION: "permission",
  NOT_FOUND: "notFound",
  CONFLICT: "conflict",
  QUOTA: "quota",
  RATE_LIMIT: "rateLimit",
  SERVER: "server",
  TIMEOUT: "network",
  NETWORK: "network",
  REDIRECT: "redirect",
  UNSUPPORTED: "unsupported",
  VERSION_SKEW: "versionSkew",
  LOCKED: "locked",
  INVALID: "invalid",
  DECRYPT: "password",
  PASSWORD: "password",
  CRYPTO: "password",
  LIMIT_EXCEEDED: "limit",
  /**
   * The local target is a link owned by something else, so this device leaves
   * it alone instead of writing through it. Not a retry: the same write fails
   * the same way until the link is a real folder or file.
   */
  SKIPPED_SYMLINK: "skippedSymlink",
} as const;

/**
 * Codes another subsystem raises while a capture or an apply is running. Each
 * one means one record could not travel, which the page reports as a partial
 * sync rather than as a broken connection.
 */
const FOREIGN_SKIPPED_PREFIXES = ["SKILL_INVALID", "MCP_INVALID", "SUBAGENT_INVALID"] as const;

/** Map a host error to a stable recovery message. Server text stays opt-in. */
export function configSyncErrorKind(message: string): string {
  const code = /CONFIG_SYNC_([A-Z0-9_]+)/.exec(message)?.[1];
  if (code) {
    return Object.hasOwn(ERROR_KINDS, code)
      ? ERROR_KINDS[code as keyof typeof ERROR_KINDS]
      : "unknown";
  }
  if (FOREIGN_SKIPPED_PREFIXES.some((prefix) => message.includes(prefix))) {
    return "skippedRecord";
  }
  return "unknown";
}
