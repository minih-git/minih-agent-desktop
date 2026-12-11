/**
 * [INPUT]: nothing but the platform's `Symbol` and `Object`.
 * [OUTPUT]: `markHostTurnRequest` / `isHostTurnRequest` — the one Main-internal
 *   mark that says "the words of this prompt were written by the host".
 * [POS]: The seam between Main's own turn starters (item mail, the greeting, a
 *   wake-up) and the one prompt handler every path goes through.
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 *
 * Why a symbol and not a request field: the same handler serves the renderer
 * (`agentPrompt` over IPC) and Main's own callers (`invokeIpc`). A string field
 * would be fillable by the renderer, so "who typed this" would become a claim
 * the client makes about itself. A symbol-keyed property survives the direct
 * call — it is the same object — and cannot survive Electron's structured
 * clone, so no renderer payload can carry it. Main alone marks a turn.
 */

const HOST_TURN = Symbol.for("minih-agent.hostTurn");

/** Mark one prompt request as Main's own. Returns the same object. */
export function markHostTurnRequest<T extends object>(request: T): T {
  Object.defineProperty(request, HOST_TURN, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return request;
}

/** Whether this request carries Main's mark. Any other object answers false. */
export function isHostTurnRequest(request: unknown): boolean {
  if (request === null || typeof request !== "object") return false;
  return (request as Record<symbol, unknown>)[HOST_TURN] === true;
}