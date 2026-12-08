/**
 * Renderer-side IPC wrapper for portable configuration sync.
 *
 * `lib/api.ts` is a historical God module under a shrink-or-stay-stable ceiling;
 * its own allowlist entry says a new channel belongs in its own typed module
 * where possible, so this surface lives here. The bridge and error handling are
 * deliberately the same as `api.ts`'s private `invoke`: one preload bridge, one
 * error shape, and the same remote-invocation guard, so a caller cannot reach a
 * host method through a weaker path.
 */
import { IPC } from "@minih-agent/shared";
import type {
  ConfigSyncApprovalInput,
  ConfigSyncChangePasswordInput,
  ConfigSyncConfigureInput,
  ConfigSyncHistoryEntry,
  ConfigSyncMapProjectInput,
  ConfigSyncProgress,
  ConfigSyncResolution,
  ConfigSyncRestoreInput,
  ConfigSyncRestoreResolutionInput,
  ConfigSyncSetSkillChoiceInput,
  ConfigSyncState,
  ConfigSyncTestResult,
} from "@minih-agent/shared";
import { guardRemoteInvocation } from "./remote-ipc-safety";

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  guardRemoteInvocation(channel, args[0]);
  if (!window.minihAgent?.invoke) {
    throw new Error("minihAgent preload bridge unavailable");
  }
  const result = await window.minihAgent.invoke<T>(channel, ...args);
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = result.error.code;
    error.details = result.error.details;
    throw error;
  }
  return result.data;
}

/** Every host method and event the Cloud sync page uses. */
export const configSyncApi = {
  getState: () => invoke<ConfigSyncState>(IPC.invoke.configSyncGetState),
  configure: (input: ConfigSyncConfigureInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncConfigure, input),
  test: () => invoke<ConfigSyncTestResult>(IPC.invoke.configSyncTest),
  syncNow: () => invoke<ConfigSyncState>(IPC.invoke.configSyncSyncNow),
  pause: (paused: boolean) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncPause, { paused }),
  unlock: (backupPassword: string) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncUnlock, { backupPassword }),
  approve: (input: ConfigSyncApprovalInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncApprove, input),
  reject: (input: ConfigSyncApprovalInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncReject, input),
  mapProject: (input: ConfigSyncMapProjectInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncMapProject, input),
  setSkillChoice: (input: ConfigSyncSetSkillChoiceInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncSetSkillChoice, input),
  listHistory: () => invoke<ConfigSyncHistoryEntry[]>(IPC.invoke.configSyncListHistory),
  listResolutions: () => invoke<ConfigSyncResolution[]>(IPC.invoke.configSyncListResolutions),
  restoreResolution: (input: ConfigSyncRestoreResolutionInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncRestoreResolution, input),
  restore: (input: ConfigSyncRestoreInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncRestore, input),
  changePassword: (input: ConfigSyncChangePasswordInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncChangePassword, input),
  disconnect: () => invoke<ConfigSyncState>(IPC.invoke.configSyncDisconnect),
  /** A host push of the whole state, after any run or explicit action. */
  onChanged: (listener: (state: ConfigSyncState) => void) => {
    if (!window.minihAgent?.on) return () => undefined;
    return window.minihAgent.on(IPC.event.configSyncChanged, (payload) =>
      listener(payload as ConfigSyncState),
    );
  },
  /** Progress of a run this page started; an automatic run stays silent. */
  onProgress: (listener: (progress: ConfigSyncProgress) => void) => {
    if (!window.minihAgent?.on) return () => undefined;
    return window.minihAgent.on(IPC.event.configSyncProgress, (payload) =>
      listener(payload as ConfigSyncProgress),
    );
  },
};
