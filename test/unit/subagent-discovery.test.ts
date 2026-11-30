import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTail, readAgySummary } from "../../src/daemon/activity.ts";
import { AgentDiscovery } from "../../src/daemon/discovery.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import type { ProcessProvider, ProcRow } from "../../src/daemon/procs.ts";
import { DEFAULT_LIMITS } from "../../src/daemon/ratelimit.ts";
import { makeCore } from "../helpers/core.ts";
import { createTeam, tnode } from "../helpers/events.ts";

const dirs: string[] = [];
const cleanups: (() => void)[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeJsonl(path: string, rows: object[], atMs: number): void {
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const d = new Date(atMs);
  utimesSync(path, d, d);
}

describe("Recursive Antigravity (agy) subagents + ask_question step", () => {
  test("readAgySummary traverses nested depth-2 subagents and conversation_parents links", () => {
    const root = tempDir("walkie-agy-rec-");
    const agyDir = join(root, "antigravity-cli");
    mkdirSync(agyDir, { recursive: true });

    const rootId = "11111111-1111-4111-8111-111111111111";
    const childId = "22222222-2222-4222-8222-222222222222";
    const grandId = "33333333-3333-4333-8333-333333333333";
    const altChildId = "44444444-4444-4444-8444-444444444444";

    const db = new Database(join(agyDir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        parent_conversation_id text NOT NULL DEFAULT '',
        agent_name text NOT NULL DEFAULT '',
        last_modified_time datetime NOT NULL
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    const ins = db.query(`
      INSERT INTO conversation_summaries
        (conversation_id, title, status, not_fully_idle, killed, parent_conversation_id, agent_name, last_modified_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run(rootId, "Root", "CASCADE_RUN_STATUS_IDLE", 1, 0, "", "root", "2026-11-29 22:00:00+00:00");
    ins.run(childId, "Stage 1", "CASCADE_RUN_STATUS_RUNNING", 1, 0, rootId, "self", "2026-11-29 22:01:00+00:00");
    ins.run(grandId, "Grandchild Worker", "CASCADE_RUN_STATUS_RUNNING", 1, 0, childId, "research", "2026-11-29 22:02:00+00:00");
    ins.run(altChildId, "Workflow Step", "CASCADE_RUN_STATUS_RUNNING", 1, 0, "", "worker", "2026-11-29 22:03:00+00:00");
    db.query("INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)").run(altChildId, rootId);
    db.close();

    const summary = readAgySummary(agyDir, rootId);
    expect(summary).not.toBeNull();
    const ids = summary!.subagents.map((s) => s.id);
    expect(ids).toContain(childId);
    expect(ids).toContain(grandId);
    expect(ids).toContain(altChildId);

    const askStep = parseTail(
      JSON.stringify({
        step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
        created_at: "2026-11-29T22:03:00Z",
        tool_calls: [{ name: "ask_question", args: {} }],
      }) + "\n",
      "agy",
      true,
      "/tmp",
      false,
    );
    expect(askStep.step).toBe("Needs your answer");
  });
});

describe("Codex multi-rollout subagent discovery", () => {
  test("picks CLI rollout as parent even when child rollout appears first, publishes active subagent, and retires it when done", async () => {
    const root = tempDir("walkie-codex-sub-");
    const home = join(root, "walkie-home");
    const sessionsDir = join(root, "codex-sessions");
    mkdirSync(home, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });

    let clock = Date.parse("2026-11-29T23:00:00Z");
    const parentUuid = "019adb00-1111-7000-8000-111111111111";
    const activeSubUuid = "019adb00-2222-7000-8000-222222222222";
    const finishedSubUuid = "019adb00-3333-7000-8000-333333333333";

    const parentPath = join(sessionsDir, `rollout-2026-11-29T22-55-00-${parentUuid}.jsonl`);
    const activeSubPath = join(sessionsDir, `rollout-2026-11-29T22-59-00-${activeSubUuid}.jsonl`);
    const finishedSubPath = join(sessionsDir, `rollout-2026-11-29T22-50-00-${finishedSubUuid}.jsonl`);

    // Parent is currently idle on its own transcript (finished its turn 5m ago while waiting on subagent)
    writeJsonl(parentPath, [
      { type: "session_meta", payload: { id: parentUuid, source: "cli" } },
      { type: "turn_context", payload: { model: "gpt-5.4" } },
      { type: "event_msg", payload: { type: "user_message", message: "Audit the queue" } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ], clock - 5 * 60_000);

    // Active subagent has an open function call right now
    writeJsonl(activeSubPath, [
      {
        type: "session_meta",
        payload: {
          id: activeSubUuid,
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: parentUuid,
                depth: 1,
                agent_role: "explorer",
                agent_nickname: "Darwin",
              },
            },
          },
        },
      },
      { type: "turn_context", payload: { model: "gpt-5.4-mini" } },
      { type: "event_msg", payload: { type: "user_message", message: "Inspect retry logic" } },
      { type: "response_item", payload: { type: "function_call", call_id: "call_1", name: "exec_command", arguments: "{\"cmd\":\"git status\"}" } },
    ], clock - 5_000);

    // Already-finished subagent rollout still held open by codex process
    writeJsonl(finishedSubPath, [
      {
        type: "session_meta",
        payload: {
          id: finishedSubUuid,
          source: { subagent: { thread_spawn: { parent_thread_id: parentUuid, depth: 1, agent_role: "worker" } } },
        },
      },
      { type: "event_msg", payload: { type: "task_complete" } },
    ], clock - 5 * 60_000);

    const alex = tnode("alex");
    const { team, create } = createTeam(alex);
    const core = makeCore(alex, team, cleanups, {
      clock: () => clock,
      limits: { ...DEFAULT_LIMITS, status: { capacity: 100, perSecond: 100 } },
    });
    expect(core.ingest(create, "local").status).toBe("accepted");

    const uid = process.getuid?.() ?? 501;
    // Deliberately list child rollout BEFORE parent rollout to verify non-subagent parent selection!
    const openList = [activeSubPath, finishedSubPath, parentPath];
    const provider: ProcessProvider = {
      list: async () => [{ pid: 8585, ppid: 1, uid, startedAt: clock - 120_000, command: "/usr/local/bin/codex", cpuMs: 50, tty: "ttys002" }],
      envVars: async () => new Map(),
      cwd: async () => root,
      openFiles: async (pid) => (pid === 8585 ? openList : []),
      claudeSession: async () => undefined,
    };

    const discovery = new AgentDiscovery(core, createLogger({}), {
      provider, home, uid, now: () => clock, unnamedMinAgeMs: 0,
    });
    cleanups.push(() => discovery.stop());

    await discovery.tick();

    // Parent must be named from parentUuid (tail "111111"), NOT from activeSubUuid!
    const parentRow = core.store.agent(core.nodeId, "codex-111111");
    expect(parentRow).not.toBeNull();
    const parentBody = JSON.parse(parentRow!.body) as Record<string, unknown>;
    expect(parentBody.state).toBe("working");
    expect(parentBody.activity).toBe("Waiting on a subagent");

    // Active subagent published under parent; finished subagent NOT published!
    const subRow = core.store.agent(core.nodeId, "codex-111111.019adb002222");
    expect(subRow).not.toBeNull();
    const subBody = JSON.parse(subRow!.body) as Record<string, unknown>;
    expect(subBody.state).toBe("working");
    expect(subBody.parent).toBe("codex-111111");
    expect(subBody.subagent_type).toBe("explorer");
    expect(subBody.model).toBe("gpt-5.4-mini");
    expect(subBody.activity).toBe("Running a command");
    expect(core.store.agent(core.nodeId, "codex-111111.019adb003333")).toBeNull();

    // Active subagent completes its turn -> goes offline after active window expires!
    writeJsonl(activeSubPath, [
      {
        type: "session_meta",
        payload: {
          id: activeSubUuid,
          source: { subagent: { thread_spawn: { parent_thread_id: parentUuid, depth: 1, agent_role: "explorer" } } },
        },
      },
      { type: "response_item", payload: { type: "function_call", call_id: "call_1", name: "exec_command", arguments: "{\"cmd\":\"git status\"}" } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: "clean" } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ], clock);
    clock += 120_000;
    await discovery.tick();
    const endedSub = JSON.parse(core.store.agent(core.nodeId, "codex-111111.019adb002222")!.body) as Record<string, unknown>;
    expect(endedSub.state).toBe("offline");
  });
});

describe("Claude Code subagent transcript discovery", () => {
  test("discovers active sidechain subagents, skips finished ones, respects hook-owned cards, and retires on finish", async () => {
    const root = tempDir("walkie-claude-sub-");
    const home = join(root, "walkie-home");
    const claudeDir = join(root, ".claude");
    const workdir = join(root, "repo");
    const sessionId = "abcdef12-1111-4111-8111-111111111111";
    const slug = workdir.replace(/[^a-zA-Z0-9]/g, "-");
    const projectDir = join(claudeDir, "projects", slug);
    const subDir = join(projectDir, sessionId, "subagents");
    mkdirSync(home, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(subDir, { recursive: true });

    let clock = Date.parse("2026-11-29T23:10:00Z");
    const parentTranscript = join(projectDir, `${sessionId}.jsonl`);
    writeJsonl(parentTranscript, [
      { type: "user", message: { role: "user", content: "Investigate prod metrics" } },
      { type: "assistant", message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: "Done." }] } },
    ], clock - 5 * 60_000);

    // 1. Active subagent without hooks (all records carry isSidechain: true!)
    const activeId = "a1b2c3d4e5f6";
    const activeTranscript = join(subDir, `agent-${activeId}.jsonl`);
    const activeMeta = join(subDir, `agent-${activeId}.meta.json`);
    writeJsonl(activeTranscript, [
      { type: "user", isSidechain: true, message: { role: "user", content: "Inspect logs" } },
      {
        type: "assistant", isSidechain: true,
        message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }] },
      },
    ], clock - 3_000);
    writeFileSync(activeMeta, JSON.stringify({ agentType: "Explore", description: "Check fleet logs", finished: false }));

    // 2. Finished subagent (meta.json finished: true) -> must be skipped!
    const doneId = "fedcba987654";
    writeJsonl(join(subDir, `agent-${doneId}.jsonl`), [
      { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "Finished." }] } },
    ], clock - 1_000);
    writeFileSync(join(subDir, `agent-${doneId}.meta.json`), JSON.stringify({ agentType: "Plan", finished: true }));

    // 3. Hook-owned subagent (already posted by SubagentStart hook) -> must NOT be overwritten by discovery!
    const hookedId = "1234567890ab";
    writeJsonl(join(subDir, `agent-${hookedId}.jsonl`), [
      { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "Read", input: {} }] } },
    ], clock - 2_000);
    writeFileSync(join(subDir, `agent-${hookedId}.meta.json`), JSON.stringify({ agentType: "general-purpose", finished: false }));

    const alex = tnode("alex");
    const { team, create } = createTeam(alex);
    const core = makeCore(alex, team, cleanups, {
      clock: () => clock,
      limits: { ...DEFAULT_LIMITS, status: { capacity: 100, perSecond: 100 } },
    });
    writeFileSync(core.paths.config, JSON.stringify({ share_prompts: true }));
    expect(core.ingest(create, "local").status).toBe("accepted");

    // Pre-populate hook-owned subagent row via core.statuses.submit (not discovery-owned!)
    const hookEv = core.statuses.submit("cc-abcdef.1234567890ab", {
      agent: "cc-abcdef.1234567890ab",
      state: "working",
      runtime: "claude-code",
      parent: "cc-abcdef",
      subagent_type: "general-purpose",
      activity: "Editing files",
    });
    expect(hookEv).not.toBeNull();

    const uid = process.getuid?.() ?? 501;
    const provider: ProcessProvider = {
      list: async () => [{ pid: 9001, ppid: 1, uid, startedAt: clock - 60_000, command: "/usr/local/bin/claude", cpuMs: 40, tty: "ttys003" }],
      envVars: async () => new Map(),
      cwd: async () => workdir,
      openFiles: async () => [],
      claudeSession: async (pid) => (pid === 9001 ? { sessionId, startedAt: clock - 60_000 } : undefined),
    };

    const discovery = new AgentDiscovery(core, createLogger({}), {
      provider, home, uid, claudeConfigDir: claudeDir, now: () => clock, unnamedMinAgeMs: 0,
      share: { prompts: true, activity: false, paths: false },
    });
    cleanups.push(() => discovery.stop());

    await discovery.tick();

    // Discovered subagent published with sidechain model + tool step + title (share.prompts = true)
    const activeRow = core.store.agent(core.nodeId, `cc-abcdef.${activeId}`);
    expect(activeRow).not.toBeNull();
    const activeBody = JSON.parse(activeRow!.body) as Record<string, unknown>;
    expect(activeBody.state).toBe("working");
    expect(activeBody.parent).toBe("cc-abcdef");
    expect(activeBody.subagent_type).toBe("Explore");
    expect(activeBody.model).toBe("claude-sonnet-4-6");
    expect(activeBody.title).toBe("Check fleet logs");
    expect(activeBody.activity).toBe("Running a command");

    // Finished subagent skipped
    expect(core.store.agent(core.nodeId, `cc-abcdef.${doneId}`)).toBeNull();

    // Hook-owned subagent untouched (same event_id, activity NOT replaced by discovery's "Reading files")
    const hookedRow = core.store.agent(core.nodeId, `cc-abcdef.${hookedId}`)!;
    expect(hookedRow.event_id).toBe(hookEv!.id);
    const hookedBody = JSON.parse(hookedRow.body) as Record<string, unknown>;
    expect(hookedBody.activity).toBe("Editing files");

    // When active subagent finishes (meta.json finished: true), discovery retires it to offline!
    writeFileSync(activeMeta, JSON.stringify({ agentType: "Explore", description: "Check fleet logs", finished: true }));
    clock += 20_000;
    await discovery.tick();
    const retiredBody = JSON.parse(core.store.agent(core.nodeId, `cc-abcdef.${activeId}`)!.body) as Record<string, unknown>;
    expect(retiredBody.state).toBe("offline");
  });
});
