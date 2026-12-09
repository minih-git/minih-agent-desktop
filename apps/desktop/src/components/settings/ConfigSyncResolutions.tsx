import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ConfigSyncResolution } from "@minih-agent/shared";
import { Button } from "../ui";
import { SettingsCard } from "../../features/settings/primitives";
import { SettingsDisclosure } from "./SettingsDisclosure";
import {
  resolutionDomainLabelKey,
  resolutionOutcomeKey,
  sortedResolutions,
} from "../../features/settings/config-sync-resolutions";

function formatStamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/**
 * What the automatic merge replaced, and how to put it back.
 *
 * Last-writer-wins never asks, so this log is the only place a superseded
 * version is still reachable: restoring one writes it back as an ordinary local
 * edit, which the next run publishes to the other devices.
 */
export function ConfigSyncResolutions({
  resolutions,
  count,
  disabled,
  busy,
  onRestore,
  onRefresh,
}: {
  resolutions: readonly ConfigSyncResolution[] | null;
  /** How many decisions wait in the log while the list has not been read yet. */
  count: number;
  disabled: boolean;
  busy: boolean;
  onRestore: (resolution: ConfigSyncResolution) => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const [opened, setOpened] = useState(false);
  const requestedRef = useRef(false);
  const total = resolutions?.length ?? count;
  // Opening the section is the request to read it: the log carries a skill
  // package per entry, so it is not part of every page load, and asking the user
  // to press a second button to see their own decisions is a step too many.
  useEffect(() => {
    if (!opened || requestedRef.current || resolutions !== null) return;
    requestedRef.current = true;
    onRefresh();
  }, [onRefresh, opened, resolutions]);
  if (total === 0) return null;
  const listed = resolutions ? sortedResolutions(resolutions) : null;
  return (
    <SettingsCard>
      <SettingsDisclosure
        title={t("settings.configSync.resolutionsTitle", { count: total })}
        onToggle={(event) => setOpened(event.currentTarget.open)}
      >
        <p className="settings-config-sync-note">
          {t("settings.configSync.resolutionsDescription")}
        </p>
        <div className="settings-config-sync-history-actions">
          <Button
            variant="secondary"
            onClick={onRefresh}
            disabled={disabled || busy}
          >
            {t("settings.configSync.refreshResolutions")}
          </Button>
        </div>
        {listed === null ? (
          <div className="settings-config-sync-history-empty">
            {busy
              ? t("settings.configSync.resolutionsLoading")
              : t("settings.configSync.resolutionsHint")}
          </div>
        ) : (
          <div className="settings-config-sync-history">
            {listed.map((resolution) => {
              const domainKey = resolutionDomainLabelKey(resolution.domain);
              return (
                <div
                  key={resolution.id}
                  className="settings-config-sync-history-row"
                  data-config-sync-resolution={resolution.id}
                >
                  <div>
                    <div className="settings-config-sync-approval-title">
                      {domainKey ? `${t(domainKey)} · ${resolution.label}` : resolution.label}
                    </div>
                    <div className="settings-config-sync-approval-meta">
                      {formatStamp(resolution.at)} · {t(resolutionOutcomeKey(resolution.outcome))}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onRestore(resolution)}
                    disabled={disabled || busy}
                  >
                    {t("settings.configSync.restoreResolution")}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </SettingsDisclosure>
    </SettingsCard>
  );
}
