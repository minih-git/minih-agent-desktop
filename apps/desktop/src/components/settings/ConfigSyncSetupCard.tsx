import { useTranslation } from "react-i18next";
import type { ConfigSyncCategorySelection, ConfigSyncState } from "@minih-agent/shared";
import { Button, Field, Input, PasswordInput, SettingsToggle } from "../ui";
import { IconCloudDown, IconRefresh } from "../icons";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { ConfigSyncScopeFields } from "./ConfigSyncScopeFields";
import { ConfigSyncJoinStrategyField } from "./ConfigSyncJoinStrategyField";
import type { ConfigSyncForm } from "../../features/settings/config-sync-form";

/**
 * The setup card: which account backs the vault, what travels, and the two
 * preferences that decide how it runs.
 *
 * Three situations share the card because they are the same decision seen at
 * different moments: a connected account configures, a missing account points
 * at the Accounts page, and an unreadable state offers a reload — never the
 * account prompt, which would send the user somewhere that cannot help.
 */
export function ConfigSyncSetupCard({
  state,
  form,
  selection,
  loading,
  disabled,
  busy,
  connectionReady,
  vaultPasswordReady,
  stateReady,
  accountRequired,
  loadFailed,
  joinOffered,
  initiallyOpen,
  onTest,
  onConfigure,
  onRetryLoad,
  onGoToAccounts,
  onUpdateForm,
  onUpdateSelection,
}: {
  state: ConfigSyncState | null;
  form: ConfigSyncForm;
  selection: ConfigSyncCategorySelection;
  loading: boolean;
  disabled: boolean;
  busy: boolean;
  connectionReady: boolean;
  vaultPasswordReady: boolean;
  stateReady: boolean;
  accountRequired: boolean;
  loadFailed: boolean;
  /** Whether this is a first join into a vault that already exists. */
  joinOffered: boolean;
  initiallyOpen: boolean;
  onTest: () => void;
  onConfigure: () => void;
  onRetryLoad: () => void;
  onGoToAccounts: () => void;
  onUpdateForm: <K extends keyof ConfigSyncForm>(key: K, value: ConfigSyncForm[K]) => void;
  onUpdateSelection: (key: keyof ConfigSyncCategorySelection, value: boolean) => void;
}) {
  const { t } = useTranslation();
  const configured = state?.configured === true;
  const locked = state?.locked === true;
  const accountConnected = state?.accountConnected === true;
  return (
    <SettingsCard>
      <SettingsDisclosure
        title={t("settings.configSync.connectionTitle")}
        open={!configured || initiallyOpen}
      >
        {loadFailed ? (
          <div className="settings-config-sync-approval" role="note">
            <div>
              <div className="settings-config-sync-approval-title">
                {t("settings.configSync.loadFailedTitle")}
              </div>
              <div className="settings-config-sync-approval-meta">
                {t("settings.configSync.loadFailedBody")}
              </div>
            </div>
            <Button variant="primary" onClick={onRetryLoad} disabled={loading}>
              <IconRefresh size={14} />
              {t("settings.configSync.retryLoad")}
            </Button>
          </div>
        ) : accountConnected ? (
          <>
            <SettingsRow
              title={t("settings.configSync.accountTitle")}
              detail={
                <span aria-label={t("settings.configSync.accountEndpointLabel")}>
                  {state?.accountEndpoint}
                </span>
              }
            >
              <Button
                variant="secondary"
                onClick={onTest}
                disabled={disabled || busy || loading || !stateReady}
              >
                <IconRefresh size={14} />
                {t("settings.configSync.testConnection")}
              </Button>
            </SettingsRow>
            <p className="settings-config-sync-note">
              {t("settings.configSync.accountBackupNote")}
            </p>
            <SettingsRow
              title={t("settings.configSync.mode")}
              description={t("settings.configSync.modeHint")}
            >
              <SettingsMenuSelect
                label={t("settings.configSync.mode")}
                value={form.mode}
                disabled={disabled}
                options={[
                  { id: "sync", label: t("settings.configSync.modeSync") },
                  { id: "backup", label: t("settings.configSync.modeBackup") },
                ]}
                onChange={(value) => {
                  if (value === "sync" || value === "backup") onUpdateForm("mode", value);
                }}
              />
            </SettingsRow>
            <div className="settings-config-sync-form">
              <Field label={t("settings.configSync.deviceLabel")}>
                <Input
                  value={form.deviceLabel}
                  onChange={(event) => onUpdateForm("deviceLabel", event.target.value)}
                  placeholder={t("settings.configSync.defaultDevice")}
                  aria-label={t("settings.configSync.deviceLabel")}
                  autoComplete="off"
                  disabled={disabled}
                />
              </Field>
              {!locked ? (
                <Field
                  label={
                    configured
                      ? t("settings.configSync.backupPasswordUnlock")
                      : t("settings.configSync.backupPassword")
                  }
                  hint={
                    configured
                      ? t("settings.configSync.backupPasswordOptional")
                      : t("settings.configSync.backupPasswordHint")
                  }
                >
                  <PasswordInput
                    value={form.backupPassword}
                    onChange={(event) => onUpdateForm("backupPassword", event.target.value)}
                    aria-label={t("settings.configSync.backupPassword")}
                    autoComplete="new-password"
                    showLabel={t("settings.configSync.showPassword")}
                    hideLabel={t("settings.configSync.hidePassword")}
                    disabled={disabled}
                  />
                </Field>
              ) : null}
            </div>
            <SettingsRow title={t("settings.configSync.automaticSync")}>
              <SettingsToggle
                checked={form.automaticSync}
                onChange={() => onUpdateForm("automaticSync", !form.automaticSync)}
                label={t("settings.configSync.automaticSync")}
                disabled={disabled}
              />
            </SettingsRow>
            {joinOffered ? (
              <ConfigSyncJoinStrategyField
                value={form.joinStrategy}
                disabled={disabled}
                onChange={(value) => onUpdateForm("joinStrategy", value)}
              />
            ) : null}
          </>
        ) : accountRequired ? (
          <div className="settings-config-sync-approval" role="note">
            <div>
              <div className="settings-config-sync-approval-title">
                {t("settings.configSync.accountRequiredTitle")}
              </div>
              <div className="settings-config-sync-approval-meta">
                {t("settings.configSync.accountRequiredBody")}
              </div>
            </div>
            <Button variant="primary" onClick={onGoToAccounts}>
              {t("settings.configSync.goToAccounts")}
            </Button>
          </div>
        ) : null}
        {loadFailed ? null : (
          <>
            <ConfigSyncScopeFields
              selection={selection}
              disabled={disabled}
              onChange={onUpdateSelection}
            />
            <div className="settings-config-sync-actions settings-config-sync-form-actions">
              <Button
                variant="primary"
                onClick={onConfigure}
                disabled={
                  disabled || loading || !stateReady || !connectionReady || !vaultPasswordReady
                }
              >
                <IconCloudDown size={14} />
                {configured ? t("settings.configSync.save") : t("settings.configSync.enable")}
              </Button>
            </div>
          </>
        )}
      </SettingsDisclosure>
    </SettingsCard>
  );
}
