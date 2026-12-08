import { useTranslation } from "react-i18next";
import type { ConfigSyncState } from "@minih-agent/shared";
import { Badge, Button, PasswordInput, SettingsToggle } from "../ui";
import { IconCloudDown, IconShield } from "../icons";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { configSyncStatusTone } from "../../features/settings/config-sync-status";

function formatStamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

const STATUS_KEYS: Record<ConfigSyncState["status"], string> = {
  notConfigured: "settings.configSync.status.notConfigured",
  locked: "settings.configSync.status.locked",
  upToDate: "settings.configSync.status.upToDate",
  localChangesPending: "settings.configSync.status.localChangesPending",
  syncing: "settings.configSync.status.syncing",
  offline: "settings.configSync.status.offline",
  unsupportedServer: "settings.configSync.status.unsupportedServer",
  versionSkew: "settings.configSync.status.versionSkew",
  conflict: "settings.configSync.status.conflict",
  awaitingActivation: "settings.configSync.status.awaitingActivation",
  paused: "settings.configSync.status.paused",
  error: "settings.configSync.status.error",
};

/**
 * Where this device stands, and the two controls that change it.
 *
 * A locked vault replaces the pause switch with the unlock field: nothing can
 * run until the vault key is available, so pausing would be a second, weaker
 * answer to the same state.
 */
export function ConfigSyncStatusCard({
  state,
  disabled,
  busy,
  backupPassword,
  onBackupPasswordChange,
  onSync,
  onUnlock,
  onTogglePause,
}: {
  state: ConfigSyncState;
  disabled: boolean;
  busy: boolean;
  backupPassword: string;
  onBackupPasswordChange: (value: string) => void;
  onSync: () => void;
  onUnlock: () => void;
  onTogglePause: () => void;
}) {
  const { t } = useTranslation();
  const locked = state.locked;
  return (
    <SettingsCard title={t("settings.configSync.statusTitle")}>
      <SettingsRow
        title={t("settings.configSync.statusLabel")}
        detail={
          <>
            <span>{state.accountEndpoint}</span>
            {state.lastSuccessAt ? (
              <span>
                {" · "}
                {t("settings.configSync.lastSuccess", { date: formatStamp(state.lastSuccessAt) })}
              </span>
            ) : null}
          </>
        }
      >
        <div className="settings-config-sync-actions">
          <Badge tone={configSyncStatusTone(state.status)}>{t(STATUS_KEYS[state.status])}</Badge>
          {!locked ? (
            <Button variant="primary" onClick={onSync} disabled={disabled || busy || state.paused}>
              <IconCloudDown size={14} />
              {t(
                state.mode === "backup"
                  ? "settings.configSync.backupNow"
                  : "settings.configSync.syncNow",
              )}
            </Button>
          ) : null}
        </div>
      </SettingsRow>
      {locked ? (
        <SettingsRow
          title={t("settings.configSync.unlockTitle")}
          description={t("settings.configSync.unlockDescription")}
        >
          <div className="settings-config-sync-password-actions">
            <PasswordInput
              value={backupPassword}
              onChange={(event) => onBackupPasswordChange(event.target.value)}
              aria-label={t("settings.configSync.backupPassword")}
              autoComplete="current-password"
              showLabel={t("settings.configSync.showPassword")}
              hideLabel={t("settings.configSync.hidePassword")}
              disabled={disabled}
            />
            <Button variant="primary" onClick={onUnlock} disabled={disabled || !backupPassword}>
              <IconShield size={14} />
              {t("settings.configSync.unlock")}
            </Button>
          </div>
        </SettingsRow>
      ) : (
        <SettingsRow
          title={t("settings.configSync.pauseTitle")}
          description={t("settings.configSync.pauseDescription")}
        >
          <SettingsToggle
            checked={state.paused}
            label={t("settings.configSync.pauseTitle")}
            disabled={disabled}
            onChange={onTogglePause}
          />
        </SettingsRow>
      )}
    </SettingsCard>
  );
}
