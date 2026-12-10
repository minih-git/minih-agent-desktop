import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ALWAYS_MUST_ASK,
  MAX_BOT_NAME_CHARS,
  type GlobalPermissionMode,
} from "@minih-agent/shared";
import { Button, Input, Textarea } from "../../components/ui";
import { OverlayBackdrop } from "../../components/OverlayBackdrop";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

/**
 * The "new bot" dialog (ADR bot-home-items-waits §5, prototype screen 1).
 *
 * A name, an optional purpose, one line saying where and how it runs, and the
 * note about Markdown files. The person's two answers are all a bot needs to
 * start, and the rest is what it discovers by asking.
 *
 * Nothing is created until Create. Cancel closes the dialog and leaves no
 * session, no profile and no folder behind — which is why the whole create is
 * one call made from here rather than a draft written earlier.
 *
 * `Change` expands the two things the line summarises: the model and the
 * permission a new chat starts with. It reuses the same menus the profile page
 * and the composer use rather than a second picker, and the model list is the
 * provider catalog the app already holds, so the dialog cannot offer a model the
 * rest of the app does not know.
 */
export function BotCreateDialog({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const loadProviderModels = useAppStore((s) => s.loadProviderModels);
  const defaultProviderId = useAppStore((s) => s.settings?.defaultProviderId);
  const defaultModelId = useAppStore((s) => s.settings?.defaultModelId);

  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [permissionMode, setPermissionMode] = useState<GlobalPermissionMode>("ask");
  const [modelKey, setModelKey] = useState<string>("");
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enabledProviders = useMemo(
    () => providers.filter((provider) => provider.enabled && provider.hasSecret),
    [providers],
  );
  // The catalog loads per provider, and this dialog may be the first surface to
  // ask for it: one call per enabled provider, and the store deduplicates.
  useEffect(() => {
    for (const provider of enabledProviders) {
      if (!providerModels[provider.id]) void loadProviderModels(provider.id);
    }
  }, [enabledProviders, providerModels, loadProviderModels]);

  const modelOptions = useMemo(() => {
    const options: Array<{ id: string; label: string }> = [];
    for (const provider of enabledProviders) {
      for (const model of providerModels[provider.id] ?? []) {
        options.push({
          id: `${provider.id}/${model.modelId}`,
          label: `${provider.name} · ${model.displayName}`,
        });
      }
    }
    return options;
  }, [enabledProviders, providerModels]);

  // The line shows what the session will actually use: the person's choice, or
  // the app's default model when they have not made one.
  const resolvedModelKey =
    modelKey ||
    (defaultProviderId && defaultModelId
      ? `${defaultProviderId}/${defaultModelId}`
      : modelOptions[0]?.id ?? "");
  const modelLabel =
    modelOptions.find((option) => option.id === resolvedModelKey)?.label ??
    (resolvedModelKey || t("bots.home.createModelInherited"));

  const trimmed = name.trim();
  const canCreate = trimmed.length > 0 && !busy;

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.createBot({
        profile: {
          name: trimmed,
          ...(purpose.trim() ? { duty: purpose.trim() } : {}),
          permissionMode,
          // The three the host always asks for anyway; a new bot starts narrow.
          mustAsk: [...ALWAYS_MUST_ASK],
          observe: false,
        },
        title: trimmed,
        ...(modelKey ? { modelKey } : {}),
      });
      const sessionId = result?.session?.id;
      if (!sessionId) throw new Error("bot.create returned no session");
      // The folder is created here so the profile page and the memory panel can
      // be opened before the bot has spoken. A failure is not fatal: the launch
      // calls `botHome.ensure` again, and a home that still cannot be created
      // refuses the turn with its reason instead of running without one.
      try {
        await api.ensureBotHome(sessionId);
      } catch (homeError) {
        console.warn("bot home was not created at create time", homeError);
      }
      onCreated(sessionId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <OverlayBackdrop
      className="overlay bot-home-dialog-overlay"
      role="presentation"
      onClick={onCancel}
    >
      <div
        className="bot-home-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bot-home-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="bot-home-dialog-title" className="bot-home-dialog-title">
          {t("bots.home.createTitle")}
        </h2>
        <div className="bot-home-dialog-field">
          <label className="bot-home-dialog-label" htmlFor="bot-home-create-name">
            {t("bots.home.createName")}
          </label>
          <Input
            id="bot-home-create-name"
            value={name}
            maxLength={MAX_BOT_NAME_CHARS}
            placeholder={t("bots.home.createNamePlaceholder")}
            autoFocus
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void create();
            }}
          />
        </div>
        <div className="bot-home-dialog-field">
          <label className="bot-home-dialog-label" htmlFor="bot-home-create-purpose">
            {t("bots.home.createPurpose")}
          </label>
          <Textarea
            id="bot-home-create-purpose"
            value={purpose}
            rows={2}
            placeholder={t("bots.home.createPurposePlaceholder")}
            onChange={(event) => setPurpose(event.target.value)}
          />
        </div>
        <div className="bot-home-dialog-runs">
          <span>
            {t("bots.home.createRuns", {
              machine: t("bots.home.profileThisComputer"),
              model: modelLabel,
              permission: t(permissionLabelKey(permissionMode)),
            })}
          </span>
          <Button
            type="button"
            variant="ghost"
            className="bot-home-dialog-change"
            aria-expanded={changing}
            onClick={() => setChanging((previous) => !previous)}
          >
            {t("bots.home.createChange")}
          </Button>
        </div>
        {changing ? (
          <div className="bot-home-dialog-choices">
            <div className="bot-home-dialog-field">
              <span className="bot-home-dialog-label">{t("bots.home.profileModel")}</span>
              <SettingsMenuSelect
                label={t("bots.home.profileModel")}
                value={resolvedModelKey}
                options={
                  modelOptions.length > 0
                    ? modelOptions
                    : [{ id: "", label: t("bots.home.createModelInherited") }]
                }
                onChange={setModelKey}
              />
            </div>
            <div className="bot-home-dialog-field">
              <span className="bot-home-dialog-label">{t("bots.home.profilePermission")}</span>
              <SettingsMenuSelect
                label={t("bots.home.profilePermission")}
                value={permissionMode}
                options={[
                  { id: "ask", label: t("bots.settings.permissionAsk") },
                  { id: "accept-edits", label: t("bots.settings.permissionAcceptEdits") },
                  { id: "auto", label: t("bots.settings.permissionAuto") },
                ]}
                onChange={(next) => setPermissionMode(next as GlobalPermissionMode)}
              />
            </div>
          </div>
        ) : null}
        <p className="bot-home-dialog-note">{t("bots.home.createNote")}</p>
        {error ? <p className="bot-home-dialog-error">{error}</p> : null}
        <div className="bot-home-dialog-foot">
          <Button type="button" variant="secondary" onClick={onCancel}>
            {t("bots.home.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={!canCreate}
            onClick={() => void create()}
          >
            {busy ? t("bots.home.creating") : t("bots.home.create")}
          </Button>
        </div>
      </div>
    </OverlayBackdrop>
  );
}

/** The i18n key naming one stored permission mode. */
function permissionLabelKey(mode: string): string {
  switch (mode) {
    case "auto":
      return "bots.settings.permissionAuto";
    case "accept-edits":
      return "bots.settings.permissionAcceptEdits";
    default:
      return "bots.settings.permissionAsk";
  }
}
