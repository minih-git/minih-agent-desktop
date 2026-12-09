import { useTranslation } from "react-i18next";
import { CONFIG_SYNC_APPROVAL_REASONS } from "@minih-agent/shared";
import type { ConfigSyncPendingApproval } from "@minih-agent/shared";
import { Button } from "../ui";
import { SettingsCard } from "../../features/settings/primitives";

/**
 * The answers a sync still needs from this device.
 *
 * Only the three surfaces that can run something or write a secret ask: an MCP
 * execution-surface change, a credential write, and a plugin installation. Every
 * other domain applies automatically, and a merge is decided by the host on
 * entity clocks, so nothing here is a conflict to pick a side on.
 */
const ASKED_REASONS = CONFIG_SYNC_APPROVAL_REASONS;

type AskedReason = (typeof ASKED_REASONS)[number];

const REASON_KEYS: Record<AskedReason, string> = {
  securityChange: "settings.configSync.approvalReason.securityChange",
  credential: "settings.configSync.approvalReason.credential",
  pluginInstall: "settings.configSync.approvalReason.pluginInstall",
  dependency: "settings.configSync.approvalReason.dependency",
};

function isAsked(approval: ConfigSyncPendingApproval): approval is ConfigSyncPendingApproval & {
  reason: AskedReason;
} {
  return (ASKED_REASONS as readonly string[]).includes(approval.reason);
}

/** The approvals this device still has to answer, in the order the host sent. */
export function askedApprovals(
  approvals: readonly ConfigSyncPendingApproval[] | undefined,
): Array<ConfigSyncPendingApproval & { reason: AskedReason }> {
  return (approvals ?? []).filter(isAsked);
}

export function ConfigSyncApprovals({
  approvals,
  disabled,
  onApprove,
  onReject,
}: {
  approvals: readonly ConfigSyncPendingApproval[];
  disabled: boolean;
  onApprove: (approvalId: string, digest: string) => void;
  onReject: (approvalId: string, digest: string) => void;
}) {
  const { t } = useTranslation();
  const asked = askedApprovals(approvals);
  if (!asked.length) return null;
  return (
    <SettingsCard
      title={t("settings.configSync.approvalsTitle")}
      description={t("settings.configSync.approvalsDescription")}
    >
      <div className="settings-config-sync-approvals">
        {asked.map((approval) => (
          <div key={approval.id} className="settings-config-sync-approval">
            <div>
              <div className="settings-config-sync-approval-title">{approval.label}</div>
              <div className="settings-config-sync-approval-meta">
                {t(REASON_KEYS[approval.reason])}
              </div>
            </div>
            <div className="settings-config-sync-actions">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onReject(approval.id, approval.digest)}
                disabled={disabled}
              >
                {t("settings.configSync.reject")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => onApprove(approval.id, approval.digest)}
                disabled={disabled}
              >
                {t("settings.configSync.approve")}
              </Button>
            </div>
          </div>
        ))}
      </div>
    </SettingsCard>
  );
}
