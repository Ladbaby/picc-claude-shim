/**
 * Orchestrator for the Claude-shim entry point.
 *
 * Modes:
 *
 *   - `--print <prompt>`: one-shot. Spins up a fresh pi session, prints
 *     the assistant's final text, exits 0. No stream-json I/O.
 *
 *   - `--output-format stream-json --input-format stream-json`: the
 *     hapi integration target. Speaks the Claude Code SDK protocol;
 *     bridges stdin/stdout to a running pi session.
 *
 *   - Default: detect missing JSON flags. Local (TTY) mode is not
 *     supported and produces an explicit error.
 */

import {
  createEventBus,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  getPackageDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type EventBus,
} from "@earendil-works/pi-coding-agent";
import {
  effortToThinkingLevel,
  parseClaudeArgs,
  printClaudeShapedHelp,
  type ClaudePermissionMode,
  type ClaudeShimOptions,
} from "./args.js";
import {
  appendSessionEntry,
  ensureHapiCompatibleSessionFile,
  type SessionFileState,
} from "./session-jsonl.js";
import {
  type PendingPermission,
  type TranslatorState,
  TOOL_PROGRESS_INTERVAL_MS,
  classifyApiError,
  clearRunningTools,
  clearTurnError,
  createTranslatorState,
  emitCompactBoundary,
  emitControlRequest,
  emitResult,
  emitSystemInit,
  emitQueryInit,
  emitToolProgress,
  formatApiErrorMessage,
  handleAgentEvent as translateAgentEvent,
  handleClaudeInput,
  respondControlRequest,
  shouldEmitToolProgress,
  type SDKMessageOut,
} from "./translator.js";
import { fromClaudeToolName } from "./tool-names.js";
import {
  createAskUserQuestionTool,
  type AskAnswers,
  type AskUserQuestionHost,
} from "./ask-user-question.js";
import { createPermissionHost, requestHostTool, type HostDecision } from "./host-tools.js";
import { applyHostMode, applyHostModeIfPresent, PermissionModeSync } from "./permission-mode-sync.js";
import { synthesizeUsageAndCost } from "./cost.js";
import { extractStructuredOutput } from "./structured-output.js";
import { resolveSkillExpansion } from "./skills.js";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getClaudeCodeVersion } from "./version.js";

const PI_VERSION = `${getClaudeCodeVersion()} (Claude Code)`;

function logStartupBanner(opts: ClaudeShimOptions, mode: string): void {
  process.stderr.write(`pi-claude-shim ${PI_VERSION} mode=${mode}\n`);
  if (opts.unrecognized.length > 0) {
    process.stderr.write(
      `pi-claude-shim: ignoring unrecognized flags: ${opts.unrecognized.join(" ")}\n`,
    );
  }
}

/**
 * Decide whether the permission gate is open — i.e. whether the shim emits
 * `control_request` for tool calls and waits for a `control_response`.
 *
 * The Claude Agent SDK drives permissions through an in-process `canUseTool`
 * callback (not `--permission-prompt-tool stdio`), so the gate is open for
 * any permission mode that is *not* `bypassPermissions`. `bypassPermissions`
 * (the SDK's full-access mode, set via `--dangerously-skip-permissions`) skips
 * the round-trip entirely. Exported as a pure function so it can be unit-tested
 * without spinning up a session.
 */
export function computeGateOpen(
  permissionPromptTool: "stdio" | undefined,
  permissionMode: ClaudePermissionMode | undefined,
): boolean {
  return permissionMode !== "bypassPermissions";
}

/**
 * How long the process waits, after the host closes stdin, for an in-flight
 * turn to unwind before giving up and exiting anyway.
 */
export const EXIT_GRACE_MS = 10_000;

/**
 * Signals the shim handles so that a shutdown is *explained* rather than
 * arriving at the host as a bare `exited with code null`.
 *
 * The default disposition of a Node process is to die on these signals
 * immediately, before any output is flushed. A host that spawned the shim then
 * sees `code null` — which is exactly the ambiguity this handler removes: it
 * cannot distinguish "the OS OOM-killed me" from "a supervisor sent SIGTERM"
 * from "the runner aborted the turn".
 *
 * `SIGKILL` is deliberately absent: it cannot be caught, so an OOM kill or a
 * `kill -9` remains invisible from inside the process. Anything this handler
 * reports is therefore a graceful shutdown, not a hard kill.
 *
 * Caveat on Windows: `child.kill('SIGTERM')` is emulated by TerminateProcess,
 * which is not catchable, and Windows has no SIGHUP at all. There the handler
 * still fires for a console Ctrl-C (Node synthesises SIGINT); everything else
 * stays a hard kill. The hosts that reported this bug run Linux, where the
 * normal POSIX path applies.
 */
export const HANDLED_SIGNALS: readonly HandledSignal[] =
  process.platform === "win32"
    ? ["SIGINT"]
    : ["SIGINT", "SIGTERM", "SIGHUP"];
export type HandledSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

/** Standard `128 + n` shell convention for "terminated by signal n". */
export const SIGNAL_NUMBERS: Record<HandledSignal, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGTERM: 15,
};

/**
 * The exit status to report for a signal-terminated session.
 *
 * Mirroring the shell convention (`128 + n`) rather than exiting 0 matters: a
 * host that inspects the code can tell a clean teardown from a killed process,
 * and `143` (SIGTERM) / `129` (SIGHUP) are exactly what real Claude Code exits
 * with (`utils/gracefulShutdown.ts`). SIGINT uses 130 rather than Claude Code's
 * 0 because it is the conventional Ctrl-C status and is more diagnostic here.
 * Exported so the mapping can be unit-tested without raising a real signal.
 */
export function exitCodeForSignal(signal: HandledSignal): number {
  return 128 + SIGNAL_NUMBERS[signal];
}

/**
 * The exit gate: may the process shut down yet?
 *
 * While stdin is open the answer is always "no" — a real Claude Code process
 * lives exactly as long as its stdin does. Once stdin closes we wait for the
 * running turn to settle, but bounded: `agentActive` is cleared by an event
 * from pi, and an event that never arrives must not make the process
 * unkillable (see HANDOFF bug 2b).
 *
 * Exported as a pure function so the gate can be unit-tested without a live
 * model.
 */
export function resolveExitGate(s: {
  stdinClosed: boolean;
  stdinClosedAtMs: number;
  now: number;
  sessionBuilt: boolean;
  agentActive: boolean;
}): boolean {
  if (!s.stdinClosed) return false;
  if (!s.sessionBuilt || !s.agentActive) return true;
  return s.now - s.stdinClosedAtMs >= EXIT_GRACE_MS;
}

/**
 * Whether an `agent_settled` event should also emit the turn's `result`.
 *
 * `agent_settled` fires exactly once per run, and pi's `compact()` aborts any
 * in-flight run — so a `/compact` arriving mid-turn makes that settle event
 * the run's *only* one. It must still clear `agentActive` (the gate depends on
 * it), but it must not emit a result: the `/compact` path owns its own.
 *
 * Exported so the regression test can pin the rule that HANDOFF bug 2b broke.
 */
export function shouldEmitTurnResult(agentActive: boolean, compactInFlight: boolean): boolean {
  return agentActive && !compactInFlight;
}

function resolveCwd(): string {
  return process.env.CLAUDE_SHIM_CWD ?? process.cwd();
}

export async function runClaudeShim(argv: readonly string[]): Promise<number> {
  const opts = parseClaudeArgs(argv);
  if (opts.help) {
    printClaudeShapedHelp();
    return 0;
  }
  if (opts.version) {
    process.stdout.write(PI_VERSION + "\n");
    return 0;
  }

  const isPrint = opts.printMode || opts.printPrompt !== undefined;
  const isStreamJson = opts.outputFormat === "stream-json";
  const isJson = opts.outputFormat === "json";

  // Banner precedence mirrors dispatch: json > stream-json > print. A bare
  // `-p` sets printMode, so json must win when both are present (t3code's
  // `claude -p --output-format json` text-gen path).
  if (isJson) {
    logStartupBanner(opts, "json");
  } else if (isStreamJson) {
    logStartupBanner(opts, "stream-json");
  } else if (isPrint) {
    logStartupBanner(opts, "print");
  } else {
    logStartupBanner(opts, "unsupported");
    process.stderr.write(
      "pi-claude-shim: local (TTY) mode is not supported. Use --print <prompt> or --output-format stream-json --input-format stream-json.\n",
    );
    return 1;
  }

  const cwd = resolveCwd();

  if (isJson) return runJsonMode(opts, cwd);
  if (isPrint) return runPrintMode(opts, cwd);
  return runStreamJson(opts, cwd);
}

// =====================================================================
// --output-format json mode: one-shot single-JSON-object output.
//
// Used by t3code's text generation (`claude -p --output-format json
// --json-schema <schema>`), where the prompt arrives on stdin and stdout
// must be a single JSON document. With `--json-schema`, we emit
// `{"structured_output": <value>}` (Shape A of t3code's parser). Without a
// schema we emit a Claude `result` message for callers that read `result`.
// =====================================================================

/** Read the entire stdin as UTF-8 text. */
async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return "";
  process.stdin.setEncoding("utf8");
  let data = "";
  for await (const chunk of process.stdin) data += chunk as string;
  return data;
}

async function runJsonMode(opts: ClaudeShimOptions, cwd: string): Promise<number> {
  // Prompt: inline `--print` value if present, otherwise read stdin
  // (t3code's text-gen sends the prompt on stdin with a bare `-p`).
  const prompt = (opts.printPrompt ?? (await readStdinText())).trim();

  if (prompt.length === 0) {
    process.stderr.write("pi-claude-shim: empty prompt for --output-format json\n");
    return 1;
  }

  const wireSessionId = opts.sessionId ?? randomUUID();
  const buildResult = await buildPiSession(opts, cwd, "builtin", wireSessionId);
  if (!buildResult.ok) return writeBuildError(buildResult.error);

  const { session } = buildResult.value;
  let finalText = "";
  /** Provider failure text, if the run died on an API error (see bug 1). */
  let apiError: string | undefined;
  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      finalText += event.assistantMessageEvent.delta;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const message = event.message as {
        stopReason?: string;
        errorMessage?: string;
      };
      if (message.stopReason === "error") apiError = message.errorMessage ?? "unknown error";
    }
  });

  let exitCode = 0;
  try {
    await session.prompt(prompt);
    await waitForAgentSettle(session);
  } catch (e) {
    process.stderr.write(`pi-claude-shim: session failed: ${(e as Error).message}\n`);
    apiError ??= (e as Error).message;
    exitCode = 1;
  }

  // A provider failure must not be reported as a successful empty answer:
  // t3code reads `is_error` to decide whether to retry the text generation.
  if (apiError !== undefined) exitCode = 1;

  const sessionId = session.sessionId;
  const startedAtMs = Date.now();

  if (opts.jsonSchema !== undefined) {
    if (apiError !== undefined) {
      // With a schema, callers only read `structured_output`, so a silent
      // fallback would look like a valid (empty) answer. Emit an error result
      // instead and let the non-zero exit code carry the failure.
      process.stdout.write(
        JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          error: classifyApiError(apiError),
          result: formatApiErrorMessage(apiError),
          session_id: sessionId,
          num_turns: 1,
          duration_ms: Date.now() - startedAtMs,
        }) + "\n",
      );
    } else {
      const structured = extractStructuredOutput(finalText, opts.jsonSchema);
      process.stdout.write(JSON.stringify({ structured_output: structured }) + "\n");
    }
  } else {
    // Plain json: a single Claude `result` message (the shape the CLI's
    // non-streaming `--output-format json` produces).
    const result = {
      type: "result",
      subtype: exitCode !== 0 ? "error_during_execution" : "success",
      result: apiError !== undefined ? formatApiErrorMessage(apiError) : finalText,
      session_id: sessionId,
      num_turns: 1,
      is_error: exitCode !== 0,
      ...(apiError !== undefined ? { error: classifyApiError(apiError) } : {}),
      duration_ms: Date.now() - startedAtMs,
    };
    process.stdout.write(JSON.stringify(result) + "\n");
  }

  session.dispose();
  return exitCode;
}

// =====================================================================
// --print <prompt> mode: one-shot text output
// =====================================================================

async function runPrintMode(opts: ClaudeShimOptions, cwd: string): Promise<number> {
  const wireSessionId = opts.sessionId ?? randomUUID();
  const buildResult = await buildPiSession(opts, cwd, undefined, wireSessionId);
  if (!buildResult.ok) return writeBuildError(buildResult.error);

  const { session } = buildResult.value;
  let finalText = "";
  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      finalText += event.assistantMessageEvent.delta;
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });
  // Bare `-p` (no inline value) delivers the prompt on stdin.
  const prompt = opts.printPrompt ?? (await readStdinText());
  await session.prompt(prompt.trim());
  await waitForAgentSettle(session);
  process.stdout.write("\n");
  session.dispose();
  void finalText;
  return 0;
}

// =====================================================================
// stream-json mode: bidirectional NDJSON with pi
// =====================================================================

/**
 * Recognize a host-side `/compact` invocation. T3 Code sends the slash
 * command as a plain user message (exactly the text `/compact`, or
 * `/compact <custom instructions>`), mirroring how real Claude Code's host
 * SDK delivers it. Returns `null` when the message is NOT a compact command
 * (so it is forwarded to pi as an ordinary prompt), otherwise the trimmed
 * custom instructions (or `undefined` for a bare `/compact`).
 */
export function parseCompactCommand(text: string): string | undefined | null {
  const trimmed = text.trim();
  if (trimmed === "/compact") return undefined;
  if (trimmed.startsWith("/compact ")) {
    const rest = trimmed.slice("/compact ".length).trim();
    return rest.length > 0 ? rest : undefined;
  }
  return null;
}

async function runStreamJson(opts: ClaudeShimOptions, cwd: string): Promise<number> {
  // The wire-level session id. Precedence:
  //   1. `opts.resume` — on resume the host re-sends the previous wire id and
  //      (with no `--session-id`), so the wire id MUST stay equal to the id of
  //      the on-disk pi session we're about to open. Otherwise the resume
  //      reports a fresh id and the *next* resume misses.
  //   2. `opts.sessionId` — the host asked for a specific id (fresh session).
  //   3. mint one. We no longer depend on the (lazily-built) pi session's own
  //      id for the wire — that lets us emit `system/init` immediately without
  //      waiting ~30s for the pi runtime. The pi session is created with this
  //      exact id (see buildPiSession) so resume lookups match.
  const wireSessionId = opts.resume ?? opts.sessionId ?? randomUUID();

  // Model name surfaced in `system/init` before the session exists. Per
  // assistant messages carry their real `model` from the pi event, so this
  // only needs to be plausible at init time.
  const initModelId = opts.model ?? "claude-sonnet";

  // Mode controls update the live extension without reloading it. Before the
  // first prompt, they only stage configuration so capability probes stay cheap.
  const modeSync = new PermissionModeSync(opts.permissionMode ?? "default");
  const modeLifetime = new AbortController();
  const gateOpen = () => computeGateOpen(opts.permissionPromptTool, modeSync.mode);
  // A host only owns permission prompts when it asked for the stdio prompt
  // protocol. Without that flag there is nobody to answer a `can_use_tool`
  // request, so the extension must keep failing closed instead of delegating
  // into a round-trip that would hang forever.
  const hasPermissionHost = opts.permissionPromptTool === "stdio";
  // Claude Code's --allowedTools is a pre-approval rule list. Keep this
  // separate from pi's active-tool selection, which is handled when the
  // session is constructed below.
  const allowedToolNames = new Set(
    opts.allowedTools
      .map((name) => fromClaudeToolName(name) ?? name)
      .filter((name) => name.length > 0)
      .map((name) => name.toLowerCase()),
  );

  // 2. Translator state (stdout emitter + buffers). Eager — needed to emit
  //    init and to answer control_requests as they arrive.
  const state: TranslatorState = createTranslatorState({
    cwd,
    modelId: initModelId,
    toolsAvailable: () => [],
    slashCommandsAvailable: () => [],
    permissionMode: opts.permissionMode ?? "default",
    includePartialMessages: opts.includePartialMessages ?? false,
  });

  // 3. Emit system/init NOW. This is the single most latency-sensitive
  //    message: T3 Code's capabilities probe awaits `initializationResult()`
  //    with a 25s budget and never sends a prompt. Building the pi session
  //    takes ~30s, so it MUST be deferred (below) or the probe times out.
  emitSystemInit(state, wireSessionId, {
    cwd,
    modelId: initModelId,
    toolsAvailable: () => [],
    slashCommandsAvailable: () => [],
    permissionMode: opts.permissionMode ?? "default",
  });

  // 4. Lazy pi session. Built only when a user message actually arrives.
  let session: AgentSession | null = null;
  let sessionModelId = initModelId;
  let sessionFile: SessionFileState | null = null;
  let sessionStartMs = 0;
  let sessionBuilt = false;
  /**
   * True while a pi agent run (turn) is in flight — between `agent_start`
   * and final `agent_settled` (after compaction/retries). Used as the exit
   * gate so teardown waits for the running operation to settle.
   */
  let agentActive = false;
  /** Counts per-turn `result` messages emitted; a zero means no completed run. */
  let turnResultsEmitted = 0;
  let buildPromise: Promise<void> | null = null;
  /**
   * Set when the turn failed and the failure must surface as
   * `result.is_error`. Two sources: a failed `prompt()` (below) and any
   * provider error the translator classified (`state.emitter.errored`).
   */
  let runErrored = false;
  let firstMessage = true;
  /**
   * True while a `/compact` is running. A compact is not a prompt: it must not
   * be appended to the session transcript as a user turn (that would defeat
   * the compaction), and two compacts can't run at once (pi's `compact()`
   * aborts any in-flight run first, so a second call would interrupt the
   * first).
   */
  let compactInFlight = false;

  const pending = new Map<string, PendingPermission>();
  let cancellationPromise: Promise<void> | null = null;
  let cancellationRequested = false;

  /**
   * Stop the parent turn when the host interrupts it or tears down stdin.
   * Aborting the parent session propagates its current tool AbortSignal to a
   * foreground Agent subagent; session shutdown below aborts background agents.
   */
  const cancelActiveRun = (): Promise<void> => {
    cancellationRequested = true;
    if (cancellationPromise) return cancellationPromise;
    for (const pendingPermission of pending.values()) {
      pendingPermission.resolve({ behavior: "deny", message: "cancelled by client" });
    }
    pending.clear();
    // Abandoned tool calls will never settle, so they must stop pinging: a
    // `tool_progress` heartbeat for a call the host has already given up on
    // keeps its card looking alive forever.
    clearRunningTools(state);
    cancellationPromise = session?.abort().catch((error: unknown) => {
      process.stderr.write(`pi-claude-shim: abort failed: ${String(error)}\n`);
    }) ?? Promise.resolve();
    return cancellationPromise;
  };

  const permissionAsk = async (
    toolName: string,
    input: Record<string, unknown>,
    toolCallId: string,
  ): Promise<
    | { behavior: "allow"; updatedInput?: Record<string, unknown> }
    | { behavior: "deny"; message: string }
  > => {
    // Claude Code treats --allowedTools as pre-approved permission rules,
    // not as an activation allow-list. Match it before going to the host's
    // canUseTool callback. Full command-pattern matching is intentionally
    // deferred; exact tool-name rules are the safe common denominator and
    // cover hapi's MCP title tool plus normal SDK use.
    if (allowedToolNames.has(toolName.toLowerCase())) return { behavior: "allow" };
    if (!gateOpen()) return { behavior: "allow" };
    const requestId = emitControlRequest(state, toolName, input, toolCallId);
    return new Promise((resolve) => {
      pending.set(requestId, {
        requestId,
        toolName,
        toolCallId,
        input,
        resolve: (result) => {
          resolve(result);
          pending.delete(requestId);
        },
      });
    });
  };

  // Subscribe the (just-built) session to pi events and translate them.
  const wireSessionEvents = (s: AgentSession): void => {
    // Emit a Claude result only at final agent_settled, after all model
    // turns, queued follow-ups, and compaction/retries. Usage is synthesized
    // from pi's cumulative session stats.
    const emitTurnResult = (): void => {
      const stats =
        typeof s.getSessionStats === "function" ? s.getSessionStats() : undefined;
      const synthesis = synthesizeUsageAndCost(stats, sessionStartMs, sessionModelId);
      // A provider failure the translator classified (exhausted retries, or an
      // error-stop assistant message) must reach `result.is_error` even if the
      // prompt promise resolved normally.
      emitResult(state, synthesis, wireSessionId, runErrored, false);
      turnResultsEmitted += 1;
    };

    s.subscribe((event: AgentSessionEvent) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "error") {
        runErrored = true;
      }
      if (event.type === "agent_start") {
        sessionModelId = describeModelId(s);
      }
      translateAgentEvent(state, event, {
        cwd,
        modelId: sessionModelId,
        toolsAvailable: () => listActiveToolsLowercase(s),
        slashCommandsAvailable: () => [],
        permissionMode: modeSync.mode,
      }, gateOpen() ? permissionAsk : undefined);

      if (event.type === "agent_start") {
        agentActive = true;
        return;
      }
      if (event.type === "compaction_end") {
        // Pi can recover an overflow (the provider may have returned HTTP 400)
        // by compacting and continuing the same prompt. Surface that boundary
        // immediately, but never synthesize a Claude `result` for it: T3 Code
        // treats a result as the terminal state of its active turn.
        if (
          event.reason !== "manual" &&
          !event.aborted &&
          event.result !== undefined
        ) {
          emitCompactBoundary(state, wireSessionId, {
            trigger: "auto",
            preTokens: event.result.tokensBefore,
            postTokens: event.result.estimatedTokensAfter,
          });
        }
        return;
      }
      if (event.type === "agent_end") {
        // Do not end the wire turn here. `agent_end` occurs before pi performs
        // overflow recovery, so an HTTP 400 can be followed by automatic
        // compaction and a continuation. `agent_settled` is pi's definitive
        // signal that the prompt and every compact/retry have finished.
        //
        // A host-side `/compact` explicitly owns its result, so we do not emit
        // one here — but the run is over either way (see agent_settled).
        if (sessionFile) {
          appendSessionEntry(sessionFile, {
            kind: "system",
            message: { role: "system", content: "agent_end" },
            sessionId: s.sessionId,
            cwd,
          });
        }
        return;
      }
      if (event.type === "agent_settled") {
        // Clear unconditionally. `agent_settled` fires exactly once per run,
        // and pi's `compact()` aborts any in-flight run — so a `/compact`
        // arriving mid-turn makes this the *only* settle event for that turn.
        // Guarding it on `!compactInFlight` swallowed that event and left
        // `agentActive` true forever, which wedged the exit gate (§2b). The
        // `/compact` path emits its own result, so skipping `emitTurnResult`
        // is still correct — only the flag must always be cleared.
        const emit = shouldEmitTurnResult(agentActive, compactInFlight);
        agentActive = false;
        if (emit) emitTurnResult();
        return;
      }
      if (event.type === "message_end" && sessionFile) {
        const message = event.message;
        appendSessionEntry(sessionFile, {
          kind: message.role === "user" ? "user" : message.role === "assistant" ? "assistant" : "system",
          message: {
            role: message.role,
            content: (message as { content?: unknown }).content,
          },
          sessionId: s.sessionId,
          cwd,
        });
      }
    });
  };

  // Build the pi session exactly once; concurrent user messages share it.
  const ensureSession = (): Promise<void> => {
    if (!buildPromise) {
      buildPromise = (async () => {
        const buildResult = await buildPiSession(opts, cwd, undefined, wireSessionId, {
          request: async (toolCallId, input, signal) => {
            // Question answers are never pre-approved by --allowedTools or bypass.
            const decision = await requestHostTool(state, pending, "AskUserQuestion", toolCallId, input, signal);
            if (decision.behavior === "deny") return { declineMessage: decision.message };
            const answers = decision.updatedInput?.answers;
            if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
              return { declineMessage: "No answers were provided." };
            }
            return { answers: answers as AskAnswers };
          },
        }, (toolName, toolCallId, input, signal) =>
          requestHostTool(state, pending, toolName, toolCallId, input, signal),
        // The host permission channel: pi extensions (picc-permission-modes)
        // delegate "ask" decisions here when the session has no UI. Emits a
        // real `can_use_tool` control_request so a host that owns permissions
        // (hapi's canCallTool emulating Yolo/acceptEdits) can answer it.
        hasPermissionHost ? createPermissionHost(state, pending) : undefined);
        if (!buildResult.ok) throw new Error(buildResult.error);
        const s = buildResult.value.session;
        session = s;
        sessionModelId = describeModelId(s);
        sessionStartMs = Date.now();
        sessionFile = ensureHapiCompatibleSessionFile({
          cwd,
          sessionId: s.sessionId,
          modelId: sessionModelId,
        });
        wireSessionEvents(s);
        await modeSync.attach((mode) => buildResult.value.setPermissionMode(mode, modeLifetime.signal));
        sessionBuilt = true;
        process.stderr.write(
          `pi-claude-shim: pi session ready with tools: ${listActiveToolsLowercase(s).join(", ") || "(none)"}\n`,
        );
      })();
    }
    return buildPromise;
  };

  // 4b. Handle a host-side `/compact`. T3 Code (and real Claude Code's host
  //     SDK) deliver `/compact` as a plain user message; real Claude Code's
  //     harness intercepts it, runs a real compaction, and emits a
  //     `compact_boundary` system message plus a terminal `result`. pi does
  //     NOT know about `/compact` — fed as a prompt it just gets answered as
  //     prose and no compaction happens. So we intercept it here and drive
  //     pi's own `session.compact()`, then emit the same messages the host
  //     expects to settle the compaction.
  const handleCompactCommand = async (customInstructions: string | undefined, modeBarrier: Promise<void>): Promise<void> => {
    if (compactInFlight) return; // a compact already running; drop the duplicate
    try {
      await modeBarrier;
      await ensureSession();
      await modeSync.barrier();
      if (!session) return;
      compactInFlight = true; // guard the agent_end handler against the abort() inside compact()
      // A compaction is its own turn: a failure latched by the interrupted
      // run must not turn a successful compaction's result into an error.
      clearTurnError(state);
      sessionModelId = describeModelId(session);
      emitQueryInit(state, wireSessionId, {
        cwd,
        modelId: sessionModelId,
        toolsAvailable: () => listActiveToolsLowercase(session!),
        slashCommandsAvailable: () => [],
        permissionMode: modeSync.mode,
      });
      try {
        const result = await session.compact(customInstructions);
        // The `compact_boundary` is what T3 reads to (a) render the "Context
        // compacted" divider and (b) settle its compaction wait. `pre_tokens`
        // comes from pi; `post_tokens` (estimatedTokensAfter) is a shim-added
        // field T3 uses for the before→after token summary.
        emitCompactBoundary(state, wireSessionId, {
          trigger: "manual",
          preTokens: result.tokensBefore,
          postTokens: result.estimatedTokensAfter,
        });
        // A terminal `result` so the `/compact` turn completes in the host
        // (Claude Code always ends a submitMessage with one, even when it
        // didn't call the model for the main conversation). No assistant text.
        state.emitter.lastFlushedText = "";
        const stats =
          typeof session.getSessionStats === "function" ? session.getSessionStats() : undefined;
        const synthesis = synthesizeUsageAndCost(stats, sessionStartMs, sessionModelId);
        emitResult(state, synthesis, wireSessionId, false, false);
        turnResultsEmitted += 1;
      } catch (e) {
        // "Nothing to compact (session too small)" / "Already compacted" /
        // LLM error. Emit an error result so the turn isn't silently dropped.
        const stats =
          typeof session.getSessionStats === "function" ? session.getSessionStats() : undefined;
        const synthesis = synthesizeUsageAndCost(stats, sessionStartMs, sessionModelId);
        emitResult(state, synthesis, wireSessionId, true, false);
        turnResultsEmitted += 1;
        process.stderr.write(`pi-claude-shim: compact failed: ${(e as Error).message}\n`);
      } finally {
        compactInFlight = false;
      }
    } catch (e) {
      compactInFlight = false;
      process.stderr.write(`pi-claude-shim: compact setup failed: ${(e as Error).message}\n`);
    }
  };

  /**
   * Expand a `/<skill>` turn into the prompt Claude Code would send, or `null`
   * when `text` is not an invocation of a discovered claude skill.
   *
   * Real Claude Code intercepts a leading `/name` and expands it from the
   * SKILL.md body (Base-directory prefix + argument substitution). T3 rewrites
   * a `$skill` mention into exactly that text and sends it as an ordinary turn;
   * without this, pi would answer `/skill …` as prose. Only the LAST text block
   * can be a skill invocation (earlier `/…` are prose), and leading whitespace
   * is not an invocation — mirroring both Claude Code and T3's dispatch.
   */
  const expandSkillTurn = async (text: string): Promise<string | null> => {
    const lastBlock = text.split("\n\n").pop()?.trim() ?? text;
    if (!lastBlock.startsWith("/")) return null;
    const firstLine = lastBlock.split("\n", 1)[0];
    if (!firstLine.startsWith("/")) return null;
    const space = firstLine.indexOf(" ");
    const name = space === -1 ? firstLine.slice(1) : firstLine.slice(1, space);
    const args = space === -1 ? "" : firstLine.slice(space + 1);
    if (!name) return null;
    // Never treat the built-in control command as a skill.
    if (name === "compact") return null;
    return (await resolveSkillExpansion(cwd, name, args, session?.sessionId ?? "")) ?? null;
  };

  // 5. Read NDJSON from stdin.
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (line.trim().length === 0) return;
    try {
      handleClaudeInput(line, {
        pendingPermissions: pending,
        respondControlRequest: (requestId: string, request: { subtype: string; [k: string]: unknown }) => {
          if (request.subtype === "set_permission_mode") {
            void modeSync.setMode(request.mode).then(() => {
              respondControlRequest(state, requestId, request);
            }, (error: unknown) => state.emitter.emit({
              type: "control_response",
              response: { subtype: "error", request_id: requestId, error: String(error) },
            }));
            return;
          }
          try {
            respondControlRequest(state, requestId, request);
          } catch (e) {
            process.stderr.write(
              `pi-claude-shim: control_request ${request.subtype} failed: ${(e as Error).message}\n`,
            );
          }
        },
        onInterrupt: () => {
          void cancelActiveRun();
        },
        onUserMessage: (text: string) => {
          const modeBarrier = modeSync.barrier();
          // A later user turn after an interrupt is a fresh run.
          cancellationRequested = false;
          cancellationPromise = null;
          clearTurnError(state);
          // Host-side `/compact`: run a real pi compaction and emit the
          // compact_boundary + result the host settles on — do NOT forward it
          // to pi as a prompt (that would be answered as prose, not compact).
          const compactInstructions = parseCompactCommand(text);
          if (compactInstructions !== null) {
            void handleCompactCommand(compactInstructions, modeBarrier);
            return;
          }
          // Kick off the (one-time) pi session build, then prompt. The probe
          // never reaches here, so this ~30s cost is paid only for real runs.
          void (async () => {
            try {
              await modeBarrier;
              await ensureSession();
              await modeSync.barrier();
              if (!session || !sessionFile || cancellationRequested) return;
              // A `/<skill>` turn is expanded into the prompt Claude Code would
              // have sent (SKILL.md body + args). The transcript still records
              // the raw `text` the user typed — Claude Code does the same.
              const promptText = (await expandSkillTurn(text)) ?? text;
              appendSessionEntry(sessionFile, {
                kind: "user",
                message: { role: "user", content: text },
                sessionId: session.sessionId,
                cwd,
              });
              const streamBehavior = firstMessage ? undefined : ("followUp" as const);
              firstMessage = false;
              await session.prompt(promptText, streamBehavior ? { streamingBehavior: streamBehavior } : {});
            } catch (e) {
              runErrored = true;
              // A failed prompt may never fire `agent_end`; close the run and
              // emit an error result so the turn isn't silently dropped.
              agentActive = false;
              const stats =
                session && typeof session.getSessionStats === "function"
                  ? session.getSessionStats()
                  : undefined;
              const synthesis = synthesizeUsageAndCost(stats, sessionStartMs, sessionModelId);
              emitResult(state, synthesis, wireSessionId, true, false);
              turnResultsEmitted += 1; // count it so the trailing result isn't duplicated
              process.stderr.write(`pi-claude-shim: session failed: ${(e as Error).message}\n`);
            }
          })();
        },
      });
    } catch (e) {
      process.stderr.write(`pi-claude-shim: stdin handler error: ${(e as Error).message}\n`);
    }
  });

  // 5b. Liveness pings for long-running tools. Real Claude Code emits
  //     `tool_progress` every 30 s — but ONLY for remote/container runs, and
  //     hosts built before that message type existed render it as raw JSON in
  //     the chat (see `shouldEmitToolProgress`). So the timer is installed only
  //     when the host advertised the capability via env, exactly like the real
  //     CLI; otherwise it is never created at all.
  const toolProgressTimer = shouldEmitToolProgress()
    ? setInterval(() => {
        emitToolProgress(state);
      }, TOOL_PROGRESS_INTERVAL_MS)
    : undefined;
  toolProgressTimer?.unref?.();

  let stdinClosed = false;
  let stdinClosedAtMs = 0;
  rl.on("close", () => {
    stdinClosed = true;
    stdinClosedAtMs = Date.now();
    modeSync.close();
    modeLifetime.abort();
    void cancelActiveRun();
  });

  /**
   * Signal-terminated shutdown state. Set once the first handled signal
   * arrives; the exit gate then stops waiting for the agent and the final
   * `result` reports an error, so the host settles the turn instead of leaving
   * it spinning.
   */
  let receivedSignal: HandledSignal | undefined;

  // A host killing the shim used to surface as `exited with code null` with no
  // diagnostic: Node's default disposition runs no code, so nothing was
  // flushed and nothing was logged. Handle the graceful signals, explain the
  // death on stderr, and let the normal teardown below run.
  //
  // Registering a listener also *suppresses* Node's default termination, so a
  // teardown that wedges would leave a process only SIGKILL could stop. A
  // repeat signal therefore escalates to an immediate exit — the second Ctrl-C
  // or supervisor retry must always work.
  const onSignal = (signal: HandledSignal): void => {
    if (receivedSignal !== undefined) {
      process.stderr.write(
        `pi-claude-shim: received ${signal} again; forcing exit ${exitCodeForSignal(signal)}\n`,
      );
      process.exit(exitCodeForSignal(signal));
    }
    receivedSignal = signal;
    process.stderr.write(
      `pi-claude-shim: received ${signal}; aborting the run and shutting down\n`,
    );
    // Unblock the exit gate, then abort so pi releases the in-flight tool. The
    // grace clock starts now, not at zero: the abort needs a moment to unwind,
    // and resolving the gate instantly would dispose the session underneath a
    // still-running `abort()`.
    stdinClosed = true;
    stdinClosedAtMs = Date.now();
    modeSync.close();
    modeLifetime.abort();
    void cancelActiveRun();
    // Close stdin so the orchestrator's teardown path runs exactly once.
    rl.close();
  };
  const signalHandlers = HANDLED_SIGNALS.map((signal) => {
    const handler = (): void => onSignal(signal);
    process.on(signal, handler);
    return { signal, handler };
  });

  // 6. Keep the process alive until T3 closes stdin AND no turn is running.
  //    There is deliberately NO arbitrary lifetime cap while stdin is open: a
  //    real Claude Code process lives as long as its stdin is open, and a
  //    single turn can run far past 90s when it drives background subagents.
  //    T3 tears the session down by closing stdin.
  //
  //    Once stdin IS closed we still wait for the turn to unwind, but only
  //    within a bounded grace period. `agentActive` is cleared by an event
  //    from pi; if that event is ever missed (a lost `agent_settled`, a
  //    wedged abort) an unbounded wait turns "the host closed stdin" into a
  //    process that can only be SIGKILLed.
  await new Promise<void>((resolve) => {
    const interval = setInterval(() => {
      if (resolveExitGate({ stdinClosed, stdinClosedAtMs, now: Date.now(), sessionBuilt, agentActive })) {
        clearInterval(interval);
        resolve();
      }
    }, 25);
    // Resolve immediately if stdin is already closed and nothing to do.
    if (resolveExitGate({ stdinClosed, stdinClosedAtMs, now: Date.now(), sessionBuilt, agentActive })) {
      clearInterval(interval);
      resolve();
    }
  });

  // 7. Final `result`. Every completed turn already emitted its own result
  //    (step 4), so only fill the gap: a probe (session never built), a run that
  //    reached stdin-close without a completed `agent_end`, or a signalled
  //    shutdown whose turn never produced one.
  const sRef = session as AgentSession | null;
  const stats =
    sRef && typeof sRef.getSessionStats === "function"
      ? sRef.getSessionStats()
      : undefined;
  if (turnResultsEmitted === 0) {
    const synthesis = synthesizeUsageAndCost(stats, state.emitter.startedAtMs, sessionModelId);
    // A signal-killed run did not finish: report `is_error` so the host settles
    // the turn instead of waiting on a result that will never describe success.
    emitResult(state, synthesis, wireSessionId, runErrored || receivedSignal !== undefined, false);
  }

  // 8. Cleanup. Tell extensions the session is ending before disposal so
  // picc-subagents can abort background/queued agents via session_shutdown.
  if (toolProgressTimer !== undefined) clearInterval(toolProgressTimer);
  // Drop the signal listeners: from here the normal teardown owns the exit, and
  // a late signal must not re-enter it.
  for (const { signal, handler } of signalHandlers) {
    process.removeListener(signal, handler);
  }
  rl.close();
  if (sRef) {
    try {
      await sRef.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
    } catch {
      // Best effort: session disposal still releases the parent operation.
    }
    sRef.dispose();
  }
  void state;
  if (receivedSignal !== undefined) {
    process.stderr.write(
      `pi-claude-shim: exiting ${exitCodeForSignal(receivedSignal)} after ${receivedSignal}\n`,
    );
    return exitCodeForSignal(receivedSignal);
  }
  return 0;
}

function writeBuildError(msg: string): number {
  process.stderr.write(`pi-claude-shim: ${msg}\n`);
  return 1;
}

async function waitForAgentSettle(session: AgentSession): Promise<void> {
  let safety = 0;
  while (session.isStreaming) {
    await new Promise((r) => setTimeout(r, 25));
    safety += 1;
    if (safety > 60_000_000 / 25) break; // ~1 minute cap
  }
}

// =====================================================================
// Pi session construction
// =====================================================================

/**
 * Claude Code's default request timeout: `API_TIMEOUT_MS` in
 * `services/api/client.ts`, 10 minutes.
 */
export const DEFAULT_API_TIMEOUT_MS = 600_000;

/**
 * How long Node may spend on one address-family connect attempt before trying
 * the next. Node's default is 250 ms, which is short enough to abort valid
 * connection attempts on high-latency routes (pi 1.4 raises it to 2 s in its
 * own HTTP dispatcher for exactly this reason).
 */
export const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;

/**
 * Resolve the provider request timeout the shim should use.
 *
 * Claude Code honours `API_TIMEOUT_MS` and otherwise waits 10 minutes. pi's
 * default is 5 minutes (`httpIdleTimeoutMs`), so a slow provider response can
 * time out under the shim while the real CLI would still be waiting — and the
 * user sees `API Error: Request timed out.` plus pi's retry churn. Honouring
 * the same env var closes the gap and gives users the same knob.
 */
export function resolveApiTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.API_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_API_TIMEOUT_MS;
}

interface PiHttpDispatcher {
  applyHttpProxySettings?: (proxy: string | undefined) => void;
  configureHttpDispatcher?: (timeoutMs?: number) => void;
}

/**
 * Load pi's HTTP-dispatcher helpers from pi's own install.
 *
 * pi's `exports` map does not expose `dist/core/*`, so the module is imported
 * by absolute file URL built from `getPackageDir()` rather than by specifier.
 * Any failure yields `{}` — a pi build without the module must not stop the
 * shim from running.
 */
async function loadPiHttpDispatcher(): Promise<PiHttpDispatcher> {
  try {
    const url = pathToFileURL(
      join(getPackageDir(), "dist", "core", "http-dispatcher.js"),
    ).href;
    const mod = (await import(url)) as PiHttpDispatcher;
    return mod;
  } catch {
    return {};
  }
}

/**
 * Configure pi's HTTP stack the way pi's own entrypoints do.
 *
 * pi's `main.js` / `rpc-entry.js` call `applyHttpProxySettings()` and
 * `configureHttpDispatcher()` at startup, installing an undici
 * `EnvHttpProxyAgent` as the global dispatcher (honouring `HTTP_PROXY` /
 * `HTTPS_PROXY` / `NO_PROXY`) with `bodyTimeout`/`headersTimeout` bound to the
 * idle timeout, and — on pi ≥ 1.4 — a 2 s
 * `autoSelectFamilyAttemptTimeout` instead of Node's 250 ms default. This shim
 * imports pi as a library in its own process, so none of that runs: every
 * provider request went out through Node's bare global fetch, proxies ignored
 * and Node's aggressive per-address connect timeout in force.
 */
export async function configurePiHttpStack(
  pi: PiHttpDispatcher,
  httpProxy: string | undefined,
  timeoutMs: number,
): Promise<void> {
  try {
    pi.applyHttpProxySettings?.(httpProxy);
    pi.configureHttpDispatcher?.(timeoutMs);
  } catch (e) {
    process.stderr.write(
      `pi-claude-shim: could not configure the HTTP dispatcher: ${(e as Error).message}\n`,
    );
  }
  // pi < 1.4 does not pass `autoSelectFamilyAttemptTimeout` to undici, so
  // Node's 250 ms per-address connect budget is still in force there: on a
  // dual-stack host where one family black-holes, a connection attempt can
  // die before the other address is even tried, surfacing as
  // `API Error: Request timed out.`. Raising Node's own default fixes it for
  // every dispatcher, including the one just installed.
  try {
    setDefaultAutoSelectFamilyAttemptTimeout(AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS);
  } catch {
    // Older Node without the setter — the dispatcher's own option still applies.
  }
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

interface SessionRuntime {
  session: AgentSession;
  setPermissionMode: (mode: ClaudePermissionMode, signal: AbortSignal) => Promise<void>;
}

async function buildPiSession(
  opts: ClaudeShimOptions,
  cwd: string,
  noTools: "all" | "builtin" | undefined,
  wireSessionId: string,
  askHost?: AskUserQuestionHost,
  planHost?: (
    toolName: string, toolCallId: string, input: Record<string, unknown>, signal?: AbortSignal,
  ) => Promise<HostDecision>,
  permissionHost?: (
    toolName: string, toolCallId: string | undefined, input: Record<string, unknown>, signal?: AbortSignal,
  ) => Promise<HostDecision>,
): Promise<Result<SessionRuntime>> {
  const agentDir = getAgentDir();
  let settingsManager;
  try {
    // Keep SettingsManager and DefaultResourceLoader on the same explicit
    // agent directory. Calling `SettingsManager.create(cwd)` alone lets it
    // derive a different global-config root from the spawned host's env,
    // which leaves packages/extensions (and therefore registered tools) out
    // of a headless shim session.
    settingsManager = SettingsManager.create(cwd, agentDir);
  } catch (e) {
    return {
      ok: false,
      error: `failed to load settings: ${(e as Error).message}`,
    };
  }

  // Request timeout parity with Claude Code. pi's default is 5 minutes and it
  // reads the timeout from settings at stream time, so overriding here covers
  // both the per-request SDK timeout and pi's own idle timeout. Only the
  // timeout keys are overridden: a user's own `retry.maxRetries` /
  // `retry.baseDelayMs` / `retry.provider.maxRetries` stay in force.
  const apiTimeoutMs = resolveApiTimeoutMs();
  try {
    const existingRetry = settingsManager.getProviderRetrySettings();
    settingsManager.applyOverrides({
      httpIdleTimeoutMs: apiTimeoutMs,
      retry: {
        ...settingsManager.getRetrySettings(),
        provider: { ...existingRetry, timeoutMs: apiTimeoutMs },
      },
    });
  } catch (e) {
    process.stderr.write(
      `pi-claude-shim: could not apply timeout overrides: ${(e as Error).message}\n`,
    );
  }
  // pi's entrypoints install the proxy-aware undici dispatcher; a library
  // embed does not, so do it here (see `configurePiHttpStack`).
  await configurePiHttpStack(
    await loadPiHttpDispatcher(),
    settingsManager.getGlobalSettings().httpProxy,
    apiTimeoutMs,
  );

  const eventBus = createEventBus();
  if (planHost) {
    // In-process contract shared with picc-permission-modes/headlessPlanHost.ts.
    eventBus.on("picc:plan-host:request", (data) => {
      const request = data as {
        toolName: "EnterPlanMode" | "ExitPlanMode";
        toolCallId: string;
        input: Record<string, unknown>;
        signal?: AbortSignal;
        handled: boolean;
        respond: (decision: HostDecision) => void;
      };
      request.handled = true;
      void planHost(request.toolName, request.toolCallId, request.input, request.signal)
        .then(request.respond, (error: unknown) => request.respond({ behavior: "deny", message: String(error) }));
    });
  }
  if (permissionHost) {
    // Same in-process contract for ordinary tool calls. The extension emits
    // this when a headless session would otherwise auto-deny an "ask"
    // decision; the host answers via its `can_use_tool` channel (hapi's
    // canCallTool, or the SDK's canUseTool callback).
    eventBus.on("picc:permission-host:ask", (data) => {
      const request = data as {
        toolName: string;
        toolCallId?: string;
        input: Record<string, unknown>;
        signal?: AbortSignal;
        handled: boolean;
        respond: (decision: HostDecision) => void;
      };
      request.handled = true;
      void permissionHost(request.toolName, request.toolCallId, request.input, request.signal)
        .then(request.respond, (error: unknown) => request.respond({ behavior: "deny", message: String(error) }));
    });
  }
  const loaderOptions: ConstructorParameters<typeof DefaultResourceLoader>[0] = {
    cwd,
    agentDir,
    settingsManager,
    eventBus,
  };
  if (opts.systemPrompt !== undefined) {
    const sp = opts.systemPrompt;
    loaderOptions.systemPromptOverride = () => sp;
  }
  if (opts.appendSystemPrompt !== undefined) {
    const ap = opts.appendSystemPrompt;
    loaderOptions.appendSystemPromptOverride = (base) => [...base, ap];
  }
  // picc-permission-modes learns the host's permission mode from an
  // `--permission-mode` flag, which an extension reads through
  // `pi.getFlag("permission-mode")`. The shim parses its argv itself and never
  // feeds pi's flag system, so that flag is always unset here. The extension
  // reads this env var at register time (before `loader.reload()` hands it to
  // the session) so its gate starts in the mode the host actually selected,
  // instead of "default" — which auto-rejects every non-allow tool call even
  // when the host chose "Full access". `session_start` re-applies the mode
  // authoritatively once extensions are bound (see `bindExtensions` below).
  if (opts.permissionMode) {
    process.env.PICC_PERMISSION_MODE = opts.permissionMode;
  }
  const loader = new DefaultResourceLoader(loaderOptions);
  await loader.reload();

  // The wire session id (what the host reported in `init.session_id`) MUST
  // equal pi's on-disk session id, or `--resume <wireId>` can never find the
  // session the host remembers. pi mints its own uuid otherwise, so we pass
  // the wire id through as the session id whenever we create one.
  const newSessionOptions = { id: wireSessionId };

  const sessionManager = await (async () => {
    if (opts.resume) {
      // Resolve the specific session id to its file, then open it. The host
      // passes the wire id as `--resume`, which now matches pi's id. Fall
      // back to a fresh session (with the wire id) if the id is not found.
      try {
        const infos = await SessionManager.list(cwd);
        const match = infos.find((info) => info.id === opts.resume);
        if (match) return SessionManager.open(match.path, undefined, cwd);
      } catch {
        // fall through to a fresh session
      }
      return SessionManager.create(cwd, undefined, newSessionOptions);
    }
    if (opts.continueConversation) {
      try {
        return SessionManager.continueRecent(cwd);
      } catch {
        return SessionManager.create(cwd, undefined, newSessionOptions);
      }
    }
    return SessionManager.create(cwd, undefined, newSessionOptions);
  })();

  const disallowed = opts.disallowedTools
    .map((t) => fromClaudeToolName(t) ?? t)
    .filter((t) => t.length > 0);

  void opts.model;
  void opts.maxTurns;
  void effortToThinkingLevel(opts.effort);

  try {
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    const createOpts: Parameters<typeof createAgentSession>[0] = {
      cwd,
      settingsManager,
      sessionManager,
      resourceLoader: loader,
      modelRuntime,
      thinkingLevel: effortToThinkingLevel(opts.effort),
    };
    if (noTools) createOpts.noTools = noTools;
    if (disallowed.length > 0) createOpts.excludeTools = disallowed;
    if (askHost) {
      createOpts.customTools = [createAskUserQuestionTool(askHost)];
    }

    const { session } = await createAgentSession(createOpts);
    await bindSessionToHost(session, eventBus, {
      planHost: planHost !== undefined,
      permissionHost: permissionHost !== undefined,
      ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
    });

    return { ok: true, value: {
      session,
      setPermissionMode: (mode, signal) => {
        const ctx = session.extensionRunner?.createContext();
        if (!ctx) return Promise.reject(new Error("Permission extension runner is unavailable."));
        return applyHostMode(eventBus, ctx, mode, signal);
      },
    } };
  } catch (e) {
    return {
      ok: false,
      error: `failed to create pi session: ${(e as Error).message}`,
    };
  }
}

/**
 * Bring a freshly-created `AgentSession` to life for a host-driven session.
 *
 * pi emits `session_start` from exactly one place —
 * `AgentSession.bindExtensions()` — and `createAgentSession()` does not call
 * it. A shim that skipped this call left every extension lifecycle handler
 * dead: picc-loop never armed its cron scheduler, picc-subagents never
 * registered its RPC handlers, and picc-bash / picc-goal / picc-edit /
 * picc-tasks never initialized. That was the "picc-loop does not fire in hapi"
 * bug.
 *
 * Extracted and exported so the regression test drives this exact code path
 * instead of a paraphrase of it.
 */
export async function bindSessionToHost(
  session: AgentSession,
  eventBus: EventBus,
  options: {
    /** Register the plan-host capability probe for this session. */
    planHost: boolean;
    /** Register the permission-host capability probe (can_use_tool channel). */
    permissionHost?: boolean;
    /** Host-selected permission mode to reassert after `session_start`. */
    permissionMode?: ClaudePermissionMode;
    /** Sink for `bindExtensions` errors; defaults to stderr. */
    onExtensionError?: (error: { extensionPath: string; event: string; error: string }) => void;
  },
): Promise<void> {
  const { planHost, permissionMode, permissionHost } = options;
  // The capability probe must answer before anything drives a permission mode
  // through the host bridge: `bindExtensions` below emits `session_start`,
  // whose handlers consult it (picc-permission-modes answers a mode request
  // only for a session the host advertises as reachable).
  if (planHost) {
    eventBus.on("picc:plan-host:capability", (data) => {
      const probe = data as { sessionId: string; available: boolean };
      if (probe.sessionId === session.sessionId) probe.available = true;
    });
  }
  if (permissionHost) {
    // Advertise the host permission channel so picc-permission-modes delegates
    // "ask" decisions to the host instead of auto-denying a headless session.
    eventBus.on("picc:permission-host:ask-capability", (data) => {
      const probe = data as { sessionId: string; available: boolean };
      if (probe.sessionId === session.sessionId) probe.available = true;
    });
  }

  // Mode "rpc": the shim is a long-lived, bidirectional host bridge (the host
  // pushes turns and control requests on stdin, reads events on stdout), which
  // is pi's rpc mode semantically — not one-shot `print`. Extensions gate
  // terminal-only UI on `ctx.hasUI` / `ctx.mode === "tui"`, and binding without
  // a `uiContext` leaves `hasUI` false, so no TUI component is installed.
  await session.bindExtensions({
    mode: "rpc",
    onError:
      options.onExtensionError ??
      ((error) => {
        process.stderr.write(
          `pi-claude-shim: extension error (${error.extensionPath}) during ${error.event}: ${error.error}\n`,
        );
      }),
  });

  // `session_start` lets extensions restore their own persisted state, which
  // can overwrite the mode the host selected: picc-permission-modes treats a
  // session with `hasUI === false` as a headless child and falls back to
  // "default", auto-rejecting every non-allow tool call. The host's choice has
  // to win again here. Silent when that extension is absent, and a real failure
  // is not fatal — a broken mode bridge must never keep the session from
  // existing.
  if (permissionMode !== undefined) {
    try {
      const ctx = session.extensionRunner?.createContext();
      if (ctx) await applyHostModeIfPresent(eventBus, ctx, permissionMode);
    } catch (error) {
      process.stderr.write(
        `pi-claude-shim: could not reapply permission mode ${permissionMode}: ${(error as Error).message}\n`,
      );
    }
  }
}

function describeModelId(session: AgentSession): string {
  const m = session.model;
  if (!m) return "unknown";
  return `${(m as { provider?: string }).provider ?? "unknown"}/${(m as { id?: string }).id ?? "unknown"}`;
}

function listActiveToolsLowercase(session: AgentSession): string[] {
  const tools = (session.agent.state.tools ?? []) as Array<{ name?: string }>;
  return tools.map((t) => t.name ?? "unknown");
}

// Re-export to keep the SDK surface covered for unit tests.
export type { SDKMessageOut } from "./translator.js";
