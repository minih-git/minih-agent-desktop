import { ErrorCodes, rpcErrorCode } from "@minih-agent/shared";

/**
 * The code a failed IPC call reports to the renderer.
 *
 * Two conventions meet at this boundary: a main-process failure throws an
 * `Error` carrying `errorCode` (the `AppError` shape), while anything that
 * crossed a Host boundary arrives as a `RacpError` — a `packages/agent-host`
 * class whose code lives in `code`. Reading only `errorCode` reported every
 * remote failure as `INTERNAL`, and the renderer can only turn that into a
 * generic "the remote operation failed"; the reason a person could act on
 * (path outside the browsable root, Host unreachable, Host too old to browse)
 * was lost on the way through.
 *
 * The declared part is `rpcErrorCode` (`data.errorCode`, then `errorCode`).
 * What stays here is this boundary's own rule: only a registered application
 * code is adopted from `code`. A Node system error carries `code` too
 * (`ENOENT`, `ECONNREFUSED`), and an errno is not an application code: those
 * keep reporting `INTERNAL`.
 */
export function ipcErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return ErrorCodes.INTERNAL;
  const declared = rpcErrorCode(error);
  if (declared) return declared;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && Object.hasOwn(ErrorCodes, code)) return code;
  return ErrorCodes.INTERNAL;
}
