import type { BotHomeSnapshot } from "./bot-home-state.js";

/**
 * The `botHome.*` host calls Main makes, in one place.
 *
 * Main never reads a bot's folder itself: the rules that make a home safe — the
 * `## Never` guard, the credential detector, the bounds, the snapshots — are
 * host rules, and a second reader in Node would be a second set of rules. This
 * module is only the wire, so a failure here is a host failure and never a
 * quietly different answer.
 */

export type BotHomeHost = {
  ensure: (botSessionId: string) => Promise<void>;
  read: (botSessionId: string) => Promise<BotHomeSnapshot>;
};

type Caller = { call: <T>(method: string, params?: Record<string, unknown>) => Promise<T> };

/** The read shape `botHome.read` answers with on the wire. */
type HostReadResult = {
  soul?: string;
  memory?: string;
  soulHash?: string;
  memoryHash?: string;
  topics?: Array<{ name: string; lines?: number; modifiedAt?: string; hash?: string }>;
};

export function botHomeHost(host: () => Caller | null): BotHomeHost {
  const require = (): Caller => {
    const current = host();
    if (!current) throw new Error("host unavailable");
    return current;
  };
  return {
    ensure: async (botSessionId) => {
      await require().call("botHome.ensure", { botSessionId });
    },
    read: async (botSessionId) => {
      const result = await require().call<HostReadResult>("botHome.read", { botSessionId });
      return {
        soul: result.soul ?? "",
        memory: result.memory ?? "",
        soulHash: result.soulHash ?? "",
        memoryHash: result.memoryHash ?? "",
        topics: (result.topics ?? []).map((topic) => ({
          name: topic.name,
          lines: topic.lines,
          // The listing carries a modification time rather than a hash, so the
          // fingerprint of a topic is its name, line count and time: enough to
          // tell "changed" from "same" without reading the file.
          hash: `${topic.name}:${topic.lines ?? 0}:${topic.modifiedAt ?? ""}`,
        })),
      };
    },
  };
}
