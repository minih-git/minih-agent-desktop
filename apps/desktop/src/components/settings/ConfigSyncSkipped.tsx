import { useTranslation } from "react-i18next";
import type { ConfigSyncSkippedEntity, ConfigSyncSkillPackageChoice } from "@minih-agent/shared";
import { Button } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import {
  skippedEntityList,
  skippedEntityMessageKey,
} from "../../features/settings/config-sync-skipped";

/**
 * What a capture left out, and the one decision that can bring it back.
 *
 * An entity is skipped for a fixed reason: too many files, one resource over the
 * limit, a linked package root, an unreadable or invalid record. The page names
 * each one so a partial sync never looks whole, and the numbers stay data while
 * the sentence stays translated. A skill that broke a package bound keeps its
 * document/skip choice on the same card, because that choice decides what leaves
 * the device.
 */
export function ConfigSyncSkipped({
  entities,
  disabled,
  onChoose,
}: {
  entities: readonly ConfigSyncSkippedEntity[] | undefined;
  disabled: boolean;
  onChoose: (entityId: string, choice: ConfigSyncSkillPackageChoice) => void;
}) {
  const { t } = useTranslation();
  const listed = skippedEntityList(entities);
  if (!listed.length) return null;
  return (
    <SettingsCard title={t("settings.configSync.skippedPackagesTitle")}>
      <p className="settings-config-sync-note">
        {t("settings.configSync.skippedPackagesDescription")}
      </p>
      {listed.map((entity) => {
        const entityId = entity.entityId;
        return (
          <SettingsRow
            key={`${entity.domain}:${entityId ?? entity.name}`}
            title={t(skippedEntityMessageKey(entity.reason), {
              name: entity.name,
              actual: entity.actual,
              limit: entity.limit,
            })}
          >
            {entity.choice !== undefined && entityId ? (
              <div className="settings-config-sync-actions">
                {(["document", "skip"] as const).map((choice) => (
                  <Button
                    key={choice}
                    size="sm"
                    variant={entity.choice === choice ? "primary" : "ghost"}
                    aria-pressed={entity.choice === choice}
                    disabled={disabled}
                    onClick={() => onChoose(entityId, choice)}
                  >
                    {t(`settings.configSync.skillPackageChoice.${choice}`)}
                  </Button>
                ))}
              </div>
            ) : null}
          </SettingsRow>
        );
      })}
    </SettingsCard>
  );
}
