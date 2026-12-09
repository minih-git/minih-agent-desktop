import type { ConfigSyncSkippedEntity } from "@minih-agent/shared";

/**
 * Which sentence reports one entity a capture left out.
 *
 * A capture reports every entity it could not read with a fixed reason
 * vocabulary (`files`, `resourceBytes`, `packageBytes`, `symlinkRoot`,
 * `unreadable`, `invalid`). The numbers stay data and the sentence stays
 * translated, so this maps a reason to an interface key rather than formatting
 * host text.
 */
export function skippedEntityMessageKey(reason: ConfigSyncSkippedEntity["reason"] | string): string {
  switch (reason) {
    case "resourceBytes":
      return "settings.configSync.skippedEntityResourceBytes";
    case "packageBytes":
      return "settings.configSync.skippedEntityPackageBytes";
    case "symlinkRoot":
      return "settings.configSync.skippedEntitySymlinkRoot";
    case "unreadable":
      return "settings.configSync.skippedEntityUnreadable";
    case "invalid":
      return "settings.configSync.skippedEntityInvalid";
    default:
      return "settings.configSync.skippedEntityFiles";
  }
}

/**
 * Which sentence reports one skill whose resources stayed behind.
 *
 * A skill folder can be larger than one encrypted package, so the host captures
 * its document and leaves the resources where they are, reporting the bound it
 * broke (`files`, `resourceBytes`, `packageBytes`) with the measured value and
 * the limit (ADR 0303 amendment 2).
 */
export function skippedPackageMessageKey(reason: string): string {
  switch (reason) {
    case "resourceBytes":
      return "settings.configSync.skippedPackageResourceBytes";
    case "packageBytes":
      return "settings.configSync.skippedPackageBytes";
    default:
      return "settings.configSync.skippedPackageFiles";
  }
}

/**
 * Every entity a capture left out, in host order.
 *
 * A skill that broke a package bound appears once, with its document/skip
 * choice attached: the same card asks the question and reports the bound, so
 * the page never names one skipped skill in two places.
 */
export function skippedEntityList(
  entities: readonly ConfigSyncSkippedEntity[] | undefined,
): ConfigSyncSkippedEntity[] {
  return [...(entities ?? [])];
}

/// The skip reasons that are an open decision rather than a plain notice.
///
/// A skill folder over a package bound is the only skip the user can answer
/// for, and its answer decides what leaves the device. A linked folder, an
/// unreadable record and an invalid one are reported so a partial sync never
/// looks whole, but there is nothing to decide.
const DECISION_REASONS = ["files", "resourceBytes", "packageBytes"] as const;

export function isSkippedDecision(entity: ConfigSyncSkippedEntity): boolean {
  return (DECISION_REASONS as readonly string[]).includes(entity.reason);
}

/**
 * Split the skipped entities into the ones that ask a question and the ones
 * that only report a cause.
 *
 * The page renders them as two groups, so a linked folder never appears under a
 * heading that claims the skill is too large.
 */
export function skippedEntityGroups(
  entities: readonly ConfigSyncSkippedEntity[] | undefined,
): { decisions: ConfigSyncSkippedEntity[]; notices: ConfigSyncSkippedEntity[] } {
  const decisions: ConfigSyncSkippedEntity[] = [];
  const notices: ConfigSyncSkippedEntity[] = [];
  for (const entity of entities ?? []) {
    (isSkippedDecision(entity) ? decisions : notices).push(entity);
  }
  return { decisions, notices };
}
