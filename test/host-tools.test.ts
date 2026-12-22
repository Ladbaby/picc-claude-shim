import assert from "node:assert/strict";
import { createTranslatorState, handleClaudeInput, type PendingPermission, type SDKMessageOut } from "../src/translator.js";
import { createPermissionHost, requestHostTool } from "../src/host-tools.js";

export async function run(): Promise<void> {
  const state = createTranslatorState({ cwd: process.cwd(), modelId: "test", toolsAvailable: () => [], slashCommandsAvailable: () => [] });
  const pending = new Map<string, PendingPermission>();
  const messages: SDKMessageOut[] = [];
  state.emitter.emit = (message) => { messages.push(message); };
  const respond = (requestId: string, response: unknown) => handleClaudeInput(JSON.stringify({
    type: "control_response", response: { subtype: "success", request_id: requestId, response },
  }), { pendingPermissions: pending, onUserMessage: () => {} });

  const controller = new AbortController();
  const answer = requestHostTool(state, pending, "AskUserQuestion", "question-id", { questions: [] }, controller.signal);
  const request = messages.at(-1);
  assert.ok(request?.type === "control_request");
  assert.equal(request.request.tool_use_id, "question-id");
  assert.equal(pending.size, 1);
  await Promise.resolve();
  assert.equal(pending.size, 1, "unanswered questions stay pending");
  respond(request.request_id, { behavior: "allow", updatedInput: { answers: { Q: "A" } } });
  assert.deepEqual(await answer, { behavior: "allow", updatedInput: { answers: { Q: "A" } } });
  assert.equal(pending.size, 0);
  controller.abort();
  assert.equal(messages.length, 1, "settled request has no lingering abort handler");

  const abortController = new AbortController();
  const aborted = requestHostTool(state, pending, "ExitPlanMode", "exit-id", { plan: "# Plan" }, abortController.signal);
  const exitRequest = messages.at(-1);
  assert.ok(exitRequest?.type === "control_request");
  abortController.abort();
  assert.deepEqual(await aborted, { behavior: "deny", message: "cancelled by client" });
  assert.equal(pending.size, 0);
  assert.equal(messages.at(-1)?.type, "control_cancel_request");
  respond(exitRequest.request_id, { behavior: "allow" });
  assert.equal(pending.size, 0, "late answers to cancelled requests are ignored");

  const capture = requestHostTool(state, pending, "ExitPlanMode", "capture-id", { plan: "# Proposed plan", filePath: "plan.md" });
  const captureRequest = messages.at(-1);
  assert.ok(captureRequest?.type === "control_request");
  respond(captureRequest.request_id, { behavior: "deny", message: "Stop and wait for user feedback." });
  assert.deepEqual(await capture, { behavior: "deny", message: "Stop and wait for user feedback." });

  const cancelled = requestHostTool(state, pending, "EnterPlanMode", "cancel-id", {});
  const cancelRequest = messages.at(-1);
  assert.ok(cancelRequest?.type === "control_request");
  handleClaudeInput(JSON.stringify({ type: "control_cancel_request", request_id: cancelRequest.request_id }), {
    pendingPermissions: pending, onUserMessage: () => {},
  });
  assert.equal((await cancelled).behavior, "deny");
  assert.equal(pending.size, 0);
  process.stdout.write("ok host transport round-trip, indefinite wait, denial, cancellation and late responses\n");

  // The permission channel a pi extension delegates headless "ask" decisions
  // to: PascalCase tool name + the *streamed* tool_use input (hosts pair the
  // request to the assistant's tool_use block by deep equality).
  const permMessages: SDKMessageOut[] = [];
  state.emitter.emit = (message) => { permMessages.push(message); };
  const streamedInput = { command: "npm test", description: "run tests" };
  state.toolUseInputs.set("toolu_perm", streamedInput);
  const permissionHost = createPermissionHost(state, pending);
  // The extension sees typebox-validated args (extra optional key dropped) —
  // the request must still carry the streamed bytes.
  const permission = permissionHost("bash", "toolu_perm", { command: "npm test" }, new AbortController().signal);
  const permRequest = permMessages.at(-1);
  assert.ok(permRequest?.type === "control_request");
  assert.equal(permRequest.request.subtype, "can_use_tool");
  assert.equal(permRequest.request.tool_name, "Bash", "tool name is PascalCase");
  assert.equal(permRequest.request.tool_use_id, "toolu_perm");
  assert.deepEqual(permRequest.request.input, streamedInput, "streamed input is echoed verbatim");
  respond(permRequest.request_id, { behavior: "allow", updatedInput: streamedInput });
  assert.equal((await permission).behavior, "allow");
  assert.equal(pending.size, 0);

  // Without a recorded streamed input, fall back to the validated args.
  const fallback = permissionHost("edit", "toolu_other", { file_path: "a.txt" });
  const fallbackRequest = permMessages.at(-1);
  assert.ok(fallbackRequest?.type === "control_request");
  assert.equal(fallbackRequest.request.tool_name, "Edit");
  assert.deepEqual(fallbackRequest.request.input, { file_path: "a.txt" });
  respond(fallbackRequest.request_id, { behavior: "deny", message: "nope" });
  assert.deepEqual(await fallback, { behavior: "deny", message: "nope" });
  process.stdout.write("ok permission host echoes streamed input and PascalCase tool name\n");
}
