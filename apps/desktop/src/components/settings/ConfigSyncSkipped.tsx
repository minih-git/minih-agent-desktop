import { useTranslation } from "react-i18next";
import type { ConfigSyncSkippedEntity, ConfigSyncSkillPackageChoice } from "@minih-agent/shared";
import { Button } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import {
  skippedEntityGroups,
  skippedEntityMessageKey,
} from "../../features/settings/config-sync-skipped";

/**
 * What a capture left out, and the one decision that can bring it back.
 *
 * Two groups, because there are two different things to say. A skill folder over
 * a package bound is an open question: the page asks what this device syncs, and
 * that answer decides what leaves the machine. A linked folder, an unreadable
 * record or an invalid one is a notice — nothing can be decided, and the entity
 * stays out. Mixing them under "skills too large" told the user a folder they
 * never chose was too large.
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
  const { decisions, notices } = skippedEntityGroups(entities);
  if (!decisions.length && !notices.length) return null;
  const renderRow = (entity: ConfigSyncSkippedEntity) => {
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
  };
  return (
    <>
      {decisions.length ? (
        <SettingsCard title={t("settings.configSync.skippedPackagesTitle")}>
          <p className="settings-config-sync-note">
            {t("settings.configSync.skippedPackagesDescription")}
          </p>
          {decisions.map(renderRow)}
        </SettingsCard>
      ) : null}
      {notices.length ? (
        <SettingsCard title={t("settings.configSync.skippedNoticesTitle")}>
          <p className="settings-config-sync-note">
            {t("settings.configSync.skippedNoticesDescription")}
          </p>
          {notices.map(renderRow)}
        </SettingsCard>
      ) : null}
    </>
  );
}
