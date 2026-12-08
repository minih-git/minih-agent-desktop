import type { AgentHost } from "@minih-agent/agent-host";
import type { HostRpc } from "@minih-agent/host-runtime";
import type { HostNotifier } from "@minih-agent/racp";
import { errorCodeOf } from "@minih-agent/shared";
import type {
  AppSettings,
  RemoteGatewayAccountComputers,
  RemoteGatewayAccountMode,
  RemoteGatewayDeviceNotice,
  RemoteGatewayDeviceRequest,
  RemoteGatewayDeviceSummary,
  RemoteGatewayEnrollRequest,
  RemoteGatewayPairingCodeResult,
  RemoteGatewaySettings,
  RemoteGatewayStatus,
} from "@minih-agent/shared";

import { readAccountModeAvailability } from "../remote/gateway-link/account-mode.js";
import {
  createGatewayCredentialStore,
  type GatewayCredentialStore,
} from "../remote/gateway-link/gateway-credential-store.js";
import {
  createGatewayLinkService,
  GATEWAY_LINK_FAILED,
  type GatewayLinkService,
} from "../remote/gateway-link/gateway-link-service.js";
import {
  GATEWAY_LINK_UNAVAILABLE,
  type GatewayLinkPort,
} from "../remote/gateway-link/gateway-link-port.js";
import type { EncryptionPort } from "../remote/remote-host-registry.js";
import type { AccountJoinInput, AccountJoinOutcome } from "../remote/gateway-link/account-computers.js";
import {
  createLinkWakeWatch,
  type LinkWakeSources,
  type LinkWakeWatch,
} from "../remote/gateway-link/link-wake-watch.js";

/**
 * Backoff for a failed account join round: the Gateway refused the login or
 * could not answer while the link itself is up. Three more tries, then the next
 * connection transition is the next chance — never an unbounded timer.
 */
const ACCOUNT_JOIN_RETRY_DELAYS_MS: readonly number[] = [15_000, 60_000, 300_000];

/** Whether a round's answer is a report, rather than a caller's `void`. */
function isAccountJoinOutcome(value: unknown): value is AccountJoinOutcome {
  return typeof value === "object" && value !== null && "state" in value;
}

/**
 * Desktop-as-connected-Host boot and wiring (rollout R5, ADR 0331).
 *
 * Reads the device-local `remoteGateway` setting and creates the link service
 * *only* when the switch is on: with the feature off nothing is opened, no
 * `RacpServer` exists, and no outbound socket is dialed (security gate 27).
 *
 * The link belongs to the main process. A renderer reload only drops that
 * renderer's own `remoteGatewayStatusChanged` subscription — the IPC layer
 * re-subscribes on load — so the Host keeps serving remote devices across a
 * window reload.
 */

export type GatewayLinkBootstrapOptions = {
  dataDir: string;
  encryption: EncryptionPort;
  /**
   * The Gateway transport. Required: `bootstrap/startup.ts` passes
   * `racpGatewayLinkPort`, tests pass an in-memory port, and a caller that
   * forgets one fails to compile instead of shipping a silently disabled link.
   */
  port: GatewayLinkPort;
  getSettings: () => Promise<AppSettings | null>;
  /** Persist the device-local switch without touching the other settings. */
  saveSettings: (remoteGateway: RemoteGatewaySettings) => Promise<void>;
  getHost: () => HostRpc | null;
  /** The bridge's existing Agent Host instance; never a new one. */
  getAgentHost: () => AgentHost;
  serverVersion: string;
  /** Fan one status snapshot out to the renderer. */
  emitStatus: (status: RemoteGatewayStatus) => void;
  /** Push one `device.request` to the renderer for the confirmation dialog. */
  emitDeviceRequest?: (request: RemoteGatewayDeviceRequest) => void;
  /** One "new device" style notice per mint, adoption, and revocation. */
  emitDeviceNotice?: (notice: RemoteGatewayDeviceNotice) => void;
  /**
   * Account mode: called once each time the Host link reaches `connected`, with
   * the account identity the join round needs (rollout R8 package E).
   *
   * The link cannot discover the account's other computers itself — the roster
   * belongs to the paired-host boot — so it hands the identity over and the
   * caller runs the round. Absent keeps the pre-feature behavior: nothing is
   * discovered and the list stays empty.
   */
  onAccountLinkUp?: (input: AccountJoinInput) => void | Promise<AccountJoinOutcome | void>;
  /**
   * Backoff for a failed account join round, in milliseconds: entry N is the
   * wait before retry N+1, so the length bounds how many retries a link gets.
   * Absent uses the production backoff; a test passes a short one.
   */
  accountJoinRetryDelaysMs?: readonly number[];
  /**
   * Redacted push (§11.6): the notifier the Agent Host feeds and the link
   * carries. Absent (or `notifyEnabled: false`) means this desktop advertises
   * nothing and reports no events.
   */
  notifier?: HostNotifier | null;
  /**
   * Whether a session has an active turn; configuration and deletion are
   * idle-only (package D). Absent means this Host cannot tell.
   */
  isSessionBusy?: (sessionId: string) => boolean;
  /**
   * Remove a session the way this desktop's own delete does: drop the runtime
   * session, pending persistence, and derived work after the row is gone. A
   * desktop-class device may call `session/delete`; without this the row would
   * disappear while the runtime kept answering for it (§9).
   */
  removeSession?: (sessionId: string) => Promise<void>;
  /** Test seam: pretend this Host reports no notification events. */
  notifyEnabled?: boolean;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  /**
   * System wake and network-return hints (protocol §11.4 rule 5). Electron's
   * `powerMonitor` and `net.isOnline()` are passed in from
   * `bootstrap/startup.ts`, so this module stays free of Electron and a test
   * supplies its own sources. Absent: only the link's own idle watchdog notices
   * a dead tunnel.
   */
  wakeSources?: LinkWakeSources;
  /** Poll interval of the online state; a test passes a short one. */
  wakePollMs?: number;
};

/** What the remote-gateway IPC handlers call; every method reports status. */
export type GatewayLinkController = {
  status(): Promise<RemoteGatewayStatus>;
  setEnabled(enabled: boolean): Promise<RemoteGatewayStatus>;
  enroll(input: RemoteGatewayEnrollRequest): Promise<RemoteGatewayStatus>;
  createPairingCode(): Promise<RemoteGatewayPairingCodeResult>;
  listDevices(): Promise<RemoteGatewayDeviceSummary[]>;
  revokeDevice(deviceId: string): Promise<boolean>;
  /** Account mode: answer one pending device request. */
  answerDeviceRequest(requestId: string, approved: boolean): Promise<boolean>;
  /** Account mode: requests still waiting for this desktop's user. */
  pendingDeviceRequests(): Promise<RemoteGatewayDeviceRequest[]>;
  /** The confirmation dialog host came or went. */
  devicePresence(present: boolean): Promise<number>;
  /** ADR decision 9: require confirmation on every terminal. */
  setStrictDevices(strictDevices: boolean): Promise<RemoteGatewayStatus>;
  /** ADR amendment 3: allow or refuse automatic admission of a same-account computer. */
  setDesktopAutoAdmission(enabled: boolean): Promise<RemoteGatewayStatus>;
};

export type GatewayLinkBootstrap = {
  /** Apply the persisted switch; a no-op when the feature is off. */
  open(): Promise<void>;
  /**
   * Skip a pending reconnect backoff and dial now. Called when the machine
   * wakes or its network comes back; false when there was nothing to skip.
   */
  reconnectNow(): boolean;
  controller(): GatewayLinkController;
  dispose(): Promise<void>;
};

let activeGatewayLink: GatewayLinkBootstrap | null = null;

export function setActiveGatewayLink(bootstrap: GatewayLinkBootstrap | null): void {
  activeGatewayLink = bootstrap;
}

export function getActiveGatewayLink(): GatewayLinkBootstrap | null {
  return activeGatewayLink;
}

function failure(error: unknown, code: string): { code: string; message: string } {
  const reported = errorCodeOf(error);
  return { code: reported ?? code, message: error instanceof Error ? error.message : String(error) };
}

export function createGatewayLinkBootstrap(
  options: GatewayLinkBootstrapOptions,
): GatewayLinkBootstrap {
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => Date.now());
  const port = options.port;

  let configuredEnabled = false;
  let configuredUrl = "";
  let configuredStrictDevices = false;
  /**
   * Whether the stored row records a choice the user made. It is never the
   * input to the default decision (that reads `enabled`; see `open()`), only
   * something a save has to preserve.
   */
  let configuredDecided = false;
  /** On by default: absent in a stored setting means automatic admission is on. */
  let configuredDesktopAuto = true;
  let store: GatewayCredentialStore | null = null;
  let service: GatewayLinkService | null = null;
  let serviceInitialized = false;
  let disposed = false;
  /** Enrollment probe for the disabled path; failures are reported, not cached as "empty". */
  let enrollmentProbe: Promise<{ enrolled: boolean; hostId?: string; error?: Error }> | null = null;
  // Redacted push (§11.6): the notifier is owned by the bootstrap that also
  // owns the Agent Host, so the Host's events and the link's sender are one
  // object. Absent means this desktop reports no notification events.
  const notifier = options.notifyEnabled === false ? null : (options.notifier ?? null);

  const ensureStore = (): GatewayCredentialStore => {
    store ??= createGatewayCredentialStore({
      dataDir: options.dataDir,
      encryption: options.encryption,
      log: (level, message, data) => log(level, message, data),
    });
    return store;
  };

  /**
   * The last account join round, as the accounts page shows it (rollout R8
   * package E). Kept here because this bootstrap is the only place that runs the
   * round: the link service knows nothing about the paired-host roster.
   */
  let accountComputers: RemoteGatewayAccountComputers | undefined;
  /** The scheduled retry, if any. Owned here and cleared with the link. */
  let accountJoinTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Bumped whenever a round stops being wanted: a new connection, the link going
   * down, or disposal. A round that finishes under a newer generation is dropped
   * instead of reported, so a dead connection never writes its answer.
   */
  let accountJoinGeneration = 0;
  let accountJoinAttempt = 0;

  const decorate = (status: RemoteGatewayStatus): RemoteGatewayStatus => ({
    ...status,
    ...(configuredUrl ? { url: configuredUrl } : {}),
    ...(accountComputers ? { accountComputers } : {}),
  });

  /**
   * Whether the last status said `connected`. The account join round runs on the
   * transition into a live link, not on every status emit: the link reports the
   * same `connected` state on unrelated saves (a sub-switch, a device notice),
   * and re-running discovery per emit would ask the Gateway for the roster far
   * more often than the account can change.
   */
  let linkWasConnected = false;

  const clearAccountJoinTimer = (): void => {
    if (!accountJoinTimer) return;
    clearTimeout(accountJoinTimer);
    accountJoinTimer = null;
  };

  /**
   * Stop the chain: the link those rounds were about is gone. A round already in
   * flight is invalidated rather than cancelled — it has no side effect beyond
   * the registry work its caller owns — and its answer is dropped.
   */
  const cancelAccountJoin = (): void => {
    accountJoinGeneration += 1;
    accountJoinAttempt = 0;
    clearAccountJoinTimer();
  };

  /**
   * Report the current status again, so a round that finished on its own (a
   * retry that finally reached the Gateway) reaches the page without waiting for
   * the link's next unrelated change.
   */
  const pushStatus = (): void => {
    const current = service?.status();
    if (!current || disposed) return;
    emit(current);
  };

  /**
   * One discovery round, plus the retry it earns.
   *
   * The round is the only thing that turns the account's other computers into
   * remote hosts, and it runs on a connection transition — so a single failure
   * used to leave the list empty until the next restart, with nothing on screen
   * saying why. A failed round is retried on a bounded backoff while this link
   * stays up, and every outcome is reported in the status.
   */
  const runAccountJoin = async (input: AccountJoinInput, generation: number): Promise<void> => {
    const onAccountLinkUp = options.onAccountLinkUp;
    if (!onAccountLinkUp) return;
    let answer: AccountJoinOutcome | void;
    try {
      answer = await onAccountLinkUp(input);
    } catch (error) {
      answer = { state: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
    if (disposed || generation !== accountJoinGeneration) return;
    // A caller that reports nothing (a wiring that does not know the outcome)
    // leaves the page as it was: no reason to show, and none to retry against.
    if (!isAccountJoinOutcome(answer)) return;
    const delays = options.accountJoinRetryDelaysMs ?? ACCOUNT_JOIN_RETRY_DELAYS_MS;
    const delayMs = answer.state === "failed" && accountJoinAttempt < delays.length
      ? delays[accountJoinAttempt]
      : undefined;
    accountJoinAttempt = answer.state === "failed" ? accountJoinAttempt + 1 : 0;
    accountComputers = {
      state: answer.state,
      ...(answer.state === "joined" ? { computers: answer.computers } : { reason: answer.reason }),
      ...(answer.state === "failed" && answer.detail ? { detail: answer.detail } : {}),
      at: new Date(now()).toISOString(),
      ...(delayMs === undefined ? {} : { nextRetryAt: new Date(now() + delayMs).toISOString() }),
    };
    pushStatus();
    if (delayMs === undefined) return;
    clearAccountJoinTimer();
    accountJoinTimer = setTimeout(() => {
      accountJoinTimer = null;
      void runAccountJoin(input, generation);
    }, delayMs);
    // A pending retry must not keep the process alive on its own.
    accountJoinTimer.unref?.();
  };

  /**
   * Hand this computer's account identity to the account join round
   * (rollout R8 package E). Only account-mode credentials carry the endpoint
   * identity (`tlsServerName`), so the self-hosted flow — where there is no
   * account to join — never calls out.
   */
  const announceAccountComputers = (status: RemoteGatewayStatus): void => {
    const onAccountLinkUp = options.onAccountLinkUp;
    const publicOrigin = status.accountMode?.publicOrigin ?? "";
    const credentials = store?.credentials();
    const hostId = status.hostId ?? credentials?.hostId ?? "";
    if (!onAccountLinkUp || !publicOrigin || !hostId) return;
    if (!credentials?.tlsServerName) return;
    // A new connection is a new chain: whatever the previous one queued is void.
    cancelAccountJoin();
    void runAccountJoin(
      {
        publicOrigin,
        hostId,
        certificatePem: credentials.certificatePem,
        privateKeyPem: credentials.privateKeyPem,
      },
      accountJoinGeneration,
    );
  };

  const emit = (status: RemoteGatewayStatus): void => {
    const wasConnected = linkWasConnected;
    linkWasConnected = status.state === "connected";
    if (!linkWasConnected && wasConnected) {
      // The link those rounds were about is gone, and so is the retry they
      // promised: the report described a connection that no longer exists.
      cancelAccountJoin();
      accountComputers = undefined;
    }
    try {
      options.emitStatus(decorate(status));
    } catch (error) {
      log("warn", "gateway link status could not be delivered", { error: String(error) });
    }
    // Announced only after `linkWasConnected` is current: a round that reports
    // its outcome synchronously re-enters here through `pushStatus`, and it must
    // see this connection as already announced rather than start another round.
    if (linkWasConnected && !wasConnected) announceAccountComputers(status);
  };

  /**
   * Write the whole device-local `remoteGateway` row from the current state.
   *
   * host-core's `settings.set` shallow-merges the top level only
   * (`merge_settings_value` in `crates/host-core/src/rpc/mod.rs`), so an incoming
   * `remoteGateway` object replaces the stored one outright. Every save path must
   * therefore carry every field: a save that wrote only the switch would drop the
   * strict-mode and automatic-admission switches, and a save that wrote only a
   * sub-switch would drop `decided` — which is exactly the security downgrade and
   * the re-opened switch the three-state rule exists to prevent. One writer, one
   * complete row.
   *
   * Optional fields are written only when they are on, matching the shape the
   * reader treats as the default (`strictDevices` absent = off, and
   * `desktopAutoAdmission` absent = on). `decided` is written whenever this
   * desktop is recording a real choice.
   */
  const persist = async (): Promise<void> => {
    await options.saveSettings({
      enabled: configuredEnabled,
      url: configuredUrl,
      ...(configuredDecided ? { decided: true } : {}),
      ...(configuredStrictDevices ? { strictDevices: true } : {}),
      ...(configuredDesktopAuto ? {} : { desktopAutoAdmission: false }),
    });
  };
  const ensureService = (): GatewayLinkService => {
    if (service) return service;
    const created = createGatewayLinkService({
      port,
      store: ensureStore(),
      dataDir: options.dataDir,
      agentHost: options.getAgentHost,
      getHost: options.getHost,
      serverVersion: options.serverVersion,
      log,
      now,
      strictDevices: configuredStrictDevices,
      desktopAutoAdmission: configuredDesktopAuto,
      ...(notifier ? { notifier } : {}),
      // Package D: the session controls and the read-only file panel a
      // desktop-class device of this account may use, wired exactly as the
      // app's own IPC does.
      ...(options.isSessionBusy ? { isSessionBusy: options.isSessionBusy } : {}),
      ...(options.removeSession ? { removeSession: options.removeSession } : {}),
      // Each sub-switch save writes the whole row through `persist()`: host-core
      // replaces the `remoteGateway` object wholesale, so a partial write would
      // drop the sibling switches (see the comment on `persist`).
      saveStrictDevices: async (strictDevices) => {
        configuredStrictDevices = strictDevices;
        configuredDecided = true;
        await persist();
      },
      // Same rule for the automatic-admission switch (ADR amendment 3).
      saveDesktopAutoAdmission: async (desktopAutoAdmission) => {
        configuredDesktopAuto = desktopAutoAdmission;
        configuredDecided = true;
        await persist();
      },
      ...(options.emitDeviceRequest ? { emitDeviceRequest: options.emitDeviceRequest } : {}),
      ...(options.emitDeviceNotice ? { emitDeviceNotice: options.emitDeviceNotice } : {}),
    });
    created.onChange(emit);
    service = created;
    return created;
  };

  /**
   * System wake and network-return hints (protocol §11.4 rule 5). Owned by this
   * bootstrap: created with the first activation, disposed with the link, so a
   * hint can never reach a service that is already gone.
   */
  let wakeWatch: LinkWakeWatch | null = null;
  const startWakeWatch = (): void => {
    const sources = options.wakeSources;
    if (wakeWatch || !sources) return;
    wakeWatch = createLinkWakeWatch({
      sources,
      ...(options.wakePollMs === undefined ? {} : { pollMs: options.wakePollMs }),
      onWake: (reason) => {
        // The hint never dials by itself: the link knows whether it has a
        // backoff to skip, and a healthy link answers "nothing to do".
        const reconnected = service?.reconnectNow() ?? false;
        log("info", "system wake hint for the gateway link", { reason, reconnected });
      },
      log: (level, message, data) => log(level, message, data),
    });
  };

  /**
   * Create the service on demand and apply the switch once. Initialization is
   * idempotent per service instance so calling it from several entry points
   * cannot start the link twice.
   */
  const activate = async (): Promise<GatewayLinkService> => {
    const created = ensureService();
    if (!serviceInitialized) {
      serviceInitialized = true;
      await created.initialize({ enabled: configuredEnabled });
    }
    // The link is now the owner of a socket, so it is also the owner of the
    // wake hints that shorten its recovery.
    startWakeWatch();
    return created;
  };

  const probeEnrollment = async (): Promise<{ enrolled: boolean; hostId?: string; error?: Error }> => {
    enrollmentProbe ??= (async () => {
      const candidate = ensureStore();
      await candidate.open();
      return { enrolled: candidate.enrolled(), hostId: candidate.hostId() };
    })().catch((error: unknown) => {
      log("error", "gateway credentials could not be read", { error: String(error) });
      enrollmentProbe = null;
      return { enrolled: false, error: error instanceof Error ? error : new Error(String(error)) };
    });
    return enrollmentProbe;
  };
  /**
   * Whether account mode could work, read without enrolling or dialing.
   *
   * A fresh install has no other way in: the switch waits for an enrollment and
   * the enrollment waits for the switch, so the page needs this answer to offer
   * the switch at all. It follows the overlay and the Router key, both of which
   * change without the switch being touched, so this is a single flight and not
   * a cache: concurrent callers share one read, and the next read asks again.
   * Nothing here runs on a timer — host-core pushes no EasyTier-state event to
   * subscribe to, so this runs on the status reads the page already makes.
   */
  let accountModeProbe: Promise<RemoteGatewayAccountMode | undefined> | null = null;
  const probeAccountMode = async (): Promise<RemoteGatewayAccountMode | undefined> => {
    if (!accountModeProbe) {
      const read = readAccountModeAvailability(options.getHost()).then(
        (mode) => mode,
        (error: unknown) => {
          log("warn", "account mode availability could not be read", { error: String(error) });
          return { available: false, reason: String(error) } satisfies RemoteGatewayAccountMode;
        },
      );
      // Released when the read settles: a desktop that finished connecting its
      // overlay, or that added a Router key, must not keep showing the first
      // answer for the rest of the session.
      accountModeProbe = read.finally(() => {
        accountModeProbe = null;
      });
    }
    return accountModeProbe;
  };


  /** The status a disabled feature reports: honest about enrollment, but idle. */
  const disabledStatus = async (): Promise<RemoteGatewayStatus> => {
    const [probe, accountMode] = await Promise.all([probeEnrollment(), probeAccountMode()]);
    return {
      state: probe.error ? "error" : "disabled",
      since: new Date(now()).toISOString(),
      enabled: false,
      enrolled: probe.enrolled,
      ...(probe.hostId ? { hostId: probe.hostId } : {}),
      ...(configuredUrl ? { url: configuredUrl } : {}),
      ...(probe.error ? { lastError: failure(probe.error, GATEWAY_LINK_FAILED) } : {}),
      // Account mode is what makes the switch usable before any enrollment
      // exists, so the page needs it even while the feature is off.
      ...(accountMode ? { accountMode } : {}),
      // The sub-switches are persisted device-local choices, and the page shows
      // them whenever account mode is present — including while the link is
      // off. Omitting them here would draw the user's strict mode and
      // automatic-admission choices as their defaults.
      strictDevices: configuredStrictDevices,
      desktopAutoAdmission: configuredDesktopAuto,
    };
  };

  /**
   * Mutations run strictly in call order. The controller awaits the settings
   * write and the lazy service creation before it reaches the link, so two
   * quick switch calls would otherwise interleave and let an earlier intent
   * land last.
   */
  let commandQueue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(command: () => Promise<T>): Promise<T> => {
    const run = commandQueue.then(command);
    commandQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const controller: GatewayLinkController = {
    async status() {
      if (!service) return disabledStatus();
      // Off: the service re-reads account mode, because that answer is what
      // would offer the switch again. On: the running link already keeps it
      // current, so a status read stays a plain snapshot.
      const current = service.status();
      if (current.enabled) return decorate(current);
      return decorate(await service.refreshStatus());
    },
    setEnabled(enabled) {
      return enqueue(async () => {
        if (disposed) {
          throw Object.assign(new Error("the gateway link is shutting down"), {
            errorCode: GATEWAY_LINK_UNAVAILABLE,
          });
        }
        // Persist first: a crash between the two leaves the switch truthful
        // and the next boot dials (or stays off) accordingly. The row carries
        // the sibling switches too, so turning the link off cannot silently
        // reset strict mode or re-enable automatic admission.
        configuredEnabled = enabled;
        configuredDecided = true;
        await persist();
        if (!enabled) {
          if (service) {
            await service.setEnabled(false);
            return decorate(service.status());
          }
          return disabledStatus();
        }
        const created = await activate();
        await created.setEnabled(true);
        return decorate(created.status());
      });
    },
    enroll(input) {
      return enqueue(async () => {
        const created = await activate();
        // Enrollment works with the switch off too: the credentials are stored
        // and the link starts the next time the switch is on.
        await created.enroll(input);
        configuredUrl = input.url.trim();
        configuredDecided = true;
        await persist();
        return decorate(created.status());
      });
    },
    async createPairingCode() {
      const created = await activate();
      return created.createPairingCode();
    },
    async listDevices() {
      const created = await activate();
      return created.listDevices();
    },
    async revokeDevice(deviceId) {
      const created = await activate();
      return created.revokeDevice(deviceId);
    },
    async answerDeviceRequest(requestId, approved) {
      // The dialog is answered against the live link; a stopped link has no
      // pending request, and the service reports that as "no".
      if (!service) return false;
      return service.answerDeviceRequest(requestId, approved);
    },
    async pendingDeviceRequests() {
      return service?.pendingDeviceRequests() ?? [];
    },
    async devicePresence(present) {
      return service?.devicePresence(present) ?? 0;
    },
    setStrictDevices(strictDevices) {
      return enqueue(async () => {
        if (disposed) {
          throw Object.assign(new Error("the gateway link is shutting down"), {
            errorCode: GATEWAY_LINK_UNAVAILABLE,
          });
        }
        const created = await activate();
        return decorate(await created.setStrictDevices(strictDevices));
      });
    },
    setDesktopAutoAdmission(enabled) {
      return enqueue(async () => {
        if (disposed) {
          throw Object.assign(new Error("the gateway link is shutting down"), {
            errorCode: GATEWAY_LINK_UNAVAILABLE,
          });
        }
        const created = await activate();
        return decorate(await created.setDesktopAutoAdmission(enabled));
      });
    },
  };
  const result: GatewayLinkBootstrap = {
    async open() {
      let settings: AppSettings | null = null;
      try {
        settings = await options.getSettings();
      } catch (error) {
        log("warn", "gateway settings could not be read", { error: String(error) });
      }
      const configured = settings?.remoteGateway;
      configuredEnabled = configured?.enabled === true;
      configuredUrl = typeof configured?.url === "string" ? configured.url : "";
      configuredStrictDevices = configured?.strictDevices === true;
      configuredDecided = configured?.decided === true;
      configuredDesktopAuto = configured?.desktopAutoAdmission !== false;

      // Security §3.8 / gate 27. "Never chosen" is defined by what is on disk,
      // not by a marker added later: only a missing `remoteGateway` object, or
      // one without an `enabled` field, is a user who has not answered. **A row
      // that carries `enabled: false` is an explicit off, with or without
      // `decided`** — every build that could write such a row wrote it from the
      // switch's own state, so treating it as a first visit would let an upgrade
      // override a decision the user already made (and the switch's own saves
      // would then re-enable it).
      //
      // Account mode defaults the "never chosen" case on — the account already
      // names this desktop — while the self-hosted flow keeps its "off by
      // default" reading, which was written for a Gateway the user has to
      // configure first.
      if (!configuredEnabled && configured?.enabled === undefined) {
        const mode = await probeAccountMode();
        if (mode?.available === true) {
          configuredEnabled = true;
          configuredDecided = true;
          try {
            await persist();
          } catch (error) {
            // A settings write that fails must not leave the link half-on: the
            // next boot would read "never chosen" again and re-decide.
            configuredEnabled = false;
            log("warn", "account-mode default could not be stored", { error: String(error) });
            return;
          }
          log("info", "account mode turned the remote-control switch on for a user who never chose");
        }
      }
      // S12: an absent or disabled setting must not create a store, a server,
      // or a socket. The switch flips this through `setEnabled`.
      if (!configuredEnabled) return;
      await activate();
    },
    reconnectNow() {
      // Nothing is created by a hint: with the link never activated there is no
      // service to ask, and the answer is simply "nothing to skip".
      return service?.reconnectNow() ?? false;
    },
    controller() {
      return controller;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      // No hint may reach a service that is about to be disposed.
      wakeWatch?.dispose();
      wakeWatch = null;
      // A queued retry outlives nothing: the link it would report on is gone.
      cancelAccountJoin();
      const current = service;
      service = null;
      serviceInitialized = false;
      if (current) await current.dispose();
      if (activeGatewayLink === result) activeGatewayLink = null;
    },
  };
  return result;
}
