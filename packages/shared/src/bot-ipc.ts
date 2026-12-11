import type { BotMustAsk, BotProfile, TaskStage } from "./bot-session.js";
import type { TeamNorms } from "./team-norms.js";
import type { GlobalPermissionMode, PermissionMode } from "./types/permissions.js";

/**
 * The employee surface the renderer needs (ADR bot-sessions-and-steward §5).
 *
 * This is a contract module: the renderer, Electron main and the host all agree
 * on these shapes, and 0-f-2 builds its UI from them. Nothing here is a new
 * entity — every row is a session with `role: bot` plus its profile and a status
 * dot derived from the ledger.
 */

/** Where an employee sits right now, derived from its latest delivery. */
export type BotStatusPoint =
  | { kind: "idle" }
  | { kind: "stage"; stage: TaskStage }
  /** Reserved: a later change fills this from host/capability state. */
  | { kind: "offline"; reason?: string };

export type BotListItem = {
  sessionId: string;
  /** The session title, which is what the sidebar and transcript show. */
  title: string;
  profile: BotProfile;
  status: BotStatusPoint;
  /** Latest delivery id whose stage produced `status`, when there is one. */
  currentDeliveryId?: string;
  projectPath?: string;
  /**
   * How many tasks this employee holds open (ADR bot-sessions-and-steward §7).
   *
   * An employee no longer runs turns of its own, so the count it shows in the
   * sidebar and its status dot both come from its tasks; the host counts them
   * so a list read stays one query.
   */
  openTaskCount?: number;
  modelKey?: string;
  updatedAt: string;
  createdAt: string;
};

export type BotList = { bots: BotListItem[] };

export type BotProfileInput = {
  name: string;
  avatar?: string;
  duty?: string;
  homeHostId?: string | null;
  permissionMode: PermissionMode;
  mustAsk: BotMustAsk[];
  observe: boolean;
  /** Subagent definition the bot runs as, e.g. `code-reviewer`. */
  definition?: string;
  /**
   * Whether the bot may run commands in its Home Chat (ADR
   * bot-home-items-waits §3). Absent reads as off; the stored profile is what
   * the launch reads, so this is how the profile page's switch is written.
   */
  allowShell?: boolean;
};

/**
 * Create an employee either from a new session or by marking an existing one.
 *
 * `sessionId` is the whole difference: with it the session is promoted in
 * place, without it a fresh session is created. Both paths leave the transcript
 * untouched, because a bot is a session.
 */
export type BotCreateRequest = {
  profile: BotProfileInput;
  /** Promote this existing session instead of creating one. */
  sessionId?: string;
  /** Title for a new session; ignored when promoting. */
  title?: string;
  projectPath?: string;
  /**
   * The model this employee's sessions run on, as `providerId/modelId`
   * (employee mode 0.5 slice 6). The hire form suggests one per template and
   * the profile page changes it later, so both `bot.create` and `bot.update`
   * accept it.
   */
  modelKey?: string;
};

export type BotUpdateRequest = {
  sessionId: string;
  profile: Partial<BotProfileInput>;
  /**
   * The model this employee runs on from now on, as `providerId/modelId`.
   *
   * The profile page offers the same menu the hire form does, and omitting the
   * key keeps the stored model, so a rename never silently moves it.
   */
  modelKey?: string;
  /**
   * The repository this employee works in.
   *
   * An employee without a project can dispatch and report, but it cannot read
   * the code it is asked about. `null` unbinds; omitting the key keeps whatever
   * the employee had, so a rename never silently drops the project.
   */
  projectPath?: string | null;
};
/** Dismissing an employee is not deleting a conversation: the role goes back. */
export type BotDismissRequest = { sessionId: string };

export type BotSeedDefaultsResult = {
  created: Array<{ sessionId: string; name: string; definition?: string }>;
  skipped: Array<{ name: string; reason: "exists" }>;
};

export type BotsChangedEvent = {
  reason: "created" | "updated" | "dismissed" | "seeded" | "status";
};
/** The team norms the person writes; empty sections are simply blank. */
export type TeamNormsSetRequest = {
  norms: { communication: string; scope: string; delivery: string };
};

export type TeamNormsView = { norms: TeamNorms | null };
