import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { GlobalPermissionMode } from "@minih-agent/shared";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { useAppStore } from "../../stores/app-store";

/**
 * The two choices a bot's owner makes about how it runs: the model it answers
 * with, and the permission a new chat starts in.
 *
 * One component, mounted twice — the create dialog's `Change` and the profile
 * page's fields — because they are the same two questions asked at two moments.
 * A second picker would drift: the hire form would offer a model list the
 * profile does not, or the permission order would differ between them, and
 * neither is a decision the person can see.
 *
 * The model list is the provider catalog the app already holds, so this control
 * cannot offer a model the rest of the app does not know how to run. The catalog
 * loads per provider and this may be the first surface to ask for it; the store
 * deduplicates those reads.
 */
export type BotModelOption = { id: string; label: string };

export function useBotModelOptions() {
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const loadProviderModels = useAppStore((s) => s.loadProviderModels);
  const defaultProviderId = useAppStore((s) => s.settings?.defaultProviderId);
  const defaultModelId = useAppStore((s) => s.settings?.defaultModelId);

  const enabled = useMemo(
    () => providers.filter((provider) => provider.enabled && provider.hasSecret),
    [providers],
  );

  useEffect(() => {
    for (const provider of enabled) {
      if (!providerModels[provider.id]) void loadProviderModels(provider.id);
    }
  }, [enabled, providerModels, loadProviderModels]);

  const options: BotModelOption[] = useMemo(() => {
    const list: BotModelOption[] = [];
    for (const provider of enabled) {
      for (const model of providerModels[provider.id] ?? []) {
        list.push({
          id: `${provider.id}/${model.modelId}`,
          label: `${provider.name} · ${model.displayName}`,
        });
      }
    }
    return list;
  }, [enabled, providerModels]);

  /** What a chat with no explicit choice will actually run on. */
  const inherited = defaultProviderId && defaultModelId
    ? `${defaultProviderId}/${defaultModelId}`
    : options[0]?.id ?? "";

  return { options, inherited };
}

/** The model a bot runs on, as a menu over the provider catalog. */
export function BotModelSelect({
  value,
  options,
  fallback,
  onChange,
}: {
  value: string;
  options: readonly BotModelOption[];
  /** The value shown when nothing is chosen — the app's own default. */
  fallback: string;
  onChange: (key: string) => void;
}) {
  const { t } = useTranslation();
  const resolved = value || fallback;
  return (
    <SettingsMenuSelect
      label={t("bots.home.profileModel")}
      value={resolved}
      options={
        options.length > 0
          ? [...options]
          : [{ id: "", label: t("bots.home.createModelInherited") }]
      }
      onChange={onChange}
    />
  );
}

/** The permission a bot's new chats start in. */
export function BotPermissionSelect({
  value,
  onChange,
  disabled = false,
  busy = false,
}: {
  value: GlobalPermissionMode;
  onChange: (mode: GlobalPermissionMode) => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <SettingsMenuSelect
      label={t("bots.home.profilePermission")}
      value={value}
      options={PERMISSION_OPTIONS(t)}
      onChange={(next) => onChange(next as GlobalPermissionMode)}
      disabled={disabled}
      busy={busy}
    />
  );
}

/** The three stored modes, in the order the app lists them everywhere. */
function PERMISSION_OPTIONS(t: (key: string) => string) {
  return [
    { id: "ask", label: t("bots.settings.permissionAsk") },
    { id: "accept-edits", label: t("bots.settings.permissionAcceptEdits") },
    { id: "auto", label: t("bots.settings.permissionAuto") },
  ];
}
