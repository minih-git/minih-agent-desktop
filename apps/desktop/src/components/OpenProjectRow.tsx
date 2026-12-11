import { IconFolder } from "./icons";

/**
 * The row a sidebar shows when no project is open yet.
 *
 * It is the empty state and the action at once: with nothing to list, the only
 * useful thing the projects section can say is "open one", and the label is the
 * action. Extracted from `Sidebar.tsx` because that file is a hotspot and this is
 * a leaf with no state of its own.
 */
export function OpenProjectRow({ label, onOpen }: { label: string; onOpen: () => void }) {
  return (
    <section className="sidebar-session-group" aria-labelledby="sidebar-project-group-label">
      <div className="sidebar-session-group-header">
        <button
          type="button"
          id="sidebar-project-group-label"
          className="sidebar-session-group-title"
          onClick={onOpen}
        >
          <IconFolder size={13} />
          <span>{label}</span>
        </button>
      </div>
    </section>
  );
}
