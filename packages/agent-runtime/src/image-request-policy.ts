/**
 * [INPUT]: In-process stream options shared across one logical request's retries.
 * [OUTPUT]: Non-serializable image repair policy and attempt state.
 * [POS]: Internal bridge between keep-warm, provider retry and image projection.
 * [PROTOCOL]: Update this header when dependencies or responsibility change.
 */
import type { StreamOptions } from "@earendil-works/pi-ai";

const IMAGE_REQUEST_STATE = Symbol("image-request-state");
export type ImageRequestState = { allowRepair: boolean; repairTried: boolean };
type ImageRequestOptions = StreamOptions & { [IMAGE_REQUEST_STATE]?: ImageRequestState };

/** Enumerable symbol survives option spreads, never JSON serialization or HTTP. */
export function withImageRequestState<T extends StreamOptions>(options: T, allowRepair = true): T {
  return { ...options, [IMAGE_REQUEST_STATE]: (options as ImageRequestOptions)[IMAGE_REQUEST_STATE] ?? { allowRepair, repairTried: false } };
}
export function imageRequestState(options: StreamOptions | undefined): ImageRequestState {
  return (options as ImageRequestOptions | undefined)?.[IMAGE_REQUEST_STATE] ?? { allowRepair: true, repairTried: false };
}
/** Cost-only background traffic must not create a second paid request. */
export function withoutImageRepair<T extends StreamOptions>(options: T): T {
  return { ...options, [IMAGE_REQUEST_STATE]: { allowRepair: false, repairTried: false } };
}
