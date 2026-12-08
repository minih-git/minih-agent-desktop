export type RpcErrorValue = {
  code: number;
  message: string;
  data?: unknown;
  errorCode?: string;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/**
 * The declared application code of a failed call, or `undefined` when it has
 * none.
 *
 * Two layers declare a code: a main-process failure carries `errorCode`, and a
 * failure that crossed a Host boundary nests the declared code under
 * `data.errorCode`. The nested form wins because it is the one the Host wrote
 * last. Only a non-empty string counts: a numeric `code` is a JSON-RPC slot or a
 * Node errno (`ENOENT`), never an application code, and an empty string is a
 * field the producer left blank rather than a code — treating it as one would
 * hide the real code on the other layer.
 *
 * This reader is for callers that must not adopt an errno or a slot; a caller
 * that may also read the renderer's string `code` uses `errorCodeOf`.
 */
export function rpcErrorCode(error: unknown): string | undefined {
  const value = record(error);
  const nested = record(value?.data)?.errorCode;
  if (typeof nested === "string" && nested) return nested;
  const flat = value?.errorCode;
  return typeof flat === "string" && flat ? flat : undefined;
}

/**
 * The code a failed call is reported by, whichever layer declared it.
 *
 * A renderer failure carries only a string `code` (the IPC boundary replaces
 * the main-process shape with it), so a reader that skipped `.code` would miss
 * every code a person can act on inside the UI. A numeric `code` is never a
 * code, and an empty string is not a code either.
 */
export function errorCodeOf(error: unknown): string | undefined {
  const declared = rpcErrorCode(error);
  if (declared) return declared;
  const code = record(error)?.code;
  return typeof code === "string" && code ? code : undefined;
}

/** Preserve wire data and copy only established fields, not arbitrary Error properties. */
export function rpcErrorToWire(error: unknown): RpcErrorValue {
  const value = record(error);
  const errorCode = rpcErrorCode(value);
  const data = value?.data;
  return {
    code: typeof value?.code === "number" ? value.code : -32000,
    message: error instanceof Error ? error.message : String(error),
    data: errorCode && (data === undefined || record(data))
      ? { ...record(data), errorCode } : data,
    // Legacy scalar/array data keeps its shape, with an additive error code.
    ...(errorCode && data !== undefined && !record(data) ? { errorCode } : {}),
  };
}

export function rpcErrorFromWire(value: RpcErrorValue): Error & {
  code: number; data?: unknown; errorCode?: string;
} {
  const errorCode = rpcErrorCode(value);
  return Object.assign(new Error(value.message), {
    code: value.code, data: value.data,
    ...(errorCode ? { errorCode } : {}),
  });
}
