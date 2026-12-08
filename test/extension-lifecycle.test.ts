import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime,
  SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { bindSessionToHost } from "../src/entry.js";

/**
 * Regression test for "picc-loop does not fire in hapi".
 *
 * Root cause: pi emits `session_start` from exactly one place —
 * `AgentSession.bindExtensions()` — and the shim built its session with
 * `createAgentSession()` without ever calling it. Every extension lifecycle
 * handler was dead in a shim session, so picc-loop never armed its cron
 * scheduler (and picc-subagents never registered its RPC handlers).
 *
 * This drives the real picc-loop + picc-permission-modes extensions through
 * `bindSessionToHost`, the exact function the shim calls, and asserts the
 * lifecycle the scheduler depends on actually runs.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const loopExtension = join(root, "picc-loop/index.ts");
const modesExtension = join(root, "picc-permission-modes/index.ts");
const entrySourcePath = resolve(dirname(fileURLToPath(import.meta.url)), "../src/entry.ts");

export async function run(): Promise<void> {
  // The sibling checkouts are optional: a standalone clone of this package must
  // not fail because they are absent.
  for (const path of [loopExtension, modesExtension]) {
    if (!existsSync(path)) {
      process.stdout.write(`skip (sibling extension not checked out: ${path})\n`);
      return;
    }
  }

  // Wiring guard. The rest of this test calls `bindSessionToHost` directly, so
  // it would still pass if `buildPiSession` stopped calling it — and that call
  // is precisely the bug being fixed ("nothing ever fired session_start").
  // Building a real session through `buildPiSession` is not hermetic (it takes
  // the user's real agent dir), so assert the call site instead.
  const entrySource = readFileSync(entrySourcePath, "utf8");
  assert.match(
    entrySource,
    /await bindSessionToHost\(session, eventBus,/,
    "buildPiSession must bind extensions (session_start never fires otherwise)",
  );

  const temp = mkdtempSync(join(tmpdir(), "picc-lifecycle-"));
  const savedConfig = process.env.PICC_PERMISSION_MODES_CONFIG_PATH;
  const savedMode = process.env.PICC_PERMISSION_MODE;
  process.env.PICC_PERMISSION_MODES_CONFIG_PATH = join(temp, "config.json");
  // The shim hands the host-selected mode to the extension at register time.
  process.env.PICC_PERMISSION_MODE = "bypassPermissions";
  writeFileSync(process.env.PICC_PERMISSION_MODES_CONFIG_PATH, "{}");

  const previousCwd = process.cwd();
  const events = createEventBus();
  const settings = SettingsManager.inMemory({});
  let dispose: (() => void) | undefined;
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const loader = new DefaultResourceLoader({
      cwd: temp, agentDir: temp, settingsManager: settings, eventBus: events,
      additionalExtensionPaths: [loopExtension, modesExtension],
      noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, [], "both real extensions load");

    const modelRuntime = await ModelRuntime.create({
      authPath: join(temp, "auth.json"), modelsPath: join(temp, "models.json"),
    });
    const built = await createAgentSession({
      cwd: temp, agentDir: temp, settingsManager: settings,
      sessionManager: SessionManager.inMemory(temp), resourceLoader: loader, modelRuntime,
    });
    session = built.session;
    dispose = () => session!.dispose();

    // picc-loop binds its scheduler from `session_start` and resolves its state
    // file from `process.cwd()`, so the session must run in the project root.
    process.chdir(temp);

    const s = session!;
    const callWrite = () => s.extensionRunner!.emitToolCall({
      type: "tool_call", toolName: "write", toolCallId: `write-${Date.now()}`,
      input: { file_path: join(temp, "project.txt"), content: "ok" },
    });

    // Before binding, the cron tools exist (registration happens at load) but
    // no scheduler is armed yet.
    assert.ok(s.extensionRunner!.getToolDefinition("CronCreate"), "CronCreate registered at load");

    // THE fix under test: the shim's own binding path.
    await bindSessionToHost(s, events, { planHost: true, permissionMode: "bypassPermissions" });

    // picc-loop only arms itself from `session_start`; it proves that by taking
    // the cross-session lock. That also exercises the second bug fixed here: a
    // fresh project has no `.pi/` directory, so the lock's `open(..., "wx")`
    // failed with ENOENT and the session could never become leader.
    const lockPath = join(temp, ".pi", "scheduled_tasks.lock");
    assert.ok(existsSync(lockPath), "session_start armed picc-loop (leader lock acquired)");

    // `session_start` made picc-permission-modes treat this UI-less session as
    // a headless child and reset the mode to "default". The host's mode must
    // win, or every write/edits gets auto-rejected.
    assert.equal(await callWrite(), undefined, "host permission mode survives session_start");

    // picc-loop's tools are live, and a durable job persists into the directory
    // the lock fix creates.
    const ctx = s.extensionRunner!.createContext();
    const cron = s.extensionRunner!.getToolDefinition("CronCreate")!;
    const created = await cron.execute(
      "cron-1",
      { cron: "*/5 * * * *", prompt: "check the deploy", durable: true },
      undefined, undefined, ctx,
    );
    assert.match(JSON.stringify(created), /Scheduled recurring job/);
    const tasksFile = join(temp, ".pi", "scheduled_tasks.json");
    assert.ok(existsSync(tasksFile), "durable job persisted next to the lock");
    assert.match(readFileSync(tasksFile, "utf8"), /check the deploy/);

    process.stdout.write("ok shim lifecycle: session_start armed picc-loop, host mode preserved\n");
  } finally {
    process.chdir(previousCwd);
    // Mirror the shim's teardown: it emits `session_shutdown` before disposing
    // so extensions can stop their timers and release locks. Without this,
    // picc-loop's 1 Hz tick loop (deliberately NOT unref'd) keeps the process
    // alive forever and the test suite never exits.
    if (session) {
      try {
        await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
      } catch {
        // Best effort: disposal still releases the parent operation.
      }
      session.dispose();
    }
    if (savedConfig === undefined) delete process.env.PICC_PERMISSION_MODES_CONFIG_PATH;
    else process.env.PICC_PERMISSION_MODES_CONFIG_PATH = savedConfig;
    if (savedMode === undefined) delete process.env.PICC_PERMISSION_MODE;
    else process.env.PICC_PERMISSION_MODE = savedMode;
    rmSync(temp, { recursive: true, force: true });
  }
}
