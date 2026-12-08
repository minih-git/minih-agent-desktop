/**
 * Decisions the extraction settings rows make (ADR agent-long-term-memory §4).
 *
 * Kept out of the component so the rules that matter are testable without a
 * DOM: learning is off unless a model is chosen, an unusable ceiling falls back
 * to the documented default, only a provider this machine can actually call is
 * offered, and the usage counter is keyed by the user's own local day.
 */
import {
  DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  isConversationModel,
  learnedMemoryBudgetDay,
  learnedMemoryDailyTokenBudget,
  MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET,
  type AppSettings,
  type ProviderPublic,
} from "@minih-agent/shared";

/** The bounds the Settings field enforces; the clamp itself is shared. */
export const DEFAULT_DAILY_TOKEN_BUDGET = DEFAULT_LEARNED_MEMORY_DAILY_TOKEN_BUDGET;
export const MIN_DAILY_TOKEN_BUDGET = MIN_LEARNED_MEMORY_DAILY_TOKEN_BUDGET;
export const MAX_DAILY_TOKEN_BUDGET = MAX_LEARNED_MEMORY_DAILY_TOKEN_BUDGET;

/** Whether extraction may run: on, and with a model that exists. */
export function extractionEnabled(settings: AppSettings): boolean {
  return (
    settings.learnedMemory?.learn === true && Boolean(settings.learnedMemory?.model?.trim())
  );
}

/**
 * The configured ceiling, or the default when the stored value is unusable.
 *
 * The clamp is `learnedMemoryDailyTokenBudget`: the same one every background
 * job reads, so the number shown here is the number they spend.
 */
export function dailyTokenBudget(settings: AppSettings): number {
  return learnedMemoryDailyTokenBudget(settings.learnedMemory);
}

/**
 * The models extraction may use. Same readiness rule as the title picker: a
 * provider with no credential is not offered, because choosing it would fail on
 * the first run rather than in Settings.
 */
export function extractionModelOptions(
  providers: ProviderPublic[],
): Array<{ id: string; label: string }> {
  const options: Array<{ id: string; label: string }> = [];
  for (const provider of providers) {
    if (provider.enabled === false) continue;
    const ready = provider.hasSecret || provider.hasOauth === true || provider.authKind === "none";
    if (!ready) continue;
    for (const model of provider.models ?? []) {
      // Extraction is a conversation of its own, so an embedding model cannot
      // do it.
      if (!model.id || !isConversationModel(model)) continue;
      options.push({
        id: `${provider.id}/${model.id}`,
        label: `${model.alias?.trim() || model.id} (${provider.name})`,
      });
    }
  }
  return options;
}

/** Today's local calendar day, which is what the host counter is keyed by. */
export function localDay(date = new Date()): string {
  return learnedMemoryBudgetDay(date);
}

/**
 * Whether today's budget has paused the feature.
 *
 * A counter from an earlier day reads as unspent: the pause clears itself at
 * the user's midnight without a background reset, which is what Settings
 * promises when it says "until tomorrow".
 */
export function extractionPaused(
  status: { day: string; tokens: number } | null,
  settings: AppSettings,
  today = localDay(),
): boolean {
  if (!status || status.day !== today) return false;
  return status.tokens >= dailyTokenBudget(settings);
}
