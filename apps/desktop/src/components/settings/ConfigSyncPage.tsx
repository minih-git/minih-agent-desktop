import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ConfigSyncCategorySelection,
  ConfigSyncHistoryEntry,
  ConfigSyncProgress,
  ConfigSyncResolution,
  ConfigSyncSkillPackageChoice,
  ConfigSyncState,
} from "@minih-agent/shared";
import { configSyncApi } from "../../lib/config-sync-api";
import { IconRefresh } from "../icons";
import { configSyncProgressView } from "../../features/settings/config-sync-progress";
import { accountRequiredShown, stateLoadFailed } from "../../features/settings/config-sync-status";
import { joinStrategyOffered } from "../../features/settings/config-sync-join";
import { useAppStore } from "../../stores/app-store";
import {
  cacheConfigSyncHistory,
  cacheConfigSyncState,
  clearConfigSyncDraft,
  getCachedConfigSyncHistory,
  getCachedConfigSyncState,
  hasFreshConfigSyncHistory,
  readConfigSyncDraft,
  writeConfigSyncDraft,
} from "../../features/settings/config-sync-preferences";
import { ConfigSyncError } from "./ConfigSyncError";
import { ConfigSyncApprovals } from "./ConfigSyncApprovals";
import { ConfigSyncSetupCard } from "./ConfigSyncSetupCard";
import { ConfigSyncStatusCard } from "./ConfigSyncStatusCard";
import { ConfigSyncHistory } from "./ConfigSyncHistory";
import { ConfigSyncResolutions } from "./ConfigSyncResolutions";
import { ConfigSyncDevices } from "./ConfigSyncDevices";
import { ConfigSyncSkipped } from "./ConfigSyncSkipped";
import { ConfigSyncVaultSettings } from "./ConfigSyncVaultSettings";
import {
  type ConfigSyncForm,
  clearConfigSyncFormSecrets,
  configSyncConfigureInput,
  draftFromForm,
  draftFromState,
  initialConfigSyncForm,
  selectionFromDraft,
} from "../../features/settings/config-sync-form";

type BusyOperation =
  | "test"
  | "configure"
  | "sync"
  | "unlock"
  | "map"
  | "history"
  | "restore"
  | "password"
  | "skill"
  | "resolution"
  | "disconnect";

/**
 * The cloud-sync settings page.
 *
 * It owns the host conversation — state, history, resolutions, progress — and
 * hands each slice to one card that renders it. Nothing here formats a sentence
 * or decides a layout: a card owns its copy and its controls, so the page stays
 * a wiring point that cannot grow a second responsibility.
 *
 * Two rules drive the visible states. A read that failed is never an account
 * problem: it offers a reload, because the account card would send the user
 * somewhere that cannot fix a local read. And a merge is automatic, so the page
 * shows the decisions the host already made, not a choice between two sides.
 */
export function ConfigSyncPage() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const setSettingsTab = useAppStore((state) => state.setSettingsTab);
  const [initialDraft] = useState(() => readConfigSyncDraft());
  const [state, setState] = useState<ConfigSyncState | null>(() => getCachedConfigSyncState());
  // A cached state paints immediately when the user returns to the page. A
  // first visit still refreshes in the background, but never blocks the draft
  // form from being useful.
  const [loading, setLoading] = useState(() => getCachedConfigSyncState() === null);
  const [busy, setBusy] = useState<BusyOperation | null>(null);
  /** The last progress the host reported for a manual sync, if one is running. */
  const [progress, setProgress] = useState<ConfigSyncProgress | null>(null);
  const [history, setHistory] = useState<ConfigSyncHistoryEntry[]>(() =>
    getCachedConfigSyncHistory(),
  );
  /** `null` means the log has not been read on this visit. */
  const [resolutions, setResolutions] = useState<ConfigSyncResolution[] | null>(null);
  /**
   * Whether the vault already existed when the connection was tested. It is the
   * only reason to ask a first join which side wins, so it starts unknown.
   */
  const [vaultExists, setVaultExists] = useState<boolean | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<ConfigSyncForm>(() => initialConfigSyncForm(initialDraft));
  const [selection, setSelection] = useState<ConfigSyncCategorySelection>(() =>
    selectionFromDraft(initialDraft.categories),
  );
  const mountedRef = useRef(true);
  const formDirtyRef = useRef(initialDraft.saved === false);
  const stateRequestRef = useRef(0);
  const historyRequestRef = useRef(0);

  const applyState = useCallback((next: ConfigSyncState) => {
    // A host event or an explicit action is newer than any page-open refresh
    // still in flight. Invalidating that request prevents stale state from
    // replacing the result the user just triggered.
    stateRequestRef.current += 1;
    if (cacheConfigSyncState(next)) {
      historyRequestRef.current += 1;
      setHistory([]);
      setResolutions(null);
    }
    setState(next);
    setLoading(false);
  }, []);

  const hydrateSavedFields = useCallback((next: ConfigSyncState) => {
    if (formDirtyRef.current || !next.configured) return;
    const draft = draftFromState(next);
    // A clean form contains no transient credentials. Do not restore them from
    // a stale closure when Host broadcasts a background sync status update.
    setForm((current) => ({ ...current, ...initialConfigSyncForm(draft) }));
    setSelection(selectionFromDraft(draft.categories));
    writeConfigSyncDraft({ ...draft, saved: true });
  }, []);

  const refreshHistory = useCallback(async (showError: boolean) => {
    const requestId = ++historyRequestRef.current;
    try {
      const next = await configSyncApi.listHistory();
      if (!mountedRef.current || requestId !== historyRequestRef.current) return;
      cacheConfigSyncHistory(next);
      setHistory(next);
    } catch (cause) {
      if (!showError || !mountedRef.current || requestId !== historyRequestRef.current) {
        return;
      }
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  const refreshResolutions = useCallback(async () => {
    try {
      const next = await configSyncApi.listResolutions();
      if (!mountedRef.current) return;
      setResolutions(next);
    } catch (cause) {
      if (!mountedRef.current) return;
      // The log is supplementary: a read failure must not hide the sync state.
      setResolutions([]);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  const clearHistory = useCallback(() => {
    historyRequestRef.current += 1;
    cacheConfigSyncHistory([]);
    setHistory([]);
    setResolutions(null);
  }, []);

  const refresh = useCallback(async () => {
    const requestId = ++stateRequestRef.current;
    try {
      const next = await configSyncApi.getState();
      if (!mountedRef.current || requestId !== stateRequestRef.current) return;
      setError(null);
      applyState(next);
      hydrateSavedFields(next);
      if (next.configured && !next.locked && !next.stateError) {
        // History is supplementary. It should not hold the whole settings
        // surface behind a remote request, and a short-lived cache avoids a
        // second network round-trip when the user revisits the page.
        if (!hasFreshConfigSyncHistory()) void refreshHistory(false);
      } else {
        clearHistory();
      }
    } catch (cause) {
      if (!mountedRef.current || requestId !== stateRequestRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current && requestId === stateRequestRef.current) {
        setLoading(false);
      }
    }
  }, [applyState, clearHistory, hydrateSavedFields, refreshHistory]);

  const loadHistory = useCallback(async () => {
    if (!state?.configured || state.locked) return;
    setBusy("history");
    try {
      await refreshHistory(true);
    } finally {
      setBusy(null);
    }
  }, [refreshHistory, state?.configured, state?.locked]);

  useEffect(() => {
    void refresh();
    return configSyncApi.onChanged((next) => {
      applyState(next);
      hydrateSavedFields(next);
      if (next.configured && !next.locked && !next.stateError && !hasFreshConfigSyncHistory()) {
        void refreshHistory(false);
      } else if (!next.configured || next.locked) {
        clearHistory();
      }
    });
  }, [applyState, clearHistory, hydrateSavedFields, refresh, refreshHistory]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      historyRequestRef.current += 1;
    };
  }, []);

  // The report is only shown while the page is running a sync itself, so an
  // automatic run stays silent; the subscription is dropped with the page.
  useEffect(() => configSyncApi.onProgress((next) => setProgress(next)), []);

  const updateForm = <K extends keyof ConfigSyncForm,>(key: K, value: ConfigSyncForm[K]) => {
    formDirtyRef.current = true;
    setForm((current) => ({ ...current, [key]: value }));
  };

  const updateSelection = (key: keyof ConfigSyncCategorySelection, value: boolean) => {
    formDirtyRef.current = true;
    setSelection((current) => ({ ...current, [key]: value }));
  };

  useEffect(() => {
    if (!formDirtyRef.current) return;
    writeConfigSyncDraft(draftFromForm(form, selection));
  }, [form, selection]);

  const run = async (operation: "test" | "configure" | "sync" | "unlock" | "disconnect") => {
    setBusy(operation);
    setError(null);
    try {
      if (operation === "test") {
        const result = await configSyncApi.test();
        // The probe is the only place the page learns whether the vault already
        // exists, which is what offers a first join its strategy.
        setVaultExists(result.vaultExists);
        showToast(t("settings.configSync.testSuccess"), { variant: "success" });
      } else if (operation === "configure") {
        clearHistory();
        const configuredState = await configSyncApi.configure(
          configSyncConfigureInput(
            form,
            selection,
            t("settings.configSync.defaultDevice"),
            vaultExists,
          ),
        );
        // Show the saved connection immediately while the first full sync is
        // still running. The previous flow kept the page in its unconfigured
        // shape until sync completed, which made a slow first setup look stuck.
        applyState(configuredState);
        formDirtyRef.current = false;
        hydrateSavedFields(configuredState);
        setForm(clearConfigSyncFormSecrets);
        // A join is answered once; later saves keep the host's own strategy.
        setVaultExists(undefined);
        applyState(await configSyncApi.syncNow());
        void refreshHistory(false);
        showToast(t("settings.configSync.configured"), { variant: "success" });
      } else if (operation === "sync") {
        applyState(await configSyncApi.syncNow());
        void refreshHistory(false);
        if (resolutions) void refreshResolutions();
      } else if (operation === "unlock") {
        applyState(await configSyncApi.unlock(form.backupPassword));
        setForm((current) => ({ ...current, backupPassword: "" }));
      } else {
        applyState(await configSyncApi.disconnect());
        clearConfigSyncDraft();
        clearHistory();
        formDirtyRef.current = false;
        setForm(initialConfigSyncForm());
        setSelection(selectionFromDraft());
        setVaultExists(undefined);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      await refresh();
    } finally {
      // The request's own answer ends the run: once it has settled, whatever
      // the last report said is already stale.
      setProgress(null);
      setBusy(null);
    }
  };

  const changePassword = async () => {
    setBusy("password");
    setError(null);
    try {
      applyState(
        await configSyncApi.changePassword({
          currentPassword: form.currentBackupPassword,
          newPassword: form.newBackupPassword,
        }),
      );
      setForm((current) => ({
        ...current,
        currentBackupPassword: "",
        newBackupPassword: "",
      }));
      showToast(t("settings.configSync.passwordChanged"), { variant: "success" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  // The answer decides what leaves this device, so it is stored and the host
  // re-captures: the page redraws with the new choice, and the next sync (or
  // the automatic one) uses it.
  const decideSkillPackage = async (
    skillId: string,
    choice: ConfigSyncSkillPackageChoice,
  ) => {
    setBusy("skill");
    setError(null);
    try {
      applyState(await configSyncApi.setSkillChoice({ skillId, choice }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };
  const restore = async (entry: ConfigSyncHistoryEntry) => {
    const propagate = state?.mode === "sync";
    if (
      !window.confirm(
        t(propagate ? "settings.configSync.restoreConfirm" : "settings.configSync.restoreBackupConfirm"),
      )
    ) {
      return;
    }
    setBusy("restore");
    setError(null);
    try {
      applyState(
        await configSyncApi.restore({
          revisionId: entry.revisionId,
          acknowledgePropagation: propagate,
        }),
      );
      await refreshHistory(true);
      showToast(t("settings.configSync.restoreStarted"), { variant: "success" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  // A restored resolution is an ordinary local edit: the host writes it back
  // with a fresh clock, so the next run publishes it and the log entry is gone.
  const restoreResolution = async (resolution: ConfigSyncResolution) => {
    setBusy("resolution");
    setError(null);
    try {
      applyState(await configSyncApi.restoreResolution({ id: resolution.id }));
      await refreshResolutions();
      showToast(t("settings.configSync.resolutionRestored"), { variant: "success" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const approve = async (approvalId: string, digest: string, accepted: boolean) => {
    setBusy("sync");
    setError(null);
    try {
      const next = accepted
        ? await configSyncApi.approve({ approvalId, digest })
        : await configSyncApi.reject({ approvalId, digest });
      applyState(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const togglePause = async () => {
    setBusy("sync");
    setError(null);
    try {
      applyState(await configSyncApi.pause(!state?.paused));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const configured = state?.configured === true;
  const locked = state?.locked === true;
  const stateReady = state !== null;
  const syncing = state?.status === "syncing";
  const controlsBusy = busy !== null || syncing;
  const connectionReady = state?.accountConnected === true;
  const loadFailed = stateLoadFailed(state, error);
  const accountRequired = accountRequiredShown(state, error);
  const vaultPasswordReady =
    form.backupPassword.length === 0
      ? configured && !locked
      : form.backupPassword.length >= 8;
  // The question belongs to a first join only: an existing vault, no acknowledged
  // baseline yet, and an account that can be configured here.
  const joinOffered = !configured && connectionReady && joinStrategyOffered(vaultExists);
  // Host progress continues independently of this view; a page reopened while
  // syncing listens for the remaining reports and keeps duplicate actions off.
  const syncProgress =
    (syncing || busy === "sync" || busy === "configure") && progress
      ? configSyncProgressView(progress)
      : null;

  return (
    <div className="settings-stack settings-config-sync" aria-busy={loading || undefined}>
      <p className="settings-config-sync-intro">
        {t("settings.configSync.connectionDescription")}
      </p>
      {loading && !state ? (
        <div className="settings-config-sync-refresh" role="status">
          <IconRefresh size={14} />
          {t("common.loading")}
        </div>
      ) : null}
      {loadFailed && state === null ? (
        <ConfigSyncError message={error ?? t("settings.configSync.loadFailedBody")} />
      ) : null}
      {error && state !== null ? <ConfigSyncError message={error} /> : null}
      {state?.lastError && !error ? <ConfigSyncError message={state.lastError} /> : null}
      {state?.configured ? (
        <ConfigSyncStatusCard
          state={state}
          disabled={controlsBusy}
          busy={busy === "sync"}
          backupPassword={form.backupPassword}
          onBackupPasswordChange={(value) => updateForm("backupPassword", value)}
          onSync={() => void run("sync")}
          onUnlock={() => void run("unlock")}
          onTogglePause={() => void togglePause()}
        />
      ) : null}

      {/* Progress is independent of setup, including the first configuration. */}
      {syncProgress ? (
        <div className="settings-config-sync-progress">
          <div className="settings-config-sync-progress-head">
            <span className="settings-config-sync-progress-title">
              {t("settings.configSync.progressTitle")}
            </span>
            <span className="settings-config-sync-progress-phase" role="status">
              {t(syncProgress.phaseKey)}
            </span>
          </div>
          {syncProgress.determinate ? (
            <div
              className="settings-config-sync-progress-bar"
              role="progressbar"
              aria-label={t("settings.configSync.progressTitle")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={syncProgress.percent}
              aria-valuetext={syncProgress.fraction ?? undefined}
            >
              <span
                className="settings-config-sync-progress-bar-fill"
                style={{ width: `${syncProgress.percent}%` }}
              />
            </div>
          ) : null}
          {syncProgress.determinate ? (
            <div className="settings-config-sync-progress-figures">
              {syncProgress.objects ? (
                <span>{t("settings.configSync.progress.objects", syncProgress.objects)}</span>
              ) : null}
              {syncProgress.bytes ? (
                <span>{t("settings.configSync.progress.bytes", syncProgress.bytes)}</span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <ConfigSyncSetupCard
        state={state}
        form={form}
        selection={selection}
        loading={loading}
        disabled={controlsBusy}
        busy={busy !== null}
        connectionReady={connectionReady}
        vaultPasswordReady={vaultPasswordReady}
        stateReady={stateReady}
        accountRequired={accountRequired}
        loadFailed={loadFailed}
        joinOffered={joinOffered}
        initiallyOpen={initialDraft.saved === false}
        onTest={() => void run("test")}
        onConfigure={() => void run("configure")}
        onRetryLoad={() => void refresh()}
        onGoToAccounts={() => setSettingsTab("accounts")}
        onUpdateForm={updateForm}
        onUpdateSelection={updateSelection}
      />

      {configured ? (
        <>
          <ConfigSyncApprovals
            approvals={state?.pendingApprovals ?? []}
            disabled={controlsBusy}
            onApprove={(approvalId, digest) => void approve(approvalId, digest, true)}
            onReject={(approvalId, digest) => void approve(approvalId, digest, false)}
          />

          <ConfigSyncSkipped
            entities={state?.skippedEntities}
            disabled={controlsBusy}
            onChoose={(skillId, choice) => void decideSkillPackage(skillId, choice)}
          />
          <ConfigSyncHistory
            preview={state?.preview}
            history={history}
            mode={state?.mode ?? "sync"}
            locked={locked}
            disabled={controlsBusy}
            busy={busy === "history" || busy === "restore"}
            onRefresh={() => void loadHistory()}
            onRestore={(entry) => void restore(entry)}
          />

          <ConfigSyncResolutions
            resolutions={resolutions}
            count={state?.recentResolutionCount ?? 0}
            disabled={controlsBusy || locked}
            busy={busy === "resolution"}
            onRestore={(resolution) => void restoreResolution(resolution)}
            onRefresh={() => void refreshResolutions()}
          />

          <ConfigSyncDevices devices={state?.devices} storage={state?.storage} />

          <ConfigSyncVaultSettings
            form={form}
            locked={locked}
            disabled={controlsBusy}
            onChange={updateForm}
            onChangePassword={() => void changePassword()}
            onDisconnect={() => void run("disconnect")}
          />
        </>
      ) : null}
    </div>
  );
}
