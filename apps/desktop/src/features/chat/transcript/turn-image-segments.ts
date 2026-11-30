import type { UiMessage } from "@minih-agent/shared";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";
import { toolResultImages } from "./tool-result-images";

export type TurnImageSegment = {
  key: string;
  parts: AssistantTurnPart[];
  imageMessage?: UiMessage;
};

/** End each process chunk at the call whose images follow it outside disclosures. */
export function segmentTurnImages(parts: readonly AssistantTurnPart[]): TurnImageSegment[] {
  const segments: TurnImageSegment[] = [];
  let pending: AssistantTurnPart[] = [];
  const flush = (imageMessage?: UiMessage) => {
    if (!pending.length) return;
    const first = pending[0];
    const key = first.kind === "message" ? first.message.id : first.items[0].message.id;
    segments.push({ key, parts: pending, imageMessage });
    pending = [];
  };
  for (const part of parts) {
    if (part.kind === "message") {
      pending.push(part);
      continue;
    }
    let start = 0;
    for (let index = 0; index < part.items.length; index += 1) {
      const item = part.items[index];
      if (item.kind !== "tool" ||
          (item.message.toolName !== "GenerateImages" && !toolResultImages(item.message).length)) continue;
      pending.push(start === 0 && index === part.items.length - 1 ? part : {
        ...part,
        items: part.items.slice(start, index + 1),
        endedAt: part.items[index + 1]?.message.createdAt ?? part.endedAt,
      });
      flush(item.message);
      start = index + 1;
    }
    if (start < part.items.length) {
      pending.push(start === 0 ? part : { ...part, items: part.items.slice(start) });
    }
  }
  flush();
  return segments;
}

/** A split activity retains the live tail's message identity, not its wrapper. */
export function imageSegmentActivePart(segment: TurnImageSegment, activePart?: AssistantTurnPart) {
  if (!activePart) return undefined;
  return segment.parts.find((part) => part === activePart || (
    part.kind === "activity" && activePart.kind === "activity" &&
    part.items.includes(activePart.items[activePart.items.length - 1])
  ));
}
