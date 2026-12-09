import type { ConfigSyncResolution } from "@minih-agent/shared";

/**
 * How one automatic merge decision is described.
 *
 * The host records which side lost, but the sentence a user reads is "what
 * happened to my change", so the outcome decides the wording on its own. The
 * domain names the area the change belongs to, through the same category
 * labels the setup form already uses.
 */
export function resolutionOutcomeKey(outcome: ConfigSyncResolution["outcome"]): string {
  switch (outcome) {
    case "remoteWon":
      return "settings.configSync.resolutionOutcome.remoteWon";
    case "localWon":
      return "settings.configSync.resolutionOutcome.localWon";
    default:
      return "settings.configSync.resolutionOutcome.textMerged";
  }
}

/** The category label for a domain the sync knows; unknown ones stay unnamed. */
const DOMAIN_LABEL_KEYS: Record<string, string> = {
  application: "categoryApplication",
  providers: "categoryProviders",
  mcp: "categoryMcp",
  skills: "categorySkills",
  subagents: "categorySubagents",
  instructions: "categoryInstructions",
  plugins: "categoryPlugins",
  pluginSettings: "categoryPlugins",
  automation: "categoryAutomation",
  learnedMemory: "categoryMemory",
  memory: "categoryMemory",
  credentials: "categoryCredentials",
};

export function resolutionDomainLabelKey(domain: string): string | null {
  const key = DOMAIN_LABEL_KEYS[domain];
  return key ? `settings.configSync.${key}` : null;
}

/**
 * Newest first. The host keeps the log in append order and caps it, so the
 * ordering belongs to the projection rather than to storage.
 */
export function sortedResolutions(
  resolutions: readonly ConfigSyncResolution[],
): ConfigSyncResolution[] {
  return [...resolutions].sort((left, right) => right.at.localeCompare(left.at));
}
