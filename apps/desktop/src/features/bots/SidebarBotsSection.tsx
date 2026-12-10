import { useState } from "react";
import type { BotListItem } from "@minih-agent/shared";
import { BotCreateDialog } from "./BotCreateDialog";
import { BotHomeGroup } from "./BotHomeGroup";

/**
 * The sidebar's Bots block: the group, and the one dialog it opens.
 *
 * The dialog lives here rather than in the page because it belongs to the group:
 * the `+` in the header and the empty row are its only two entry points, and a
 * create that could be opened from somewhere else would be a second path to
 * decide where a new bot's session is selected from.
 *
 * `Sidebar.tsx` is a hotspot, so this file owns that state and the sidebar only
 * mounts the block.
 */
export function SidebarBotsSection({
  activeSessionId,
  onOpenSession,
}: {
  activeSessionId?: string;
  /** Open a bot's Home Chat by session id, including one just created. */
  onOpenSession: (sessionId: string) => void;
}) {
  const [creating, setCreating] = useState(false);

  return (
    <>
      <BotHomeGroup
        activeSessionId={activeSessionId}
        onOpenBot={(bot) => onOpenSession(bot.sessionId)}
        onNewBot={() => setCreating(true)}
      />
      {creating ? (
        <BotCreateDialog
          onCancel={() => setCreating(false)}
          onCreated={(sessionId) => {
            setCreating(false);
            // The roster refreshes itself on `botsChanged`; selecting the new
            // session is what puts the person in front of their new bot, where
            // its greeting turn is already running.
            onOpenSession(sessionId);
          }}
        />
      ) : null}
    </>
  );
}
