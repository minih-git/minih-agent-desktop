import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { BotHomeState } from "./bot-home-state";
import type { HostProcess } from "../host-process";

/** Mutable process handles shared by the runtime adapters and lifecycle code. */
export type RuntimeState = {
  host: HostProcess | null;
  sidecar: AgentSidecar | null;
  agentHostBridge: AgentHostBridge | null;
  /**
   * What Main remembers between turns about each bot's home (ADR
   * bot-home-items-waits §2.3–2.5).
   *
   * It lives on this state rather than in a module-level singleton because two
   * runtime objects in one process — the boot path and a test's — must not share
   * what they believe a chat has already seen.
   */
  botHome?: BotHomeState;
  /**
   * Drain whatever a bot is owed, as one host turn (ADR bot-home-items-waits
   * §8). The waits poller calls it after `botWaits.due` reports a bot with mail;
   * the composition root supplies the one function that does it, so a poller
   * cannot grow its own delivery path.
   */
  drainBotWake?: () => void;
};
