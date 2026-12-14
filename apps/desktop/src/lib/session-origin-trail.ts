/*
  [INPUT]: One session's host-resolved creation record (`originSession`) and the
           sidebar's session list.
  [OUTPUT]: The ancestor trail the conversation header may show, root first and
           the direct creator last.
  [POS]: The rule behind the header's provenance crumb. It lives apart from the
         component so the rule is testable as a function, and so the component
         only has to render what it returns.
*/
import type { SessionSummary } from "@minih-agent/shared";

/** Ancestors the header names before it keeps only the root and the parent. */
const MAX_TRAIL = 3;

/**
 * The ancestor trail this header may show, nearest last.
 *
 * Every hop must be a creation record the host still reports as reachable: an
 * `available: false` creator is a deleted session, and linking to it would send
 * the person to nothing. The walk also refuses the conversation itself and any
 * repeat, so a self-reference or a cycle cannot make the crumb loop.
 */
export function sessionOriginTrail(
  session: Pick<SessionSummary, "id" | "originSession"> | null | undefined,
  sessions: readonly SessionSummary[],
  maxTrail = MAX_TRAIL,
): SessionSummary[] {
  if (!session) return [];
  const byId = new Map(sessions.map((item) => [item.id, item] as const));
  const seen = new Set<string>([session.id]);
  const chain: SessionSummary[] = [];
  let reference = session.originSession;

  // Bounded by the list size: a malformed chain cannot walk forever.
  for (let step = 0; reference && step < sessions.length; step += 1) {
    const parentId = reference.sessionId;
    if (!parentId || reference.available !== true) break;
    if (seen.has(parentId)) break;
    const parent = byId.get(parentId);
    // A creator the list cannot resolve is not invented: the crumb ends at the
    // last proven hop, and the row's own origin tag names the missing session.
    if (!parent) break;
    seen.add(parentId);
    chain.unshift(parent);
    reference = parent.originSession;
  }

  if (chain.length <= maxTrail) return chain;
  // A deep chain keeps what answers "which branch" and "which parent":
  // the root of the branch and the direct creator.
  return [chain[0], chain[chain.length - 1]];
}
