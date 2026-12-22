import { randomUUID } from "node:crypto";
import { toClaudeToolName } from "./tool-names.js";
import type { PendingPermission, TranslatorState } from "./translator.js";

export type HostDecision = Parameters<PendingPermission["resolve"]>[0];

/** No deadline: settle only on a host response or explicit cancellation. */
export function requestHostTool(
  state: TranslatorState,
  pending: Map<string, PendingPermission>,
  toolName: string,
  toolCallId: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<HostDecision> {
  return new Promise((resolve) => {
    const requestId = `perm_${randomUUID().slice(0, 24)}`;
    let settled = false;
    const finish = (decision: HostDecision) => {
      if (settled) return;
      settled = true;
      pending.delete(requestId);
      signal?.removeEventListener("abort", abort);
      resolve(decision);
    };
    const abort = () => {
      if (settled) return;
      finish({ behavior: "deny", message: "cancelled by client" });
      state.emitter.emit({ type: "control_cancel_request", request_id: requestId });
    };
    if (signal?.aborted) {
      finish({ behavior: "deny", message: "cancelled by client" });
      return;
    }
    // Register before emitting: even a synchronous response must find its entry.
    pending.set(requestId, { requestId, toolName, toolCallId, input, resolve: finish });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      state.emitter.emit({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "can_use_tool", tool_name: toolName, tool_use_id: toolCallId, input },
      });
    } catch (error) {
      finish({ behavior: "deny", message: String(error) });
    }
  });
}

/**
 * The permission channel a pi extension (`picc-permission-modes`) delegates a
 * headless "ask" decision to.
 *
 * It reuses the wire `can_use_tool` handshake because that is the only prompt
 * contract a host (hapi's `canCallTool`, the SDK's `canUseTool`) implements.
 * Two details keep the host's bookkeeping happy:
 *  - `tool_name` is PascalCase; hosts pair the request with the assistant's
 *    `tool_use` block by name.
 *  - `input` is the *streamed* `tool_use.input` when we have it, because the
 *    host resolves the call by deep equality. The extension sees pi's
 *    validated args (typebox coercion, dropped nulls), which would not match.
 */
export function createPermissionHost(
  state: TranslatorState,
  pending: Map<string, PendingPermission>,
): (
  toolName: string,
  toolCallId: string | undefined,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<HostDecision> {
  return (toolName, toolCallId, input, signal) =>
    requestHostTool(
      state,
      pending,
      toClaudeToolName(toolName),
      toolCallId ?? `perm_${randomUUID().slice(0, 24)}`,
      toolCallId ? (state.toolUseInputs.get(toolCallId) ?? input) : input,
      signal,
    );
}
