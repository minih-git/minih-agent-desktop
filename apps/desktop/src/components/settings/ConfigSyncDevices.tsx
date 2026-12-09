import { useTranslation } from "react-i18next";
import { formatByteSize, type ConfigSyncDevice, type ConfigSyncStorage } from "@minih-agent/shared";
import { SettingsCard } from "../../features/settings/primitives";
import { SettingsDisclosure } from "./SettingsDisclosure";
import { sharedKeySuspected, storageUsage } from "../../features/settings/config-sync-join";

function formatStamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * Which devices share this vault, and how much of the account's storage it uses.
 *
 * A vault belongs to one person, so a long roster is only a hint that a key may
 * be shared: it never blocks syncing. The usage line stays hidden when the
 * Router did not report a quota.
 */
export function ConfigSyncDevices({
  devices,
  storage,
}: {
  devices: readonly ConfigSyncDevice[] | undefined;
  storage: ConfigSyncStorage | undefined;
}) {
  const { t } = useTranslation();
  const roster = devices ?? [];
  const usage = storageUsage(storage);
  if (!roster.length && !usage) return null;
  return (
    <SettingsCard>
      <SettingsDisclosure
        title={t("settings.configSync.devicesTitle", { count: roster.length })}
      >
        <p className="settings-config-sync-note">{t("settings.configSync.devicesDescription")}</p>
        {roster.length ? (
          <div className="settings-config-sync-history">
            {roster.map((device) => (
              <div
                key={device.deviceId}
                className="settings-config-sync-history-row"
                data-config-sync-device={device.deviceId}
              >
                <div>
                  <div className="settings-config-sync-approval-title">{device.label}</div>
                  <div className="settings-config-sync-approval-meta">
                    {device.appVersion} · {formatStamp(device.lastSeenAt)}
                  </div>
                </div>
                {device.thisDevice ? (
                  <span className="settings-config-sync-approval-meta">
                    {t("settings.configSync.deviceThisOne")}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        {sharedKeySuspected(roster.length) ? (
          <div className="settings-config-sync-warning" role="note">
            {t("settings.configSync.sharedKeyWarning", { count: roster.length })}
          </div>
        ) : null}
        {usage ? (
          <p className="settings-config-sync-note">
            {usage.quota
              ? t("settings.configSync.storageUsage", {
                  used: formatByteSize(usage.used, { zero: "zero", maximumFractionDigits: 1 }),
                  quota: formatByteSize(usage.quota, { zero: "zero", maximumFractionDigits: 1 }),
                })
              : t("settings.configSync.storageUsageUnknownQuota", {
                  used: formatByteSize(usage.used, { zero: "zero", maximumFractionDigits: 1 }),
                })}
          </p>
        ) : null}
      </SettingsDisclosure>
    </SettingsCard>
  );
}
