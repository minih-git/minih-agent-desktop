import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ALWAYS_MUST_ASK, MAX_BOT_NAME_CHARS, type GlobalPermissionMode } from "@minih-agent/shared";
import { Button, Input, Textarea } from "../../components/ui";
import { OverlayBackdrop } from "../../components/OverlayBackdrop";
import { api } from "../../lib/api";

/**
 * The "new bot" dialog (ADR bot-home-items-waits §5, prototype screen 1).
 *
 * Four rows and a footer: a name, an optional purpose, one line saying where and
 * how it runs, and the note about Markdown files. The person's two answers are
 * all a bot needs to start, and the rest is what it discovers by asking.
 *
 * Nothing is created until Create. Cancel closes the dialog and leaves no
 * session, no profile and no folder behind — which is why the whole create is
 * one call made from here rather than a draft written earlier.
 *
 * The model and permission line shows the values the session will actually use,
 * read from settings, instead of a second pair of pickers: this dialog is not
 * where a person tunes a bot, and a control that only sometimes took effect
 * would be worse than a sentence that is always true.
 */
export function BotCreateDialog({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
          permissionMode: "ask" as GlobalPermissionMode,
          // The three the host always asks for anyway; a new bot starts narrow
          // and a person can widen it later in the profile page.
          mustAsk: [...ALWAYS_MUST_ASK],
          observe: false,
        },
        title: trimmed,
      });
      const sessionId = result?.session?.id;
      if (!sessionId) throw new Error("bot.create returned no session");
      // The folder is created here, not by the greeting turn: the profile page
      // and the memory panel can both be opened before the bot has spoken.
      await api.ensureBotHome(sessionId).catch(() => undefined);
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
              model: t("bots.home.createModelInherited", { defaultValue: "default" }),
              permission: t("bots.settings.permissionAsk"),
            })}
          </span>
        </div>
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
