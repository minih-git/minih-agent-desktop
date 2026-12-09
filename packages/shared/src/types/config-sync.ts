/**
 * Public contracts for the Host-owned portable configuration synchronizer.
 *
 * Backups live in the Minih Router backend under the connected account;
 * responses contain redacted status only. The account token and backup
 * passwords are accepted as transient inputs; vault keys and portable secret
 * values are never returned to the renderer.
 */

export const CONFIG_SYNC_CATEGORIES = [
  "application",
  "providers",
  "credentials",
  "mcp",
  "skills",
  "subagents",
  "instructions",
  "plugins",
  "automation",
  "memory",
] as const;

export type ConfigSyncCategory = (typeof CONFIG_SYNC_CATEGORIES)[number];
/** Internal domains share existing user-facing category switches. */
export type ConfigSyncDomain = ConfigSyncCategory | "learnedMemory" | "pluginSettings";

export type ConfigSyncStatus =
  | "notConfigured"
  | "locked"
  | "upToDate"
  | "localChangesPending"
  | "syncing"
  | "offline"
  | "unsupportedServer"
  /** A peer wrote a newer vault format; this build has to be upgraded. */
  | "versionSkew"
  | "conflict"
  | "awaitingActivation"
  | "paused"
  | "error";

export type ConfigSyncMode = "sync" | "backup";

export type ConfigSyncCategorySelection = Record<ConfigSyncCategory, boolean>;

/**
 * The step a run is in. `capture` collects the local snapshot, `download` reads
 * the remote revision's resources, `merge` reconciles both, `upload` writes the
 * merged revision's resources, and `apply` writes the result locally.
 * Immutable remote objects are retained; there is no physical cleanup phase.
 */
export type ConfigSyncPhase =
  | "capture"
  | "download"
  | "merge"
  | "upload"
  | "apply";

/**
 * What a running sync is doing, reported while it runs.
 *
 * The sync is a single request, so without these the interface has nothing to
 * show between the click and the answer. `done`/`total` are that phase's units
 * — objects for `download`/`upload` and entities for `capture`/`merge`/`apply`.
 * `total === 0` means the size of the phase is not known in advance.
 * `bytesDone`/`bytesTotal` are a byte pair that only
 * `upload` reports in full — `download` reports `bytesDone` alone, because a
 * remote manifest names resources by id rather than by length — and
 * `bytesTotal === 0` means the byte count is not known.
 */
export type ConfigSyncProgress = {
  phase: ConfigSyncPhase;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
};
export type ConfigSyncPreferences = {
  deviceLabel: string;
  mode: ConfigSyncMode;
  categories: ConfigSyncCategorySelection;
  includeSecrets: boolean;
  includeMemory: boolean;
  automaticSync: boolean;
};

export type ConfigSyncPreview = {
  supported: number;
  excluded: number;
  secretBearing: number;
  mappingRequired: number;
  conflicts: number;
  pendingActivation: number;
  categories: Array<{
    category: ConfigSyncCategory;
    supported: number;
    excluded: number;
    secretBearing: number;
    mappingRequired: number;
  }>;
};
/**
 * What this device does with a skill folder larger than one portable package:
 * sync its `SKILL.md` alone, or leave the skill out of the synced set.
 */
export type ConfigSyncSkillPackageChoice = "document" | "skip";


/**
 * A skill whose resources did not travel because its folder is larger than one
 * portable package (ADR 0303 amendment 2). The document still syncs; the
 * interface names the skill and the bound so a partial sync never looks whole.
 */
export type ConfigSyncSkippedPackage = {
  /** The local skill the decision belongs to. */
  id: string;
  name: string;
  /** `files`, `resourceBytes` or `packageBytes`; the interface localizes it. */
  reason: string;
  /** The measured value: a resource count for `files`, bytes otherwise. */
  actual: number;
  limit: number;
  /**
   * `document` syncs the skill's `SKILL.md` alone, `skip` leaves the skill out
   * of the synced set. Absent while the user has not decided, which syncs
   * nothing of it.
   */
  choice?: ConfigSyncSkillPackageChoice;
};
/**
 * The approval reasons this build recognises and shows.
 *
 * One list for both sides: the Host decides which reasons make a state
 * "awaiting activation", and the interface decides which of them it can render.
 * A reason the Host counts but the interface cannot show would leave a device
 * waiting on an answer that is never asked, so both read this constant.
 */
export const CONFIG_SYNC_APPROVAL_REASONS = [
  "securityChange",
  "credential",
  "pluginInstall",
  "dependency",
] as const;

/** A reason this build asks the user for; anything else is dropped. */
export type ConfigSyncApprovalReason = (typeof CONFIG_SYNC_APPROVAL_REASONS)[number];

export type ConfigSyncPendingApproval = {
  id: string;
  domain: ConfigSyncDomain;
  entityId: string;
  label: string;
  /** v1 also sent `newDevice`, `mapping` and `conflict`; v2 never does. */
  reason: ConfigSyncApprovalReason | "newDevice" | "mapping" | "conflict";
  digest: string;
  createdAt: string;
  mappingKey?: string;
  /**
   * Present when this approval is one side of a merge conflict. Both sides of
   * the same `baseId` are a single choice, not two separate approvals.
   */
  conflict?: { baseId: string; side: "local" | "remote" };
};

/**
 * One merge decision this device recorded.
 *
 * Last-writer-wins keeps no conflict candidate, so this log is the only place
 * the interface can show what a sync replaced and put a losing version back.
 */
export type ConfigSyncResolution = {
  id: string;
  /** When the decision was recorded, as an RFC 3339 timestamp. */
  at: string;
  domain: ConfigSyncDomain;
  entityId: string;
  label: string;
  /** `remoteWon` replaced this device's version, `textMerged` kept both. */
  outcome: "remoteWon" | "localWon" | "textMerged";
};


export type ConfigSyncRestoreResolutionInput = {
  /** The resolution to undo; a resolved id is gone after the restore. */
  id: string;
};

export type ConfigSyncProjectMapping = {
  logicalId: string;
  path?: string;
  paths?: string[];
};

export type ConfigSyncHistoryEntry = {
  revisionId: string;
  createdAt: string;
  parentRevisionIds: string[];
  entityCount: number;
  resourceCount: number;
  current: boolean;
};

export type ConfigSyncState = {
  configured: boolean;
  enabled: boolean;
  paused: boolean;
  locked: boolean;
  status: ConfigSyncStatus;
  /** Whether a Minih Router account row with a token exists right now. */
  accountConnected: boolean;
  /** The connected account's configured base URL (e.g. the public endpoint). */
  accountEndpoint?: string;
  deviceLabel?: string;
  mode: ConfigSyncMode;
  categories: ConfigSyncCategorySelection;
  includeSecrets: boolean;
  includeMemory: boolean;
  automaticSync: boolean;
  lastRunAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  lastRevisionId?: string;
  pendingApprovals: ConfigSyncPendingApproval[];
  mappings: ConfigSyncProjectMapping[];
  preview?: ConfigSyncPreview;
  /** Skills whose resources stayed on the device that captured them. */
  skippedPackages?: ConfigSyncSkippedPackage[];
  /**
   * Every entity this device could not read, whatever the reason. The interface
   * names each one so a partial sync never looks whole.
   */
  skippedEntities?: ConfigSyncSkippedEntity[];
  /** The vault's device roster, as of this device's last acknowledgement. */
  devices?: ConfigSyncDevice[];
  /** How many automatic merge decisions wait in the local resolution log. */
  recentResolutionCount?: number;
  /**
   * Why the last capture or local state could not be read, when it could not
   * be. The page shows this instead of guessing that the account is
   * disconnected.
   */
  stateError?: string;
  /** The vault's storage footprint, when the Router reports one. */
  storage?: ConfigSyncStorage;
};

/**
 * One entity a capture left out: a skill whose folder is linked, a file larger
 * than one resource, an unreadable record. `reason` is a fixed vocabulary the
 * interface localizes.
 */
export type ConfigSyncSkippedEntity = {
  domain: ConfigSyncDomain;
  entityId?: string;
  name: string;
  reason: "files" | "resourceBytes" | "packageBytes" | "symlinkRoot" | "unreadable" | "invalid";
  /** The measured value: a resource count for `files`, bytes otherwise. */
  actual?: number;
  limit?: number;
  choice?: ConfigSyncSkillPackageChoice;
};

/** One device that has published to the vault. */
export type ConfigSyncDevice = {
  deviceId: string;
  label: string;
  lastSeenAt: string;
  appVersion: string;
  thisDevice: boolean;
};

export type ConfigSyncStorage = {
  usedBytes: number;
  quotaBytes: number;
};

/**
 * What a first join does when the vault already holds a version of the same
 * entity. Read only while this device has no acknowledged baseline; later runs
 * order versions by their clocks.
 *
 * `preferRemote` is a compatibility alias for `merge`: the host still accepts it
 * so an older draft or an older renderer cannot fail, but the interface offers
 * only the two answers that differ in outcome.
 */
export type ConfigSyncJoinStrategy = "merge" | "preferRemote" | "preferLocal";

export type ConfigSyncConfigureInput = {
  deviceLabel: string;
  /** Required when creating or unlocking the encrypted vault. */
  backupPassword: string;
  mode?: ConfigSyncMode;
  categories?: Partial<ConfigSyncCategorySelection>;
  includeSecrets?: boolean;
  includeMemory?: boolean;
  automaticSync?: boolean;
  /** Only meaningful when this is the device's first join. */
  joinStrategy?: ConfigSyncJoinStrategy;
};

export type ConfigSyncTestResult = {
  ok: true;
  conditionalWrites: true;
  /** Whether the vault already exists, which is what offers a join strategy. */
  vaultExists?: boolean;
  /** How many devices the vault holds, when this device can read it. */
  deviceCount?: number;
  usedBytes?: number;
  quotaBytes?: number;
};

export type ConfigSyncApprovalInput = {
  approvalId: string;
  digest: string;
};

export type ConfigSyncMapProjectInput = {
  logicalId: string;
  path?: string;
  paths?: string[];
};

export type ConfigSyncSetSkillChoiceInput = {
  skillId: string;
  choice: ConfigSyncSkillPackageChoice;
};

export type ConfigSyncChangePasswordInput = {
  currentPassword: string;
  newPassword: string;
};

export type ConfigSyncRestoreInput = {
  revisionId: string;
  acknowledgePropagation: boolean;
};
