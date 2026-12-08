import { useTranslation } from "react-i18next";
import type { ConfigSyncHistoryEntry, ConfigSyncMode, ConfigSyncPreview } from "@minih-agent/shared";
import { Button } from "../ui";
import { IconRefresh } from "../icons";
import { SettingsCard } from "../../features/settings/primitives";
import { SettingsDisclosure } from "./SettingsDisclosure";

function formatStamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * What a capture would publish, and what the vault already holds.
 *
 * The preview is a count of the last capture, never a fresh scan, so it can be
 * read on every render without touching the disk. History is the published
 * revisions; restoring one is an ordinary write that the next run publishes,
 * which is why the confirmation wording depends on the mode.
 */
export function ConfigSyncHistory({
  preview,
  history,
  mode,
  locked,
  disabled,
  busy,
  onRefresh,
  onRestore,
}: {
  preview: ConfigSyncPreview | undefined;
  history: readonly ConfigSyncHistoryEntry[];
  mode: ConfigSyncMode;
  locked: boolean;
  disabled: boolean;
  busy: boolean;
  onRefresh: () => void;
  onRestore: (entry: ConfigSyncHistoryEntry) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {preview ? (
        <SettingsCard>
          <SettingsDisclosure title={t("settings.configSync.previewTitle")}>
            <div className="settings-config-sync-preview">
              <span>
                {t("settings.configSync.previewSupported", { count: preview.supported })}
              </span>
              <span>{t("settings.configSync.previewExcluded", { count: preview.excluded })}</span>
              <span>
                {t("settings.configSync.previewSecrets", { count: preview.secretBearing })}
              </span>
              <span>
                {t("settings.configSync.previewMapping", { count: preview.mappingRequired })}
              </span>
              <span>
                {t("settings.configSync.previewPending", {
                  count: preview.pendingActivation,
                })}
              </span>
            </div>
          </SettingsDisclosure>
        </SettingsCard>
      ) : null}
      <SettingsCard>
        <SettingsDisclosure title={t("settings.configSync.historyTitle")}>
          <p className="settings-config-sync-note">
            {t("settings.configSync.historyDescription")}
          </p>
          <div className="settings-config-sync-history-actions">
            <Button variant="secondary" onClick={onRefresh} disabled={disabled || locked}>
              <IconRefresh size={14} />
              {t("settings.configSync.refreshHistory")}
            </Button>
          </div>
          {history.length ? (
            <div className="settings-config-sync-history">
              {history.map((entry) => (
                <div key={entry.revisionId} className="settings-config-sync-history-row">
                  <div>
                    <div className="settings-config-sync-approval-title">
                      {entry.current
                        ? t("settings.configSync.currentRevision")
                        : entry.revisionId}
                    </div>
                    <div className="settings-config-sync-approval-meta">
                      {formatStamp(entry.createdAt)} · {entry.entityCount}{" "}
                      {t("settings.configSync.historyItems")}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onRestore(entry)}
                    disabled={
                      disabled || busy || locked || (entry.current && mode === "sync")
                    }
                  >
                    {t("settings.configSync.restore")}
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="settings-config-sync-history-empty">
              {locked
                ? t("settings.configSync.historyLocked")
                : t("settings.configSync.historyEmpty")}
            </div>
          )}
        </SettingsDisclosure>
      </SettingsCard>
    </>
  );
}
