import type { PluginRuntime } from "./plugin-runtime";
import type { PluginTaskOwnerAnswer } from "./plugin-tasks-api";

type HostClient = {
  call<T>(method: string, params?: Record<string, unknown>): Promise<T>;
};

/**
 * One task stage change, from the announcer's report to the plugin fan-out.
 *
 * The announcer knows a task moved; this asks the host for the rest of the
 * facts it may announce (`pluginTasks.owner`, one call: the creator, the stage
 * and when that stage began) and hands them to
 * `PluginRuntime.deliverTaskChanged`, which decides the recipients. One read for
 * both halves means the recipient set and the payload cannot describe two
 * different stages.
 *
 * A lookup failure is logged and drops the change: the task list a plugin reads
 * is still correct, and announcing a change nobody can identify would be worse
 * than being a few seconds behind.
 */
export function createPluginTaskStageEvents(deps: {
  getHost: () => HostClient | null;
  plugins: Pick<PluginRuntime, "deliverTaskChanged">;
  log: (message: string, data: Record<string, unknown>) => void;
}) {
  return ({ id, stage }: { id: string; stage: string }): void => {
    const host = deps.getHost();
    if (!host) return;
    void host
      .call<PluginTaskOwnerAnswer>("pluginTasks.owner", { taskId: id })
      .then((owner) => {
        // A restarted host answers a different instance; its answer is not this
        // change's.
        if (deps.getHost() !== host) return;
        deps.plugins.deliverTaskChanged({
          taskId: id,
          stage: owner?.stage || stage,
          stageChangedAt: Number(owner?.stageChangedAt) || Date.now(),
          ownerPluginId: owner?.pluginId ?? null,
        });
      })
      .catch((error: unknown) =>
        deps.log("plugin task event could not be routed", {
          taskId: id,
          error: String(error),
        }),
      );
  };
}