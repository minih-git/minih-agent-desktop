import { useTranslation } from "react-i18next";
import type { ConfigSyncJoinStrategy } from "@minih-agent/shared";
import { SettingsRow } from "../../features/settings/primitives";
import { SettingsMenuSelect } from "./SettingsMenuSelect";

/**
 * The two answers a first join can give, in the order the menu lists them.
 *
 * `preferRemote` is not offered: the host still accepts it as a compatibility
 * alias for `merge`, but a second button that promised the same outcome only
 * asked the user to choose between two names for one decision.
 */
const STRATEGIES: Array<{ id: ConfigSyncJoinStrategy; labelKey: string }> = [
  { id: "merge", labelKey: "settings.configSync.joinStrategyMerge" },
  { id: "preferLocal", labelKey: "settings.configSync.joinStrategyPreferLocal" },
];

/**
 * What a first join does when the vault already holds the same entity.
 *
 * The question only exists while this device has no acknowledged baseline, so
 * the caller mounts it only after the host reported an existing vault. The
 * choice is a label over the clocks the host seeds, not a separate algorithm:
 * `merge` lets the vault win and keeps this device's version restorable,
 * `preferLocal` keeps this device's version instead.
 */
export function ConfigSyncJoinStrategyField({
  value,
  disabled,
  onChange,
}: {
  value: ConfigSyncJoinStrategy;
  disabled: boolean;
  onChange: (value: ConfigSyncJoinStrategy) => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      title={t("settings.configSync.joinStrategyTitle")}
      description={t("settings.configSync.joinStrategyDescription")}
    >
      <SettingsMenuSelect
        label={t("settings.configSync.joinStrategyTitle")}
        value={value}
        disabled={disabled}
        options={STRATEGIES.map((strategy) => ({
          id: strategy.id,
          label: t(strategy.labelKey),
        }))}
        onChange={(next) => {
          const match = STRATEGIES.find((strategy) => strategy.id === next);
          if (match) onChange(match.id);
        }}
      />
    </SettingsRow>
  );
}
