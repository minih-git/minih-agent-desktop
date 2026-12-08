import { useTranslation } from "react-i18next";
import type { ConfigSyncProgressView } from "../../features/settings/config-sync-progress";

/**
 * What a running sync is doing, above every other card.
 *
 * `configSync.syncNow` answers only once the whole run is over, so this is the
 * only thing between the click and the answer. It stays outside the setup
 * disclosure because a first configuration runs a sync too, and it is never
 * folded away: a progress bar behind a closed section is not progress.
 */
export function ConfigSyncProgressPanel({ view }: { view: ConfigSyncProgressView }) {
  const { t } = useTranslation();
  return (
    <div className="settings-config-sync-progress">
      <div className="settings-config-sync-progress-head">
        <span className="settings-config-sync-progress-title">
          {t("settings.configSync.progressTitle")}
        </span>
        <span className="settings-config-sync-progress-phase" role="status">
          {t(view.phaseKey)}
        </span>
      </div>
      {view.determinate ? (
        <div
          className="settings-config-sync-progress-bar"
          role="progressbar"
          aria-label={t("settings.configSync.progressTitle")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={view.percent}
          aria-valuetext={view.fraction ?? undefined}
        >
          <span
            className="settings-config-sync-progress-bar-fill"
            style={{ width: `${view.percent}%` }}
          />
        </div>
      ) : null}
      {view.determinate ? (
        <div className="settings-config-sync-progress-figures">
          {view.objects ? (
            <span>{t("settings.configSync.progress.objects", view.objects)}</span>
          ) : null}
          {view.bytes ? (
            <span>{t("settings.configSync.progress.bytes", view.bytes)}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
