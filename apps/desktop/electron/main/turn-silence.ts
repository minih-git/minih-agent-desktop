/**
 * [INPUT]: nothing but its argument — a settlement's own answer from
 *   `session.endTurn` (`quiet: true`), never a caller's request.
 * [OUTPUT]: `turnOutcomeIsQuiet` — the one question every surface asks before a
 *   finished turn reaches the person.
 * [POS]: The desktop's half of silence (ADR bot-home-items-waits §9). It sits in
 *   the notification-policy family beside `shouldCreateTaskNotification`, so the
 *   inbox row, the chime, the native banner and the unread dot read one rule
 *   instead of four copies of `if (quiet)`.
 *
 * The desktop must not decide silence for itself. `[[QUIET]]` in an answer is a
 * bot's claim, and a bot that wrote it during a turn the person asked for was
 * wrong to — so the only value that counts is the one the host derived from the
 * turn's own `origin`. A missing settlement is not quiet: failing open here
 * would silence an answer whose verdict never arrived.
 */

/** The settlement fields the surfaces need to know about silence. */
export type TurnSettlement = {
  /** The host's effective verdict for this turn. Absent means "not quiet". */
  quiet?: boolean;
};

/** Whether this settlement must not reach the person through any surface. */
export function turnOutcomeIsQuiet(settlement: TurnSettlement | null | undefined): boolean {
  return settlement?.quiet === true;
}
