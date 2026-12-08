import type { ConfigSyncJoinStrategy, ConfigSyncStorage } from "@minih-agent/shared";

/** A vault with more devices than this may be shared with other people. */
export const SHARED_KEY_DEVICE_THRESHOLD = 8;

/**
 * Whether a first join should ask which side wins.
 *
 * The question only exists when the vault is already there: a new vault has
 * nothing to prefer over this device. `vaultExists` comes from the host probe,
 * so a failed probe (no answer) never invents the choice.
 */
export function joinStrategyOffered(vaultExists: boolean | undefined): boolean {
  return vaultExists === true;
}

/** The strategy a save sends, or nothing when the question was not asked. */
export function joinStrategyForRequest(
  vaultExists: boolean | undefined,
  strategy: ConfigSyncJoinStrategy,
): ConfigSyncJoinStrategy | undefined {
  return joinStrategyOffered(vaultExists) ? strategy : undefined;
}

/**
 * One line describing the vault's footprint. `quotaBytes === 0` means the
 * server did not report a quota, so only the used figure is shown.
 */
export function storageUsage(storage: ConfigSyncStorage | undefined): {
  used: number;
  quota?: number;
  fraction?: number;
} | null {
  if (!storage || storage.usedBytes <= 0) return null;
  if (storage.quotaBytes <= 0) return { used: storage.usedBytes };
  return {
    used: storage.usedBytes,
    quota: storage.quotaBytes,
    fraction: Math.min(1, storage.usedBytes / storage.quotaBytes),
  };
}

/**
 * Whether the roster is large enough to warn that one Minih Router key may be
 * shared. A vault belongs to one person, so this is a hint, never a block.
 */
export function sharedKeySuspected(deviceCount: number): boolean {
  return deviceCount > SHARED_KEY_DEVICE_THRESHOLD;
}
