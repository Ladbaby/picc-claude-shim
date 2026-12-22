/**
 * Bidirectional translator between pi's session events and Claude Code's
 * NDJSON wire protocol.
 *
 * ## Output (pi → Claude)
 *
 * pi's `AgentSession.subscribe()` emits:
 *   - `agent_start`, `agent_end`              (query init; result owned by entry)
 *   - `turn_start`, `turn_end`                (no Claude equivalent)
 *   - `message_start`, `message_update`, `message_end`
 *   - `tool_execution_start`, `tool_execution_update`, `tool_execution_end`
 *
 * Claude's surface (`hapi/cli/src/claude/sdk/types.ts`) consumes:
 *   - `{type:"system",subtype:"init", session_id, model, cwd, tools, slash_commands}`
 *   - `{type:"user", message:{role:"user", content}}`
 *   - `{type:"assistant", message:{role:"assistant", content:[...]}}`
 *   - `{type:"result", subtype, result, num_turns, usage, total_cost_usd, session_id, ...}`
 *   - `{type:"control_request", request_id, request:{subtype:"can_use_tool", tool_name, input}}`
 *   - `{type:"control_cancel_request", request_id}`
 *
 * The conversion is inherently buffering because pi streams token deltas
 * (text_delta / thinking_delta / toolcall_delta) while Claude writes the
 * full assembled content blocks.
 *
 * ## Input (Claude → pi)
 *
 * Stdin NDJSON messages:
 *   - `{type:"user", message:{role:"user", content}}`          → session.prompt()
 *   - `{type:"control_response", ...}`                         → resolve pending permission
 *   - `{type:"control_cancel_request", request_id}`            → abort permission
 */

import { randomUUID } from "node:crypto";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { toClaudeToolName } from "./tool-names.js";
import {
  type SynthesizedModelUsage,
  type SynthesizedResultFields,
} from "./cost.js";
import { getClaudeCodeVersion } from "./version.js";

// =====================================================================
// Wire types (Claude Code protocol)
// =====================================================================

export interface SDKSystemInit {
  type: "system";
  subtype: "init";
  session_id: string;
  model?: string;
  cwd?: string;
  tools?: string[];
  slash_commands?: string[];
  mcp_servers?: Array<{ name: string; status: string }>;
  /**
   * NOTE: real Claude Code uses `permissionMode` (camelCase) here. The old
   * field name `permission_mode` (snake_case) was a shim-side typo.
   */
  permissionMode?: string;
  apiKeySource?: string;
  claude_code_version?: string;
  output_style?: string;
  agents?: string[];
  skills?: string[];
  plugins?: Array<{ name: string; path: string; source?: string }>;
  betas?: string[];
  uuid?: string;
  parent_tool_use_id?: string | null;
  [k: string]: unknown;
}

export interface SDKSystemStatus {
  type: "system";
  subtype: "status";
  status?: string;
  compact_result?: string;
  compact_error?: string;
  [k: string]: unknown;
}

export type SDKSystemMessage = SDKSystemInit | SDKSystemStatus | { type: "system"; subtype: string; [k: string]: unknown };

/**
 * A `system` message marking a context-compaction boundary. Mirrors Claude
 * Code's `SDKCompactBoundaryMessageSchema` (`coreSchemas.ts`):
 * `{type, subtype:"compact_boundary", session_id, uuid, compact_metadata}`
 * where `compact_metadata` is `{trigger, pre_tokens, preserved_segment?}`.
 *
 * Note: real Claude Code does NOT emit a `post_tokens` field; the host (T3
 * Code) learns the post-compact token count from a `compact_metadata.post_tokens`
 * OR falls back to its synthesized "Context compacted" divider. We emit
 * `post_tokens` anyway so T3's `compactBoundaryTokenUsageSnapshot` can build a
 * real before→after token summary ("Compacted context N → M tokens").
 */
export interface SDKCompactBoundaryMessage {
  type: "system";
  subtype: "compact_boundary";
  session_id: string;
  uuid: string;
  compact_metadata: {
    trigger: "manual" | "auto";
    pre_tokens: number;
    /** Optional extra field T3 reads (not in Claude Code's schema, but harmless). */
    post_tokens?: number;
    preserved_segment?: {
      head_uuid: string;
      anchor_uuid: string;
      tail_uuid: string;
    };
  };
}


/**
 * The error categories real Claude Code attaches to a failed assistant
 * message (`entrypoints/sdk/coreSchemas.ts` — `isApiErrorMessage` messages
 * carry exactly this enum). Hosts render the failure from it, so we classify
 * pi's raw provider error into the same set.
 */
export type ApiErrorKind =
  | "authentication_failed"
  | "billing_error"
  | "rate_limit"
  | "invalid_request"
  | "server_error"
  | "unknown"
  | "max_output_tokens";

export interface SDKAssistantMessage {
  type: "assistant";
  parent_tool_use_id?: string | null;
  message: {
    role: "assistant";
    model?: string;
    content: AssistantContentBlock[];
    /** Anthropic-usage-shaped, mirrored from pi's `usage`. */
    usage?: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    };
    stop_reason?: string | null;
  };
  /**
   * Set on a message that represents a failed provider call (the assistant
   * text is the `API Error: …` banner, not model output). Real Claude Code
   * sets this so SDK consumers can tell an error turn from an empty one.
   */
  isApiErrorMessage?: boolean;
  /** Present only with `isApiErrorMessage`. */
  error?: ApiErrorKind;
  uuid?: string;
  session_id?: string;
}

/**
 * A `system` message announcing a provider retry. Mirrors Claude Code's
 * `SDKAPIRetryMessageSchema` (`entrypoints/sdk/coreSchemas.ts`), which is the
 * wire form of the CLI's internal `system/api_error` retry record
 * (`QueryEngine.ts` maps `subtype:"api_error"` → `subtype:"api_retry"`).
 *
 * This is what the real CLI emits while it backs off between attempts. hapi's
 * chat visibility allowlist hides every `system` subtype except `api_error`,
 * so retries stay out of the transcript, exactly as they do with Claude Code.
 * The terminal failure is surfaced separately as an `isApiErrorMessage`
 * assistant message.
 */
export interface SDKSystemApiRetry {
  type: "system";
  subtype: "api_retry";
  session_id: string;
  uuid: string;
  /** 1-based retry counter. */
  attempt: number;
  max_retries: number;
  retry_delay_ms: number;
  /** HTTP status of the failed response, or null for connection errors/timeouts. */
  error_status: number | null;
  error: ApiErrorKind;
}

export type AssistantContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

export interface SDKUserMessage {
  type: "user";
  parent_tool_use_id?: string | null;
  message: {
    role: "user";
    content: string | Array<{ type: string; [k: string]: unknown }>;
  };
  uuid?: string;
  session_id?: string;
}

export interface SDKResultMessage {
  type: "result";
  subtype: "success" | "error_max_turns" | "error_during_execution";
  result?: string;
  num_turns: number;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  total_cost_usd: number;
  duration_ms: number;
  duration_api_ms: number;
  is_error: boolean;
  session_id: string;
  modelUsage?: Record<string, SynthesizedModelUsage>;
  stop_reason?: string | null;
  terminal_reason?: string | null;
  /** Present when `is_error`: the classified provider failure. */
  error?: ApiErrorKind;
  uuid?: string;
  parent_tool_use_id?: string | null;
}

export interface SDKControlRequest {
  type: "control_request";
  request_id: string;
  request: {
    subtype: "can_use_tool";
    tool_name: string;
    input: Record<string, unknown>;
    permission_suggestions?: unknown[];
    tool_use_id?: string;
  };
}

/**
 * A `control_response` we emit back to the SDK in answer to one of its
 * `control_request`s (e.g. `initialize`, `get_usage`). Mirrors Claude Code's
 * envelope: `{type:"control_response", response:{subtype, request_id, response}}`.
 */
export interface SDKControlResponse {
  type: "control_response";
  response: {
    subtype: "success" | "error";
    request_id: string;
    response?: unknown;
    error?: string;
  };
}

export interface SDKControlCancelRequest {
  type: "control_cancel_request";
  request_id: string;
}

/**
 * A `stream_event` message — a raw Anthropic streaming event forwarded to the
 * SDK. Only emitted when the parent requested partials
 * (`--include-partial-messages` / `includePartialMessages: true`).
 *
 * Envelope mirrors `SDKPartialAssistantMessageSchema` in Claude Code's
 * `coreSchemas.ts`: exactly `{type, event, parent_tool_use_id, uuid,
 * session_id}`. `event` is one of Anthropic's `BetaRawMessageStreamEvent`s
 * (message_start, content_block_start/delta/stop, message_delta,
 * message_stop) and is passed through verbatim.
 */
export interface SDKStreamEvent {
  type: "stream_event";
  event: unknown;
  parent_tool_use_id: string | null;
  uuid: string;
  session_id: string;
}

/**
 * A `tool_progress` message: a liveness ping for a tool call that is still
 * running. Mirrors `SDKToolProgressMessageSchema` in Claude Code's
 * `coreSchemas.ts`, which the real CLI emits every 30 s.
 *
 * Without it a long-running tool (a backgrounded `bash`, a slow build) is
 * indistinguishable from a wedged session: the host has the `tool_use` but
 * nothing after it until the tool finishes. `task_id` is present only for a
 * backgrounded task.
 */
export interface SDKToolProgressMessage {
  type: "tool_progress";
  tool_use_id: string;
  tool_name: string;
  parent_tool_use_id: string | null;
  elapsed_time_seconds: number;
  task_id?: string;
  uuid: string;
  session_id: string;
}

export type SDKMessageOut =
  | SDKSystemMessage
  | SDKSystemApiRetry
  | SDKCompactBoundaryMessage
  | SDKAssistantMessage
  | SDKUserMessage
  | SDKResultMessage
  | SDKControlRequest
  | SDKControlResponse
  | SDKControlCancelRequest
  | SDKToolProgressMessage
  | SDKStreamEvent;

// =====================================================================
// Per-session buffer: accumulating partial assistant content
// =====================================================================

interface ToolUseAccum {
  id: string;
  name: string;
  input: string; // raw JSON string from pi; parse at flush
}

export interface AssistantBuffer {
  textSegments: string[];
  toolUses: Map<string, ToolUseAccum>;
  thinkingSegments: string[];
  flushed: boolean;
  // ---- stream_event (partial) bookkeeping ------------------------------
  // Anthropic content-block index counter and the index assigned to each
  // logical unit ("text", "thinking", or a tool-call id) the first time that
  // unit starts streaming. Used to emit content_block_* events with a stable
  // `index` and to close every opened block at message_end.
  nextBlockIndex: number;
  blockIndexByUnit: Map<string, number>;
  openBlocks: number[];
}

export function createAssistantBuffer(): AssistantBuffer {
  return {
    textSegments: [], // collected as a single concatenated string by
    //   `flushAssistantBuffer`. We push deltas into a single entry.
    //   Implementation: push the delta onto textSegments; flush joins
    //   them all.
    toolUses: new Map(),
    thinkingSegments: [],
    flushed: false,
    nextBlockIndex: 0,
    blockIndexByUnit: new Map(),
    openBlocks: [],
  };
}

// =====================================================================
// Pi -> Anthropic wire-shape helpers
// =====================================================================

/** Map pi's `Usage` to the Anthropic usage shape t3code reads. */
export function toAnthropicUsage(
  usage:
    | {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
      }
    | undefined,
):
  | {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    }
  | undefined {
  if (!usage) return undefined;
  return {
    input_tokens: usage.input ?? 0,
    output_tokens: usage.output ?? 0,
    cache_read_input_tokens: usage.cacheRead ?? 0,
    cache_creation_input_tokens: usage.cacheWrite ?? 0,
  };
}

/**
 * Map pi's `StopReason` to Claude's `stop_reason` values.
 *
 * A failed run is NOT a normal stop: real Claude Code leaves `stop_reason`
 * null on the error message it injects (`isApiErrorMessage`), and only the
 * `result` message carries `is_error`. Mapping `error`/`aborted` to
 * `stop_sequence` made a failure look like a completed turn.
 */
export function toClaudeStopReason(
  reason:
    | "stop"
    | "length"
    | "toolUse"
    | "error"
    | "aborted"
    | undefined,
): string | null {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "toolUse":
      return "tool_use";
    case "error":
    case "aborted":
      return null;
    default:
      return null;
  }
}

/** Claude Code's prefix for a provider-failure text block. */
export const API_ERROR_MESSAGE_PREFIX = "API Error";

/**
 * Claude Code's text for a request that hit the client-side API timeout
 * (`API_TIMEOUT_ERROR_MESSAGE` in `services/api/errors.ts`). It is emitted
 * WITHOUT the `API Error:` prefix, and its error category is `unknown` — the
 * real CLI special-cases this exact string when rendering.
 */
export const API_TIMEOUT_ERROR_MESSAGE = "Request timed out";

/**
 * Clear the per-turn failure latch. Call at the start of every host turn
 * (including `/compact`) so one failed turn cannot mark later turn's results
 * as errors.
 */
export function clearTurnError(state: TranslatorState): void {
  state.emitter.errored = false;
  state.emitter.apiError = undefined;
}

/**
 * Classify a raw provider error string into Claude Code's error enum.
 *
 * Mirrors `categorizeRetryableAPIError` in Claude Code's
 * `services/api/errors.ts`: 429 and any `overloaded_error` body are rate
 * limits, 401/403 are auth failures, a status of 408+ is a server error, and
 * anything else is `unknown`. Order matters — a 529 body says
 * `overloaded_error`, so the overload check must precede the status check.
 */
export function classifyApiError(message: string): ApiErrorKind {
  const text = message.toLowerCase();
  if (text.includes("overloaded_error") || /\b529\b/.test(text)) return "rate_limit";
  if (/\b429\b/.test(text) || text.includes("rate_limit")) return "rate_limit";
  if (/\b40[13]\b/.test(text) || text.includes("authentication") || text.includes("unauthorized")) {
    return "authentication_failed";
  }
  if (text.includes("credit balance") || text.includes("billing") || text.includes("quota")) {
    return "billing_error";
  }
  if (/max_output_tokens|max tokens/i.test(message)) return "max_output_tokens";
  const status = /(?:^|\D)(\d{3})(?:\D|$)/.exec(message);
  if (status) {
    const code = Number(status[1]);
    if (code === 400 || code === 404 || code === 422) return "invalid_request";
    if (code >= 500) return "server_error";
  }
  if (text.includes("invalid_request") || text.includes("bad request")) return "invalid_request";
  return "unknown";
}

/** Render a provider error the way Claude Code shows it in the transcript. */
export function formatApiErrorMessage(errorMessage: string): string {
  const trimmed = errorMessage.trim();
  return trimmed.length > 0 ? `${API_ERROR_MESSAGE_PREFIX}: ${trimmed}` : `${API_ERROR_MESSAGE_PREFIX}: unknown error`;
}

/**
 * Render the text block for a failed assistant message with Claude Code's
 * special cases applied. A client-side API timeout is the one error the CLI
 * shows bare (`Request timed out`), because its renderer matches that exact
 * string; every other failure gets the `API Error: …` prefix.
 */
export function formatApiErrorText(errorMessage: string): string {
  if (/^request timed out\.?$/i.test(errorMessage.trim())) {
    return API_TIMEOUT_ERROR_MESSAGE;
  }
  return formatApiErrorMessage(errorMessage);
}

/** Extract the HTTP status from a provider error string, if it names one. */
export function extractApiErrorStatus(errorMessage: string): number | null {
  const match = /(?:^|\D)([45]\d{2})(?:\D|$)/.exec(errorMessage);
  if (!match) return null;
  return Number(match[1]);
}

/**
 * Flush the buffer into a Claude `assistant.content` array. We always
 * flush at `message_end`; intermediate flushing is unnecessary because
 * pi exposes token-level granularity but consumers expect full content
 * blocks.
 *
 * Text and thinking deltas are concatenated into single blocks; tool
 * uses become one block each (their `input` is the parsed JSON).
 */
export function flushAssistantBuffer(buf: AssistantBuffer): AssistantContentBlock[] {
  const blocks: AssistantContentBlock[] = [];
  const text = buf.textSegments.join("");
  if (text.length > 0) blocks.push({ type: "text", text });
  for (const [, tu] of buf.toolUses) {
    let parsedInput: Record<string, unknown> = {};
    if (tu.input.trim().length > 0) {
      try {
        parsedInput = JSON.parse(tu.input) as Record<string, unknown>;
      } catch {
        parsedInput = { raw: tu.input };
      }
    }
    blocks.push({
      type: "tool_use",
      id: tu.id,
      name: toClaudeToolName(tu.name),
      input: parsedInput,
    });
  }
  const thinking = buf.thinkingSegments.join("");
  if (thinking.length > 0) blocks.push({ type: "thinking", thinking });
  buf.flushed = true;
  return blocks;
}

// =====================================================================
// stream_event (partial) emission
//
// When `emitter.includePartialMessages` is set we forward Anthropic's raw
// streaming events, one `stream_event` NDJSON line each, so the SDK's
// `includePartialMessages` consumer can render incrementally. All helpers are
// no-ops when the flag is off.
// =====================================================================

/**
 * Wrap a raw Anthropic event in the `stream_event` envelope and emit it.
 * No-op when partials are disabled.
 */
export function emitStreamEvent(state: TranslatorState, event: unknown): void {
  if (!state.emitter.includePartialMessages) return;
  const msg: SDKStreamEvent = {
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: state.emitter.sessionId,
  };
  state.emitter.emit(msg);
}

/**
 * Return (and lazily assign) the Anthropic content-block index for a logical
 * unit. A unit is `"text"`, `"thinking"`, or a tool-call id. The first call
 * for a unit opens it with a `content_block_start`; later calls reuse the
 * index. No-op when partials are disabled.
 */
function streamOpenUnit(
  state: TranslatorState,
  buf: AssistantBuffer,
  unitKey: string,
  startBlock: Record<string, unknown>,
): number | undefined {
  if (!state.emitter.includePartialMessages) return undefined;
  let idx = buf.blockIndexByUnit.get(unitKey);
  if (idx === undefined) {
    idx = buf.nextBlockIndex++;
    buf.blockIndexByUnit.set(unitKey, idx);
    buf.openBlocks.push(idx);
    emitStreamEvent(state, { type: "content_block_start", index: idx, content_block: startBlock });
  }
  return idx;
}

/** Emit a text delta (opening the text block on first use). */
function streamTextDelta(state: TranslatorState, buf: AssistantBuffer, delta: string): void {
  const idx = streamOpenUnit(state, buf, "text", { type: "text", text: "", citations: null });
  if (idx === undefined) return;
  emitStreamEvent(state, { type: "content_block_delta", index: idx, delta: { type: "text_delta", text: delta } });
}

/** Emit a thinking delta (opening the thinking block on first use). */
function streamThinkingDelta(state: TranslatorState, buf: AssistantBuffer, delta: string): void {
  const idx = streamOpenUnit(state, buf, "thinking", { type: "thinking", thinking: "" });
  if (idx === undefined) return;
  emitStreamEvent(state, { type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: delta } });
}

/** Open a tool_use block when a tool call begins streaming. */
function streamToolUseStart(state: TranslatorState, buf: AssistantBuffer, id: string, name: string): void {
  if (!id) return;
  streamOpenUnit(state, buf, id, { type: "tool_use", id, name: toClaudeToolName(name), input: {} });
}

/** Emit a tool_use input_json delta (a fragment of the arguments JSON). */
function streamToolUseDelta(state: TranslatorState, buf: AssistantBuffer, id: string, fragment: string): void {
  if (!state.emitter.includePartialMessages) return;
  const idx = buf.blockIndexByUnit.get(id);
  if (idx === undefined) return;
  emitStreamEvent(state, { type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: fragment } });
}

/** Close a single content block (tool_use) that has finished. */
function streamCloseUnit(state: TranslatorState, buf: AssistantBuffer, unitKey: string): void {
  if (!state.emitter.includePartialMessages) return;
  const idx = buf.blockIndexByUnit.get(unitKey);
  if (idx === undefined) return;
  buf.openBlocks = buf.openBlocks.filter((b) => b !== idx);
  emitStreamEvent(state, { type: "content_block_stop", index: idx });
}

/**
 * Emit the `message_start` event for a new assistant message.
 */
function streamMessageStart(state: TranslatorState): void {
  if (!state.emitter.includePartialMessages) return;
  emitStreamEvent(state, {
    type: "message_start",
    message: {
      id: `msg_${randomUUID().slice(0, 24)}`,
      type: "message",
      role: "assistant",
      model: state.emitter.modelId,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
}

/** Close every still-open content block (text/thinking) for the message. */
function streamCloseOpenBlocks(state: TranslatorState, buf: AssistantBuffer): void {
  if (!state.emitter.includePartialMessages) return;
  for (const idx of buf.openBlocks) {
    emitStreamEvent(state, { type: "content_block_stop", index: idx });
  }
  buf.openBlocks = [];
}

/**
 * Emit the `message_delta` (carrying `stop_reason` + running output tokens)
 * and the final `message_stop` for a completed assistant message. Called at
 * `message_end`, after any open blocks have been closed.
 */
function streamMessageDeltaAndStop(
  state: TranslatorState,
  stopReason: string | null,
  outputTokens: number,
): void {
  if (!state.emitter.includePartialMessages) return;
  emitStreamEvent(state, {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
    context_management: null,
  });
  emitStreamEvent(state, { type: "message_stop" });
}

// =====================================================================
// Input messages (Claude → pi)
// =====================================================================

export interface PendingPermission {
  requestId: string;
  toolName: string;
  toolCallId: string;
  input: Record<string, unknown>;
  resolve: (
    result:
      | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
      | { behavior: "deny"; message: string },
  ) => void;
}

export interface InputContext {
  pendingPermissions: Map<string, PendingPermission>;
  onUserMessage: (text: string) => Promise<void> | void;
  /** Abort the active agent turn when the SDK sends a control `interrupt`. */
  onInterrupt?: () => Promise<void> | void;
  /**
   * Handle an incoming `control_request` from the SDK (e.g. `initialize`,
   * `get_usage`). The callback emits the matching `control_response`.
   * Optional: when absent, `control_request`s are ignored.
   */
  respondControlRequest?: (
    requestId: string,
    request: { subtype: string; [k: string]: unknown },
  ) => void;
}

/**
 * Route a single NDJSON line read from stdin to the appropriate handler.
 * Returns the parsed message (for logging) or null on parse error.
 */
export function handleClaudeInput(
  rawLine: string,
  ctx: InputContext,
): unknown | null {
  const line = rawLine.trimEnd();
  if (line.length === 0) return null;

  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }

  if (!msg || typeof msg !== "object") return null;
  const m = msg as { type?: string; [k: string]: unknown };

  switch (m.type) {
    case "user": {
      const text = extractUserText(m);
      if (text !== null) {
        void ctx.onUserMessage(text);
      }
      return m;
    }

    case "control_response": {
      const response = (m as { response?: { request_id?: string; subtype?: string; response?: unknown; error?: string } }).response;
      if (!response || !response.request_id) return m;
      const pending = ctx.pendingPermissions.get(response.request_id);
      if (!pending) return m;
      ctx.pendingPermissions.delete(response.request_id);
      if (response.subtype === "success" && response.response) {
        const r = response.response as
          | { behavior: "allow"; updatedInput?: Record<string, unknown> }
          | { behavior: "deny"; message: string };
        pending.resolve(r);
      } else {
        pending.resolve({
          behavior: "deny",
          message: response.error ?? "permission denied",
        });
      }
      return m;
    }

    case "control_request": {
      // The SDK sends control_requests (initialize, get_usage, interrupt,
      // set_model, set_permission_mode, ...). We answer the ones we
      // understand and ignore the rest with an empty success so the SDK
      // never hangs waiting.
      const request = (m as { request?: { subtype?: string; [k: string]: unknown } }).request;
      const requestId = (m as { request_id?: string }).request_id;
      const subtype = request?.subtype;
      if (subtype === "interrupt") void ctx.onInterrupt?.();
      if (request && subtype && requestId) {
        ctx.respondControlRequest?.(requestId, { ...request, subtype });
      }
      return m;
    }

    case "control_cancel_request": {
      const requestId = (m as { request_id?: string }).request_id;
      if (requestId) {
        const pending = ctx.pendingPermissions.get(requestId);
        if (pending) {
          ctx.pendingPermissions.delete(requestId);
          pending.resolve({
            behavior: "deny",
            message: "cancelled by client",
          });
        }
      }
      return m;
    }

    default:
      return m;
  }
}

function extractUserText(m: Record<string, unknown>): string | null {
  const message = m.message as { content?: unknown } | undefined;
  const content = message?.content;
  if (typeof content === "string") {
    return content.length > 0 ? content : null;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
        const text = (block as { text?: unknown }).text;
        if (typeof text === "string") parts.push(text);
      }
    }
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return null;
}

// =====================================================================
// Output messages (pi → Claude)
// =====================================================================

export interface OutputEmitter {
  emit(msg: SDKMessageOut): void;
  /** Track the running number of completed agent turns. */
  numTurns: number;
  /** The model id, used in result message. */
  modelId: string;
  /** Start time for duration calculations. */
  startedAtMs: number;
  /** Whether the run has ended (causes translator to stop producing). */
  ended: boolean;
  /**
   * The durable session id, set via {@link setSessionId} so per-message
   * emissions (assistant/result) can stamp `session_id`.
   */
  sessionId: string;
}

export interface EmitterContext extends OutputEmitter {
  pendingSynthesis?: SynthesizedResultFields;
  /** Latest assistant message we have flushed. */
  lastFlushedText: string;
  /**
   * When true, emit `stream_event` partial messages in addition to the
   * assembled `assistant` message. Set from `deps.includePartialMessages` at
   * state-creation time.
   */
  includePartialMessages: boolean;
  /**
   * Set when a provider call failed (assistant `stopReason: "error"` or a
   * failed retry sequence). The entry orchestrator folds this into
   * `result.is_error`, so a turn that died on a 429 cannot report success.
   */
  errored: boolean;
  /** Last classified provider error, surfaced on the `result` message. */
  apiError?: ApiErrorKind;
}

export interface TranslatorDeps {
  cwd: string;
  modelId: string;
  /**
   * Compute the result synthesis. Optional: the entry orchestrator computes
   * it directly from `session.getSessionStats()` at `agent_end`, so it need
   * not be supplied up front.
   */
  buildSynthesis?: () => SynthesizedResultFields | Promise<SynthesizedResultFields>;
  /** Compute the current set of available tools (PascalCase). */
  toolsAvailable: () => string[];
  /** Optional slash commands list. Empty for the shim. */
  slashCommandsAvailable?: () => string[];
  /** Permission mode that's currently in effect. */
  permissionMode?: string;
  /**
   * When true, also emit `stream_event` partial messages (Anthropic raw
   * streaming events) alongside the assembled `assistant` message. Driven by
   * the parent's `--include-partial-messages` / `includePartialMessages`.
   */
  includePartialMessages?: boolean;
}

export interface TranslatorState {
  emitter: EmitterContext;
  bufs: Map<string, AssistantBuffer>;
  initEmitted: boolean;
  /** A wire query spans retries and model turns until final settlement. */
  queryActive: boolean;
  numTurns: number;
  /** Running tool calls, keyed by tool-call id, for `tool_progress` pings. */
  runningTools: Map<string, RunningTool>;
  /**
   * `tool_use` inputs exactly as they were streamed in the assistant message,
   * keyed by tool-call id.
   *
   * The host matches a `can_use_tool` prompt to its `tool_use` block by deep
   * equality of name+input (hapi: `permissionHandler.resolveToolCallId`), but
   * pi's `tool_call` hook hands the extension *validated* args (coerced
   * primitives, dropped optional nulls). Echoing the raw streamed input keeps
   * that match exact.
   */
  toolUseInputs: Map<string, Record<string, unknown>>;
  /**
   * A failed provider attempt held back until we know whether pi will retry.
   *
   * pi emits `message_end` with `stopReason: "error"` for EVERY failed attempt,
   * then decides to retry (`auto_retry_start`) or to give up. Claude Code does
   * the opposite: a retryable failure only produces a `system/api_retry`
   * (invisible in chat), and the terminal failure produces the single
   * `isApiErrorMessage` assistant message. Emitting each attempt painted an
   * error card per retry in hosts that render assistant errors, so the failed
   * message is buffered here and either dropped (a retry followed, or a later
   * attempt succeeded) or emitted once at `agent_settled`.
   */
  pendingFailure?: SDKAssistantMessage;
}

/** Bookkeeping for a tool call that has started and not yet ended. */
export interface RunningTool {
  toolCallId: string;
  toolName: string;
  startedAtMs: number;
  /** Background task id, when the tool reported one (e.g. picc-bash). */
  taskId?: string;
}

/**
 * How often to emit a `tool_progress` ping for a still-running tool. Real
 * Claude Code uses 30 s; matching it keeps the host's staleness heuristics
 * (`hapi` and T3 both render from these) calibrated the same way.
 */
export const TOOL_PROGRESS_INTERVAL_MS = 30_000;

/**
 * Real Claude Code's `isEnvTruthy` (`utils/envUtils.ts`): lowercase, trimmed,
 * and one of `1` / `true` / `yes` / `on`. Kept in sync so a host that sets
 * `CLAUDE_CODE_REMOTE=TRUE` behaves the same against the shim as against the
 * real CLI.
 */
function isEnvTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase().trim());
}

/**
 * Whether `tool_progress` heartbeats may be emitted.
 *
 * Real Claude Code emits them ONLY for remote/container runs — the gate in
 * `utils/queryHelpers.ts` skips the `bash_progress` branch entirely unless
 * `CLAUDE_CODE_REMOTE` is truthy or `CLAUDE_CODE_CONTAINER_ID` is set:
 *
 * ```
 * if (!isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
 *     !process.env.CLAUDE_CODE_CONTAINER_ID) break
 * ```
 *
 * This gate is load-bearing, not cosmetic. Hosts built before Claude Code
 * introduced `tool_progress` do not know the type, and the failure is ugly:
 * hapi ≤ 0.20.x passes it through `SDKToLogConverter`'s fail-open `default:`
 * branch, wraps it as `{role:'agent', content:{type:'output', data}}`, finds no
 * matching case in the web normalizer, and falls back to
 * `safeStringify(record.content)` — so every heartbeat is rendered in the chat
 * as a raw JSON envelope. A single long command then floods the thread with one
 * blob per 30 s (tiann/hapi#1165, fixed in `6bddc9d0`).
 *
 * Emitting nothing when the host did not ask for heartbeats is both faithful to
 * the real CLI and immune to that client bug.
 */
export function shouldEmitToolProgress(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isEnvTruthy(env.CLAUDE_CODE_REMOTE) || Boolean(env.CLAUDE_CODE_CONTAINER_ID);
}

export function createTranslatorState(deps: TranslatorDeps): TranslatorState {
  const startedAtMs = Date.now();

  const emitter: EmitterContext = {
    emit(msg) {
      process.stdout.write(JSON.stringify(msg) + "\n");
    },
    numTurns: 0,
    modelId: deps.modelId,
    startedAtMs,
    ended: false,
    sessionId: "",
    lastFlushedText: "",
    pendingSynthesis: undefined,
    includePartialMessages: deps.includePartialMessages ?? false,
    errored: false,
    apiError: undefined,
  };

  return {
    emitter,
    bufs: new Map(),
    initEmitted: false,
    queryActive: false,
    numTurns: 0,
    runningTools: new Map(),
    toolUseInputs: new Map(),
  };
}

/**
 * Emit cheap startup metadata once, without starting a query or building a
 * session. Real queries subsequently refresh this metadata via emitQueryInit.
 */
export function emitSystemInit(
  state: TranslatorState,
  sessionId: string,
  deps: TranslatorDeps,
): void {
  if (state.initEmitted) return;
  emitInitMetadata(state, sessionId, deps);
}

/**
 * Claude emits init for each query; hapi uses it to restore thinking=true
 * after the previous result. Retries/queued follow-ups in an active query
 * must not start another wire query.
 */
export function emitQueryInit(
  state: TranslatorState,
  sessionId: string,
  deps: TranslatorDeps,
): void {
  if (state.queryActive) return;
  state.queryActive = true;
  state.emitter.ended = false;
  emitInitMetadata(state, sessionId, deps);
}

function emitInitMetadata(state: TranslatorState, sessionId: string, deps: TranslatorDeps): void {
  state.initEmitted = true;
  state.emitter.sessionId = sessionId;
  state.emitter.modelId = deps.modelId;
  const msg: SDKSystemInit = {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model: deps.modelId,
    cwd: deps.cwd,
    tools: deps.toolsAvailable(),
    slash_commands: deps.slashCommandsAvailable?.() ?? [],
    mcp_servers: [],
    permissionMode: deps.permissionMode ?? "default",
    apiKeySource: "user",
    claude_code_version: getClaudeCodeVersion(),
    output_style: "default",
    agents: [],
    skills: [],
    plugins: [],
    betas: [],
    uuid: randomUUID(),
    parent_tool_use_id: null,
  };
  state.emitter.emit(msg);
}

/**
 * Subscribe to pi's event stream and translate each event into Claude
 * NDJSON. Permission-ask mode is enabled via the `permissionAsk` callback,
 * which the entry orchestrator wires up to a separate AbortController if
 * the parent requests cancellation.
 */
export function handleAgentEvent(
  state: TranslatorState,
  event: AgentSessionEvent,
  deps: TranslatorDeps,
  permissionAsk?: (
    toolName: string,
    input: Record<string, unknown>,
    toolCallId: string,
  ) => Promise<
    | { behavior: "allow"; updatedInput?: Record<string, unknown> }
    | { behavior: "deny"; message: string }
  >,
): { needsPermissionAskFor?: { toolName: string; input: unknown; toolCallId: string } } | undefined {
  // We do not call deps.buildSynthesis() here directly; the entry
  // orchestrator reads `session.getSessionStats()` after agent_end and
  // feeds the result in via `state.emitter.pendingSynthesis` (set after
  // calling this function's `buildSynthesis` arg or a deferred helper).

  switch (event.type) {
    case "agent_start":
      // Starts a wire query only if the previous one has fully settled.
      // A held-back failure from a previous run is stale by definition.
      state.pendingFailure = undefined;
      emitQueryInit(state, state.emitter.sessionId, deps);
      return undefined;

    case "agent_end":
      // Defer the `result` to entry.ts which sets pendingSynthesis and
      // then calls emitResult(); here we only flip the ended flag so we
      // stop emitting if other events trickle in.
      state.emitter.ended = true;
      return undefined;

    case "turn_start":
      return undefined;

    case "turn_end":
      state.numTurns += 1;
      return undefined;

    case "message_start": {
      const message = event.message;
      if (message.role !== "assistant") return undefined;
      const buf = createAssistantBuffer();
      const key = String(message.timestamp);
      state.bufs.set(key, buf);
      streamMessageStart(state);
      return undefined;
    }

    case "message_update": {
      const message = event.message;
      if (message.role !== "assistant") return undefined;
      const buf = state.bufs.get(String(message.timestamp));
      if (!buf) return undefined;
      const ev = event.assistantMessageEvent;

      switch (ev.type) {
        case "text_start":
        case "text_delta": {
          // `text_delta` carries `delta` (string). `text_start` is just a
          // boundary marker — nothing to buffer.
          if (ev.type === "text_delta") {
            buf.textSegments.push(ev.delta);
            streamTextDelta(state, buf, ev.delta);
          }
          return undefined;
        }
        case "thinking_start":
        case "thinking_delta":
          if (ev.type === "thinking_delta") {
            buf.thinkingSegments.push(ev.delta);
            streamThinkingDelta(state, buf, ev.delta);
          }
          return undefined;
        case "text_end":
        case "thinking_end":
          // Block complete; nothing more to buffer.
          return undefined;
        case "toolcall_start": {
          // Begin a tool call. pi's partial may already have populated
          // id/name; we use randomUUID as a fallback so the protocol
          // always has a stable id per tool_use.
          const tc = (ev.partial.content[ev.contentIndex] ?? {}) as Partial<ToolCall>;
          const id = tc.id ?? `toolu_${randomUUID().slice(0, 24)}`;
          const name = tc.name ?? "unknown";
          buf.toolUses.set(id, { id, name, input: "" });
          streamToolUseStart(state, buf, id, name);
          return undefined;
        }
        case "toolcall_delta": {
          // `delta` is a raw JSON snippet of arguments; concatenate.
          const tc = (ev.partial.content[ev.contentIndex] ?? {}) as Partial<ToolCall>;
          const id = tc.id ?? "";
          if (!id) return undefined;
          let accum = buf.toolUses.get(id);
          if (!accum) {
            accum = { id, name: tc.name ?? "unknown", input: "" };
            buf.toolUses.set(id, accum);
          }
          accum.input += ev.delta;
          // Also update the name lazily as it may stream in.
          if (tc.name) accum.name = tc.name;
          streamToolUseDelta(state, buf, id, ev.delta);
          return undefined;
        }
        case "toolcall_end": {
          // `toolcall_end` carries the authoritative, fully-parsed tool call
          // at `ev.toolCall`; prefer it over the (possibly mid-stream)
          // `partial.content[contentIndex]` slice.
          const toolCall = ev.toolCall;
          const id = toolCall.id;
          let accum = buf.toolUses.get(id);
          if (!accum) {
            accum = { id, name: toolCall.name ?? "unknown", input: "" };
            buf.toolUses.set(id, accum);
          }
          // toolCall.arguments is the final parsed object; stringify it.
          accum.input = JSON.stringify(toolCall.arguments ?? {});
          if (toolCall.name) accum.name = toolCall.name;
          streamCloseUnit(state, buf, id);

          // If a permission-ask handler is configured, surface the tool
          // call to it. The handler is expected to synchronously return
          // an allow/deny; we translate it into a control_request →
          // control_response round-trip.
          if (permissionAsk) {
            // Stash a marker; the entry orchestrator resolves via the
            // pending control_response it reads from stdin.
            return {
              needsPermissionAskFor: {
                toolName: toolCall.name ?? "unknown",
                input: (toolCall.arguments ?? {}) as Record<string, unknown>,
                toolCallId: id,
              },
            };
          }
          return undefined;
        }
      }
      return undefined;
    }

    case "message_end": {
      const message = event.message;
      if (message.role === "custom") {
        // An extension-authored transcript message (`pi.sendMessage`). This is
        // how picc-bash reports a background task's completion — the only
        // channel a headless host renders, since `ctx.ui.notify` is a no-op
        // here. Surface it as a `user` message carrying `tool_result`-shaped
        // text so hapi/T3 show it in the conversation instead of dropping it.
        emitExtensionMessage(state, message as unknown as CustomMessageLike);
        return undefined;
      }
      if (message.role !== "assistant") return undefined;
      const buf = state.bufs.get(String(message.timestamp));
      if (!buf) return undefined;
      const content = flushAssistantBuffer(buf);
      // Remember each `tool_use` input exactly as streamed so a host permission
      // prompt can echo the same bytes; the host pairs them by deep equality.
      for (const block of content) {
        if (block.type === "tool_use") state.toolUseInputs.set(block.id, block.input);
      }
      const assistant = message as unknown as AssistantMessage;
      // A failed provider call arrives as an assistant message with an empty
      // `content` and the reason in `errorMessage`. Rendering that as an empty
      // text block made a 429 look like a successful empty turn; instead we
      // surface it the way Claude Code does (`API Error: …`) and flag the
      // message so hosts can render an error card.
      //
      // Only `stopReason: "error"` is a provider failure. `"aborted"` is the
      // host interrupting (or `/compact` aborting) the turn — a normal
      // lifecycle event whose `errorMessage` is an abort reason, not an API
      // error, so it keeps the empty-content path.
      const failed = assistant.stopReason === "error";
      const failureText = failed ? formatApiErrorText(assistant.errorMessage ?? "") : undefined;
      if (failureText !== undefined) {
        content.length = 0;
        content.push({ type: "text", text: failureText });
      } else if (content.length === 0) {
        // Empty buffer (pure thinking) → still emit a sentinel empty
        // assistant message because hapi listens for it (it's a "no-text"
        // path through the reducer). We use a placeholder text block so
        // downstream consumers don't choke on no-content messages.
        content.push({ type: "text", text: "" });
      }
      // Close any still-open text/thinking blocks and finish the stream
      // (message_delta carries stop_reason + running output tokens, then
      // message_stop). Emitted before the assembled `assistant` so partials
      // complete before the deduplicated full message, matching Claude Code.
      const stopReason = toClaudeStopReason(assistant.stopReason);
      streamCloseOpenBlocks(state, buf);
      streamMessageDeltaAndStop(state, stopReason, assistant.usage?.output ?? 0);
      const assistantMsg: SDKAssistantMessage = {
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          role: "assistant",
          model: assistant.model,
          content,
          usage: toAnthropicUsage(assistant.usage),
          stop_reason: stopReason,
        },
        uuid: randomUUID(),
        session_id: state.emitter.sessionId,
      };
      if (failureText !== undefined) {
        assistantMsg.isApiErrorMessage = true;
        assistantMsg.error = classifyApiError(assistant.errorMessage ?? "");
        // Latch it for the turn's `result`: the error message may be the last
        // thing that happens, and a host reading only `result` must still see
        // `is_error: true`. Cleared when a later attempt succeeds.
        state.emitter.errored = true;
        state.emitter.apiError = assistantMsg.error;
        // Hold the message back: if pi retries, `auto_retry_start` discards it
        // and only the terminal failure is shown (see `pendingFailure`).
        state.pendingFailure = assistantMsg;
      } else {
        // The provider recovered (a retry succeeded). Clearing the latch here
        // keeps the *latest* provider call authoritative, so a turn that had
        // one failed attempt and then succeeded reports success — and the
        // failed attempt's message must never surface.
        clearTurnError(state);
        state.pendingFailure = undefined;
        state.emitter.emit(assistantMsg);
        state.emitter.lastFlushedText = content
          .filter((b) => b.type === "text")
          .map((b) => (b as { text: string }).text)
          .join("");
      }
      state.bufs.delete(String(message.timestamp));
      return undefined;
    }

    case "agent_settled": {
      // The run is over (pi emits this once per prompt, after every retry and
      // compaction). Any failure still held back is the terminal one: surface
      // it exactly once, like Claude Code's final API-error assistant message.
      if (state.pendingFailure !== undefined) {
        const failedMsg = state.pendingFailure;
        state.pendingFailure = undefined;
        state.emitter.emit(failedMsg);
        const text = failedMsg.message.content.find(
          (b) => b.type === "text",
        ) as { text?: string } | undefined;
        state.emitter.lastFlushedText = text?.text ?? "";
      }
      return undefined;
    }

    case "auto_retry_start":
    case "auto_retry_end": {
      // pi retries a failed provider call internally (3 attempts by default),
      // re-emitting the failed assistant message each time. The real CLI maps
      // its internal `system/api_error` retry record to the wire
      // `system/api_retry` (`QueryEngine.ts`), which hosts do not render in
      // chat; the user only sees the terminal failure assistant message. We
      // follow that mapping so a normal retry does not paint an error card per
      // attempt in hosts that render `system/api_error`.
      //
      // `auto_retry_end` also fires with `success: true` when a later attempt
      // recovered; that is not an error, so it emits nothing (the successful
      // assistant message that triggered it is the visible signal).
      if (event.type === "auto_retry_end") {
        return undefined;
      }
      // A retry is coming: the failure that triggered it is not terminal, so
      // drop the held message. Only the exhausted sequence shows an error.
      state.pendingFailure = undefined;
      const retry: SDKSystemApiRetry = {
        type: "system",
        subtype: "api_retry",
        session_id: state.emitter.sessionId,
        uuid: randomUUID(),
        attempt: event.attempt,
        max_retries: event.maxAttempts,
        retry_delay_ms: event.delayMs,
        error_status: extractApiErrorStatus(event.errorMessage),
        error: classifyApiError(event.errorMessage),
      };
      state.emitter.emit(retry);
      state.emitter.apiError = retry.error;
      state.emitter.errored = true;
      return undefined;
    }

    case "tool_execution_end": {
      // The tool is done: stop pinging it. (The result message below is what
      // actually settles the host's card.)
      state.runningTools.delete(event.toolCallId);
      state.toolUseInputs.delete(event.toolCallId);
      // Claude stream-json represents a completed tool execution as a user
      // message containing a `tool_result` block. hapi's timeline reducer
      // matches this block's tool_use_id to the prior assistant `tool_use`
      // id and changes the card from running to completed. A top-level result
      // only ends the turn; it cannot settle individual tool cards.
      const result = event.result as {
        content?: Array<{ type?: string; text?: unknown }>;
        [key: string]: unknown;
      };
      const content = Array.isArray(result.content)
        ? result.content
            .filter((part) => part?.type === "text")
            .map((part) => typeof part.text === "string" ? part.text : String(part.text ?? ""))
            .join("\n")
        : "";
      const toolResult: SDKUserMessage = {
        type: "user",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: event.toolCallId,
            content,
            is_error: event.isError,
          }],
        },
        uuid: randomUUID(),
        session_id: state.emitter.sessionId,
      };
      state.emitter.emit(toolResult);
      return undefined;
    }

    case "tool_execution_start":
    case "tool_execution_update": {
      // The `tool_use` block itself was already streamed from the preceding
      // assistant message. What the host lacks is any sign of life while the
      // tool runs, so we track the call and let `emitToolProgress` (driven by
      // a timer in the entry orchestrator) publish periodic pings.
      const running: RunningTool = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        startedAtMs: Date.now(),
      };
      // picc-bash reports a background task id in its partial result; carry it
      // through so the host can correlate the ping with the task.
      const partial = event.type === "tool_execution_update" ? event.partialResult : undefined;
      const taskId = extractTaskId(partial);
      if (taskId !== undefined) running.taskId = taskId;
      state.runningTools.set(event.toolCallId, running);
      return undefined;
    }
  }

  return undefined;
}

/**
 * Pull a background task id out of a tool's partial result, if it has one.
 * picc-bash reports `{ backgroundTaskId }` in its `details`; other tools may
 * report nothing, which is fine — `task_id` is optional on the wire.
 */
function extractTaskId(partialResult: unknown): string | undefined {
  if (!partialResult || typeof partialResult !== "object") return undefined;
  const details = (partialResult as { details?: unknown }).details;
  const fromDetails = (details as { backgroundTaskId?: unknown } | undefined)?.backgroundTaskId;
  if (typeof fromDetails === "string" && fromDetails.length > 0) return fromDetails;
  const direct = (partialResult as { backgroundTaskId?: unknown }).backgroundTaskId;
  if (typeof direct === "string" && direct.length > 0) return direct;
  return undefined;
}

/**
 * Emit one `tool_progress` message per still-running tool.
 *
 * Called on a timer by the entry orchestrator. Returns the number of pings
 * emitted so the caller can decide whether to keep the timer alive.
 *
 * Gated on {@link shouldEmitToolProgress}: a host that never opted into
 * heartbeats gets none, which is what the real CLI does. See that function for
 * why emitting them unconditionally corrupts pre-0.21 hapi chats.
 */
export function emitToolProgress(state: TranslatorState, now = Date.now()): number {
  if (!shouldEmitToolProgress()) return 0;
  let emitted = 0;
  for (const tool of state.runningTools.values()) {
    const msg: SDKToolProgressMessage = {
      type: "tool_progress",
      tool_use_id: tool.toolCallId,
      tool_name: toClaudeToolName(tool.toolName),
      parent_tool_use_id: null,
      elapsed_time_seconds: Math.max(0, Math.round((now - tool.startedAtMs) / 1000)),
      uuid: randomUUID(),
      session_id: state.emitter.sessionId,
    };
    if (tool.taskId !== undefined) msg.task_id = tool.taskId;
    state.emitter.emit(msg);
    emitted += 1;
  }
  return emitted;
}

/**
 * Clear the running-tool registry.
 *
 * Called when a run is abandoned (host interrupt, stdin close, signal). A tool
 * still listed here would keep producing `tool_progress` pings for a call that
 * will never settle, so the host would show a card that stays "running" until
 * it gives up — the opposite of the liveness signal the pings exist to give.
 */
export function clearRunningTools(state: TranslatorState): void {
  state.runningTools.clear();
  state.toolUseInputs.clear();
}

/**
 * An extension-authored transcript message (`pi.sendMessage`).
 *
 * pi emits `message_start`/`message_end` for these just like real messages, but
 * with `role: "custom"`. Without translation they are silently dropped, which
 * is why a background task's completion never appeared on the wire.
 */
interface CustomMessageLike {
  role: "custom";
  customType?: string;
  content: string | Array<{ type?: string; text?: unknown }>;
  display?: boolean;
  details?: unknown;
  timestamp?: number;
}

/**
 * Emit an extension message as a Claude `user` message.
 *
 * A `user` message is the closest wire equivalent: every host renders it in the
 * transcript, and it gives the model something to react to on its next turn.
 * `customType`/`details` ride along so a host that cares (or a test) can tell
 * an extension notice from a real user turn.
 *
 * Visibility follows pi's own rule: `display: true` is user-facing (a
 * background task completion, an auto-mode decision); anything else is a
 * model-only injection (the picc-tasks reminder, plan-mode re-entry text).
 * pi's interactive UI renders custom messages only when `display` is truthy
 * (`modes/interactive/interactive-mode.js`).
 *
 * A model-only injection is NOT sent to the host at all. The model already has
 * it — pi delivered it into the agent's context when the extension called
 * `pi.sendMessage`, and this shim's stdout is only a display feed for the host.
 * Claude Code's own wire form for such turns is a `user` message flagged
 * `isSynthetic: true`, but that only hides them on hapi ≥ 0.25.2
 * (`sdkToLogConverter.ts` maps it to `isMeta`); earlier hosts ignore the field
 * and would render the injected text as if the human had typed it. Omitting the
 * message is the only form that stays hidden on every host version.
 */
export function emitExtensionMessage(state: TranslatorState, message: CustomMessageLike): void {
  if (message.display !== true) return;
  const text = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content
          .filter((part) => part?.type === "text")
          .map((part) => (typeof part.text === "string" ? part.text : String(part.text ?? "")))
          .join("\n")
      : "";
  if (text.trim().length === 0) return;
  const out: SDKUserMessage = {
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "text", text }] },
    uuid: randomUUID(),
    session_id: state.emitter.sessionId,
  };
  // Preserve the extension metadata so hosts can distinguish these.
  if (message.customType !== undefined) {
    (out as SDKUserMessage & { custom_type?: string }).custom_type = message.customType;
  }
  state.emitter.emit(out);
}

/**
 * Emit the final `result` message. `synthesis` is computed by the entry
 * orchestrator (it has access to `session.getSessionStats()`).
 */
export function emitResult(
  state: TranslatorState,
  synthesis: SynthesizedResultFields,
  sessionId: string,
  isError: boolean,
  errorMaxTurns: boolean,
): void {
  // A provider failure recorded during the turn (e.g. an exhausted retry
  // sequence) must make the result an error even when the caller did not flag
  // one, otherwise a 429 ends the turn as `success`.
  const failed = isError || state.emitter.errored;
  const result: SDKResultMessage = {
    type: "result",
    subtype: errorMaxTurns
      ? "error_max_turns"
      : failed
        ? "error_during_execution"
        : "success",
    result: state.emitter.lastFlushedText || undefined,
    num_turns: state.numTurns,
    usage: synthesis.usage
      ? {
          input_tokens: synthesis.usage.input_tokens,
          output_tokens: synthesis.usage.output_tokens,
          cache_read_input_tokens: synthesis.usage.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: synthesis.usage.cache_creation_input_tokens ?? 0,
        }
      : undefined,
    total_cost_usd: synthesis.total_cost_usd,
    duration_ms: synthesis.duration_ms,
    duration_api_ms: synthesis.duration_api_ms,
    is_error: failed,
    session_id: sessionId,
    modelUsage: synthesis.modelUsage as unknown as SDKResultMessage["modelUsage"],
    // Real Claude Code reports `stop_reason: null` on an error result; the
    // failure is carried by `is_error` / `subtype`, not the stop reason.
    stop_reason: errorMaxTurns ? "max_turns" : failed ? null : "end_turn",
    terminal_reason: null,
    uuid: randomUUID(),
    parent_tool_use_id: null,
  };
  if (failed && state.emitter.apiError !== undefined) {
    result.error = state.emitter.apiError;
  }
  state.queryActive = false;
  state.emitter.errored = false;
  state.emitter.emit(result);
}

/**
 * Emit a `system` / `compact_boundary` message. Real Claude Code emits one of
 * these when the conversation is compacted (`/compact` or auto-compaction); the
 * host (T3 Code) reads it to render the "Context compacted" divider and to
 * settle its compaction wait.
 *
 * We always include `post_tokens` so T3's `compactBoundaryTokenUsageSnapshot`
 * builds a real before→after token summary (`post_tokens` is not in Claude
 * Code's schema, but it's a superset field T3 explicitly reads; harmless for
 * consumers that ignore it).
 */
export function emitCompactBoundary(
  state: TranslatorState,
  sessionId: string,
  opts: { preTokens: number; postTokens?: number; trigger?: "manual" | "auto" },
): void {
  const meta: SDKCompactBoundaryMessage["compact_metadata"] = {
    trigger: opts.trigger ?? "manual",
    pre_tokens: opts.preTokens,
  };
  if (typeof opts.postTokens === "number" && Number.isFinite(opts.postTokens) && opts.postTokens > 0) {
    meta.post_tokens = opts.postTokens;
  }
  const msg: SDKCompactBoundaryMessage = {
    type: "system",
    subtype: "compact_boundary",
    session_id: sessionId,
    uuid: randomUUID(),
    compact_metadata: meta,
  };
  state.emitter.emit(msg);
}

/**
 * Build and emit a `control_request` for a tool call. Returns the
 * generated `request_id`. Pair with a follow-up
 * `control_response` from stdin.
 */
export function emitControlRequest(
  state: TranslatorState,
  toolName: string,
  input: Record<string, unknown>,
  toolCallId: string,
): string {
  const requestId = `perm_${randomUUID().slice(0, 24)}`;
  const msg: SDKControlRequest = {
    type: "control_request",
    request_id: requestId,
    request: {
      subtype: "can_use_tool",
      tool_name: toolName,
      input,
    },
  };
  state.emitter.emit(msg);

  // Pair toolCallId with the request_id so that, if the parent cancels
  // via control_cancel_request, we can return the right key.
  // Stored on emitter via the entry orchestrator's pendingPermissions map.
  void toolCallId; // referenced for future use
  return requestId;
}

/**
 * Build and emit a `control_response` answering an incoming `control_request`.
 *
 * Handles the subtypes the Claude Agent SDK actually sends and that a
 * `claude`-impersonator is expected to answer:
 *   - `initialize`  → account/models/commands/output_styles (what
 *     `q.initializationResult()` awaits)
 *   - `get_usage`   → rate-limit windows (what `usage_EXPERIMENTAL_…()` awaits)
 *   - everything else → a bare `success` with an empty payload, so the SDK
 *     never hangs waiting on a response it won't retry.
 */
export function respondControlRequest(
  state: TranslatorState,
  requestId: string,
  request: { subtype: string; [k: string]: unknown },
): void {
  const response: unknown = buildControlResponsePayload(request);
  const msg: SDKControlResponse = {
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  };
  state.emitter.emit(msg);
}

/**
 * Build the `response` payload for a `control_request`. Pure (no side
 * effects) so it can be unit-tested directly.
 */
export function buildControlResponsePayload(
  request: { subtype: string; [k: string]: unknown },
): unknown {
  switch (request.subtype) {
    case "initialize": {
      const now = Date.now();
      const in5h = Math.floor(now / 1000) + 5 * 3600;
      const in7d = Math.floor(now / 1000) + 7 * 24 * 3600;
      return {
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: ["default", "Explanatory", "Learning"],
        models: [
          {
            value: "claude-sonnet",
            displayName: "Claude Sonnet",
            description: "General-purpose coding model.",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "max"],
            supportsAdaptiveThinking: true,
            supportsFastMode: false,
            supportsAutoMode: false,
          },
        ],
        account: {
          email: null,
          organization: null,
          subscriptionType: "api",
          tokenSource: "apiKey",
          apiKeySource: "user",
          apiProvider: "firstParty",
        },
        pid: process.pid,
        fast_mode_state: "off",
      };
    }
    case "get_usage":
    case "usage": {
      const now = Date.now();
      const in5h = Math.floor(now / 1000) + 5 * 3600;
      const in7d = Math.floor(now / 1000) + 7 * 24 * 3600;
      return {
        session: {},
        subscription_type: "api",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 0, resets_at: in5h },
          seven_day: { utilization: 0, resets_at: in7d },
          model_scoped: [],
        },
        behaviors: null,
      };
    }
    case "set_permission_mode": {
      // Pure response formatting only. entry.ts validates and awaits the
      // extension transition (or stages pre-session configuration) before
      // calling this responder; formatting alone never applies a mode.
      const mode = typeof request.mode === "string" ? request.mode : "default";
      return { mode };
    }
    default:
      // Unknown / unsupported control_request subtypes: empty success so the
      // SDK does not block. The SDK ignores a null response for subtypes it
      // does not expect.
      return {};
  }
}

// Re-export the message/result types so consumers don't have to import
// them piecemeal.
export type {
  Message as PiMessage,
  AssistantMessage as PiAssistantMessage,
} from "@earendil-works/pi-ai";
