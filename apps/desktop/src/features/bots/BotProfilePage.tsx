import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotListItem, GlobalPermissionMode } from "@minih-agent/shared";
import { Button, SettingsToggle, Textarea } from "../../components/ui";
import { api } from "../../lib/api";
import { botInitials } from "./bot-status";
import { BotModelSelect, BotPermissionSelect, useBotModelOptions } from "./BotRunControls";
import { useBotHome } from "./use-bot-home";

/**
 * A bot's profile page (ADR bot-home-items-waits §5, prototype screen 4).
 *
 * Three blocks in the order a person asks the questions: who this is, what it
 * says it is for, and how it runs. SOUL.md renders as the file it is, with the
 * owner's `## Never` section marked as the one a bot cannot change — and the
 * editor here is the surface that *can* change it, which is why `byOwner` exists
 * at all.
 *
 * Every write carries the hash the page read. A save against a stale copy is a
 * conflict the person resolves by re-reading, never a silent overwrite of a
 * change the bot made while the editor was open.
 */
export function BotProfilePage({
  bot,
  onDismissed,
}: {
  bot: BotListItem;
  onDismissed: () => void;
}) {
  const { t } = useTranslation();
  const home = useBotHome(bot.sessionId);
  const models = useBotModelOptions();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [shellBusy, setShellBusy] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const soul = home.snapshot?.soul ?? "";
  const sections = useMemo(() => soulSections(soul), [soul]);
  // The model may be inherited: the roster carries the resolved key when the bot
  // has one, and the header says so instead of inventing a name.
  const modelName =
    models.options.find((option) => option.id === (bot.modelKey ?? ""))?.label ??
    bot.modelKey?.split("/").pop() ??
    t("bots.home.createModelInherited");
  const runs = t("bots.home.profileRuns", {
    machine: t("bots.home.profileThisComputer"),
    model: modelName,
    permission: t(permissionLabelKey(bot.profile.permissionMode)),
  });

  const saveSoul = async () => {
    try {
      await home.saveSoul(draft);
      setEditing(false);
      setNotice(t("bots.home.profileSoulSaved"));
      setDraft("");
    } catch {
      // The hook already put the host's own message on screen; a conflict is the
      // one the person has to act on, and it says so in those words.
    }
  };

  const toggleShell = async () => {
    setShellBusy(true);
    try {
      await api.updateBot({
        sessionId: bot.sessionId,
        profile: { allowShell: bot.profile.allowShell !== true },
      });
    } finally {
      setShellBusy(false);
    }
  };

  /**
   * One write for the two choices that change how the next turn runs: the model
   * it answers with, and the permission a new chat starts in.
   *
   * The write goes through `bot.update`, which stores the model on the session —
   * so the next turn's launch resolves the new provider and model instead of the
   * hired one, and the runtime is retired by the provider/model match in
   * `Runtime.firstMismatch`. Main republishes the roster on the same call, and
   * `useBots` reloads on `botsChanged`, which is what makes this page and the
   * sidebar show the same value without either of them re-reading by hand.
   */
  const updateRun = async (patch: { modelKey?: string; permissionMode?: GlobalPermissionMode }) => {
    setRunBusy(true);
    setNotice(null);
    try {
      await api.updateBot({
        sessionId: bot.sessionId,
        profile: patch.permissionMode ? { permissionMode: patch.permissionMode } : {},
        ...(patch.modelKey ? { modelKey: patch.modelKey } : {}),
      });
    } catch (cause) {
      setNotice(t("bots.home.profileRunsFailed", { reason: messageOf(cause) }));
    } finally {
      setRunBusy(false);
    }
  };

  const reveal = async () => {
    const path = home.snapshot?.path;
    if (!path) return;
    try {
      await api.fsRevealChatRef(path, bot.sessionId);
    } catch (cause) {
      setNotice(t("bots.home.profileRevealFailed", { reason: messageOf(cause) }));
    }
  };

  const dismiss = async () => {
    try {
      await api.dismissBot(bot.sessionId);
      setNotice(t("bots.home.profileDismissed", { name: bot.profile.name }));
      onDismissed();
    } catch (cause) {
      setNotice(t("bots.home.profileDismissFailed", { reason: messageOf(cause) }));
    }
  };

  return (
    <div className="bot-home-profile" data-bot-profile={bot.sessionId}>
      <div className="bot-home-profile-head">
        <span className="bot-home-avatar lg" aria-hidden="true">
          {botInitials(bot.profile.name)}
        </span>
        <div>
          <div className="bot-home-profile-name">{bot.profile.name}</div>
          <div className="bot-home-profile-runs">{runs}</div>
        </div>
      </div>

      {home.error ? (
        <p className="bot-home-panel-error">
          {t("bots.home.panelLoadFailed", { reason: home.error })}
        </p>
      ) : null}

      <div className="bot-home-soul" aria-label={t("bots.home.profileSoul")}>
        {editing ? (
          <div className="bot-home-soul-editor">
            <Textarea
              value={draft}
              aria-label={t("bots.home.profileSoul")}
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="bot-home-soul-toolbar">
              <div className="bot-home-soul-actions">
                <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
                  {t("bots.home.profileSoulCancel")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  disabled={home.saving}
                  onClick={() => void saveSoul()}
                >
                  {home.saving ? t("bots.home.profileSoulSaving") : t("bots.home.profileSoulSave")}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="bot-home-soul-toolbar">
              <span className="bot-home-soul-heading">{t("bots.home.profileSoul")}</span>
              <div className="bot-home-soul-actions">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={home.loading || !home.snapshot}
                  onClick={() => {
                    setDraft(soul);
                    setEditing(true);
                  }}
                >
                  {t("bots.home.profileEditSoul")}
                </Button>
              </div>
            </div>
            {sections.map((section, index) => (
              <div key={`${section.heading}-${index}`}>
                {section.heading ? (
                  <div className="bot-home-soul-heading">
                    <span>{section.heading}</span>
                    {section.heading === "Never" ? (
                      <span className="bot-home-soul-locked">
                        {t("bots.home.profileSoulNeverLocked")}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {section.items.length > 0 ? (
                  <ul className="bot-home-soul-list">
                    {section.items.map((item, itemIndex) => (
                      <li key={itemIndex}>{item}</li>
                    ))}
                  </ul>
                ) : null}
                {section.paragraphs.map((paragraph, paragraphIndex) => (
                  <p key={`p-${paragraphIndex}`} className="bot-home-soul-paragraph">
                    {paragraph}
                  </p>
                ))}
              </div>
            ))}
          </>
        )}
      </div>

      <div className="bot-home-fields">
        <div className="bot-home-field">
          <span>{t("bots.home.profileModel")}</span>
          <BotModelSelect
            value={bot.modelKey ?? ""}
            options={models.options}
            fallback={models.inherited}
            onChange={(key) => void updateRun({ modelKey: key })}
          />
        </div>
        <div className="bot-home-field">
          <span>{t("bots.home.profilePermission")}</span>
          <BotPermissionSelect
            value={bot.profile.permissionMode === "inherit" ? "ask" : bot.profile.permissionMode}
            busy={runBusy}
            onChange={(mode) => void updateRun({ permissionMode: mode })}
          />
        </div>
        <div className="bot-home-field">
          <span>
            {t("bots.home.profileAllowShell")}
            <br />
            <span className="bot-home-field-hint">{t("bots.home.profileAllowShellHint")}</span>
          </span>
          <SettingsToggle
            checked={bot.profile.allowShell === true}
            busy={shellBusy}
            label={t("bots.home.profileAllowShell")}
            onChange={() => void toggleShell()}
          />
        </div>
      </div>

      {notice ? <p className="bot-home-dialog-note">{notice}</p> : null}

      <div className="bot-home-danger">
        {confirmDismiss ? (
          <div className="bot-home-dismiss-confirm">
            <span>{t("bots.home.profileDismissConfirm", { name: bot.profile.name })}</span>
            <Button type="button" variant="ghost" onClick={() => setConfirmDismiss(false)}>
              {t("bots.home.profileDismissNo")}
            </Button>
            <Button type="button" variant="secondary" onClick={() => void dismiss()}>
              {t("bots.home.profileDismissYes")}
            </Button>
          </div>
        ) : (
          <>
            <button type="button" className="bot-home-dismiss" onClick={() => setConfirmDismiss(true)}>
              {t("bots.home.profileDismiss")}
            </button>
            <Button type="button" variant="ghost" onClick={() => void reveal()}>
              {t("bots.home.profileReveal")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/** One `## Heading` and the lines under it, for the read-only render. */
type SoulSection = { heading: string; items: string[]; paragraphs: string[] };

function soulSections(soul: string): SoulSection[] {
  const sections: SoulSection[] = [];
  let current: SoulSection = { heading: "", items: [], paragraphs: [] };
  const push = () => {
    if (current.heading || current.items.length > 0 || current.paragraphs.length > 0) {
      sections.push(current);
    }
    current = { heading: "", items: [], paragraphs: [] };
  };
  for (const raw of soul.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading) {
      push();
      current.heading = heading[1]!.trim();
      continue;
    }
    if (line.startsWith("# ")) {
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line.trim());
    if (bullet) current.items.push(bullet[1]!);
    else current.paragraphs.push(line.trim());
  }
  push();
  return sections.filter(
    (section) =>
      Boolean(section.heading) || section.items.length > 0 || section.paragraphs.length > 0,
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

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
