import type {
  ConfigSyncCategorySelection,
  ConfigSyncConfigureInput,
  ConfigSyncJoinStrategy,
  ConfigSyncMode,
  ConfigSyncState,
} from "@minih-agent/shared";
import { joinStrategyForRequest } from "./config-sync-join";
import type { ConfigSyncDraft } from "./config-sync-preferences";

/** Transient form memory only. Never serialize this object directly. */
export type ConfigSyncForm = {
  mode: ConfigSyncMode;
  automaticSync: boolean;
  deviceLabel: string;
  backupPassword: string;
  currentBackupPassword: string;
  newBackupPassword: string;
  /**
   * What a first join does when the vault already holds the same entity. It is
   * transient on purpose: the host remembers the answer, and later runs order
   * versions by their clocks instead of by this choice.
   */
  joinStrategy: ConfigSyncJoinStrategy;
};

export function selectionFromDraft(categories?: Partial<ConfigSyncCategorySelection>): ConfigSyncCategorySelection {
  const selection: ConfigSyncCategorySelection = {
    application: true, providers: true, credentials: false, mcp: true,
    skills: true, subagents: true, instructions: true,
    plugins: true, automation: true, memory: false,
  };
  // Project selection from older drafts is no longer part of the portable contract.
  for (const key of Object.keys(selection) as Array<keyof ConfigSyncCategorySelection>) {
    if (typeof categories?.[key] === "boolean") selection[key] = categories[key];
  }
  return selection;
}

export function initialConfigSyncForm(draft: ConfigSyncDraft = {}): ConfigSyncForm {
  return {
    mode: draft.mode ?? "sync",
    automaticSync: draft.automaticSync ?? true,
    deviceLabel: draft.deviceLabel ?? "",
    backupPassword: "", currentBackupPassword: "", newBackupPassword: "",
    joinStrategy: "merge",
  };
}

export function draftFromState(next: ConfigSyncState): ConfigSyncDraft {
  return {
    mode: next.mode, automaticSync: next.automaticSync, deviceLabel: next.deviceLabel,
    categories: selectionFromDraft({ ...next.categories, credentials: next.includeSecrets, memory: next.includeMemory }),
    saved: true,
  };
}

export function draftFromForm(form: ConfigSyncForm, categories: ConfigSyncCategorySelection): ConfigSyncDraft {
  return {
    mode: form.mode, automaticSync: form.automaticSync, deviceLabel: form.deviceLabel,
    categories: selectionFromDraft(categories), saved: false,
  };
}

/**
 * One request projection for saves. The vault password stays byte-exact.
 *
 * `vaultExists` decides whether the join strategy is part of the request: a new
 * vault has nothing to prefer over this device, so the field is left out and the
 * host keeps its own answer.
 */
export function configSyncConfigureInput(
  form: ConfigSyncForm,
  categories: ConfigSyncCategorySelection,
  defaultDevice: string,
  vaultExists?: boolean,
): ConfigSyncConfigureInput {
  const input: ConfigSyncConfigureInput = {
    deviceLabel: form.deviceLabel.trim() || defaultDevice,
    backupPassword: form.backupPassword,
    mode: form.mode,
    automaticSync: form.automaticSync,
    categories: selectionFromDraft(categories),
    includeSecrets: categories.credentials,
    includeMemory: categories.memory,
  };
  // Absent, not `undefined`: the field says the question was never asked, and a
  // payload that carries the key with no value would read as one on the wire.
  const joinStrategy = joinStrategyForRequest(vaultExists, form.joinStrategy);
  return joinStrategy ? { ...input, joinStrategy } : input;
}

export function clearConfigSyncFormSecrets(form: ConfigSyncForm): ConfigSyncForm {
  return { ...form, backupPassword: "", currentBackupPassword: "", newBackupPassword: "" };
}
