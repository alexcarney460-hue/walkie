import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentName } from "../../src/agent/identity.ts";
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

function createSummaryDb(agyDir: string, rows: Array<{
  id: string; status: string; nfi: number; killed?: number;
  parent?: string; agentName?: string; mod: string; title?: string;
}>): void {
  const dbPath = join(agyDir, "conversation_summaries.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT '',
      status text NOT NULL DEFAULT '',
      not_fully_idle numeric NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT 0,
      parent_conversation_id text NOT NULL DEFAULT '',
      agent_name text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL
    )
  `);
  db.exec("DELETE FROM conversation_summaries");
  const ins = db.query(`
    INSERT INTO conversation_summaries
      (conversation_id, title, status, not_fully_idle, killed, parent_conversation_id, agent_name, last_modified_time)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(r.id, r.title ?? "", r.status, r.nfi, r.killed ?? 0, r.parent ?? "", r.agentName ?? "", r.mod);
  }
  db.close();
}

function writeTranscript(agyDir: string, cid: string, lines: object[]): string {
  const p = join(agyDir, "brain", cid, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(join(agyDir, "brain", cid, ".system_generated", "logs"), { recursive: true });
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

describe("resolveAgentName for Antigravity / Gemini", () => {
  test("names ANTIGRAVITY_CONVERSATION_ID as agy-<6> and GEMINI_SESSION_ID as gemini-<6>", () => {
    expect(resolveAgentName({ ANTIGRAVITY_CONVERSATION_ID: "4338253f-3079-4dd8-9b01-f5a5fbe8fb59" })).toBe("agy-433825");
    expect(resolveAgentName({ GEMINI_SESSION_ID: "abcdef12-3079-4dd8-9b01-f5a5fbe8fb59" })).toBe("gemini-abcdef");
  });
});

describe("parseTail for agy transcripts", () => {
  test("detects running tool call, model, activity phrase, and strips <USER_REQUEST>", () => {
    const text = [
      {
        step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE",
        created_at: "2026-11-29T22:00:00Z",
        content: "<USER_REQUEST>\nfix discovery for agy agents\n</USER_REQUEST>",
      },
      {
        step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
        created_at: "2026-11-29T22:00:05Z", model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "run_command", args: { CommandLine: "\"bun test\"" } }],
      },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n";

    const info = parseTail(text, "agy", true, "/tmp", false);
    expect(info.midTurn).toBe(true);
    expect(info.toolRunning).toBe(true);
    expect(info.model).toBe("gemini-4-neon-xhigh");
    expect(info.step).toBe("Running a command");
    expect(info.prompt).toBe("fix discovery for agy agents");
  });

  test("marks completed turn as not midTurn once PLANNER_RESPONSE finishes without tool_calls", () => {
    const text = [
      {
        step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
        created_at: "2026-11-29T22:00:05Z", model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "edit_file", args: { Path: "\"/tmp/a.ts\"" } }],
      },
      {
        step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE",
        created_at: "2026-11-29T22:00:08Z", content: "ok",
      },
      {
        step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
        created_at: "2026-11-29T22:00:10Z", model: "gemini-4-neon-xhigh",
      },
    ].map((l) => JSON.stringify(l)).join("\n") + "\n";

    const info = parseTail(text, "agy", true, "/tmp", false);
    expect(info.midTurn).toBe(false);
    expect(info.toolRunning).toBe(false);
    expect(info.step).toBe("Editing files");
  });
});

describe("readAgySummary", () => {
  test("reads parent run status, title, and direct child subagents; refuses symlinks outside agyDir", () => {
    const root = tempDir("walkie-agy-sum-");
    const agyDir = join(root, "antigravity-cli");
    mkdirSync(agyDir, { recursive: true });
    const parentId = "58b834d9-8f80-4ac3-87da-d8f112d31f47";
    const subRunning = "a268d370-c48e-4ecd-9944-5c4bb2cd5146";
    const subKilled = "3d618c16-345d-4436-8e7c-3a39be419312";
    createSummaryDb(agyDir, [
      { id: parentId, status: "CASCADE_RUN_STATUS_IDLE", nfi: 1, title: "Platform Lead", mod: "2026-11-29 22:35:58+00:00" },
      { id: subRunning, status: "CASCADE_RUN_STATUS_RUNNING", nfi: 1, parent: parentId, agentName: "self", mod: "2026-11-29 22:36:00+00:00" },
      { id: subKilled, status: "CASCADE_RUN_STATUS_IDLE", nfi: 0, killed: 1, parent: parentId, agentName: "research", mod: "2026-11-29 22:33:00+00:00" },
    ]);

    const summary = readAgySummary(agyDir, parentId);
    expect(summary).not.toBeNull();
    expect(summary!.title).toBe("Platform Lead");
    expect(summary!.notFullyIdle).toBe(true);
    expect(summary!.subagents).toHaveLength(2);
    expect(summary!.subagents.find((s) => s.id === subRunning)?.status).toBe("CASCADE_RUN_STATUS_RUNNING");

    // Symlink escaping agyDir must be refused.
    const evilDir = join(root, "evil-agy");
    mkdirSync(evilDir, { recursive: true });
    symlinkSync(join(agyDir, "conversation_summaries.db"), join(evilDir, "conversation_summaries.db"));
    expect(readAgySummary(evilDir, parentId)).toBeNull();
  });
});

describe("AgentDiscovery end-to-end for agy parent + subagents", () => {
  test("publishes agy parent as working with nested active subagent, then retires subagent when it ends", async () => {
    const root = tempDir("walkie-agy-e2e-");
    const agyDir = join(root, "antigravity-cli");
    mkdirSync(join(agyDir, "presence"), { recursive: true });
    const home = join(root, "walkie-home");
    mkdirSync(home, { recursive: true });

    const parentId = "58b834d9-8f80-4ac3-87da-d8f112d31f47";
    const subId = "a268d370-c48e-4ecd-9944-5c4bb2cd5146";
    const lockPath = join(agyDir, "presence", `${parentId}.lock`);
    writeFileSync(lockPath, "");

    const parentTranscript = writeTranscript(agyDir, parentId, [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-29T22:35:00Z", model: "gemini-4-neon-xhigh" },
    ]);
    const subTranscript = writeTranscript(agyDir, subId, [
      {
        step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE",
        created_at: "2026-11-29T22:36:00Z", model: "gemini-4-neon-xhigh",
        tool_calls: [{ name: "edit_file", args: { Path: "\"/tmp/app.ts\"" } }],
      },
    ]);
    const tParent = new Date("2026-11-29T22:35:00Z");
    const tSub = new Date("2026-11-29T22:36:00Z");
    utimesSync(parentTranscript, tParent, tParent);
    utimesSync(subTranscript, tSub, tSub);
    createSummaryDb(agyDir, [
      { id: parentId, status: "CASCADE_RUN_STATUS_IDLE", nfi: 1, title: "Fleetie Platform Lead", mod: "2026-11-29 22:36:00+00:00" },
      { id: subId, status: "CASCADE_RUN_STATUS_RUNNING", nfi: 1, parent: parentId, agentName: "self", mod: "2026-11-29 22:36:05+00:00" },
    ]);

    const alex = tnode("alex");
    const { team, create } = createTeam(alex);
    let clock = Date.parse("2026-11-29T22:36:10Z");
    const core = makeCore(alex, team, cleanups, {
      clock: () => clock,
      limits: { ...DEFAULT_LIMITS, status: { capacity: 100, perSecond: 100 } },
    });
    expect(core.ingest(create, "local").status).toBe("accepted");
    const store = core.store;

    const uid = process.getuid?.() ?? 501;
    let procs: ProcRow[] = [{ pid: 4242, ppid: 1, uid, startedAt: clock - 60_000, command: "/Users/test/.local/bin/agy --dangerously-skip-permissions", cpuMs: 100, tty: "ttys001" }];
    const provider: ProcessProvider = {
      list: async () => procs,
      envVars: async () => new Map(),
      cwd: async () => root,
      openFiles: async (pid) => (pid === 4242 ? [lockPath] : []),
      claudeSession: async () => undefined,
    };

    const discovery = new AgentDiscovery(core, createLogger({}), {
      provider, home, uid, now: () => clock,
      unnamedMinAgeMs: 0,
    });
    cleanups.push(() => discovery.stop());

    await discovery.tick();
    const parentRow = store.agent(core.nodeId, "agy-58b834");
    expect(parentRow).not.toBeNull();
    const parentBody = JSON.parse(parentRow!.body) as Record<string, unknown>;
    expect(parentBody.state).toBe("working");
    expect(parentBody.runtime).toBe("other");
    expect(parentBody.runtime_name).toBe("gemini");
    expect(parentBody.model).toBe("gemini-4-neon-xhigh");
    expect(parentBody.activity).toBe("Waiting on a subagent");
    // Privacy: share.prompts is false so conversation title is NOT emitted.
    expect(parentBody.title).toBeUndefined();

    const subRow = store.agent(core.nodeId, "agy-58b834.a268d370c48e");
    expect(subRow).not.toBeNull();
    const subBody = JSON.parse(subRow!.body) as Record<string, unknown>;
    expect(subBody.state).toBe("working");
    expect(subBody.parent).toBe("agy-58b834");
    expect(subBody.subagent_type).toBe("self");
    expect(subBody.activity).toBe("Editing files");

    // Subagent finishes while parent turns truly idle.
    createSummaryDb(agyDir, [
      { id: parentId, status: "CASCADE_RUN_STATUS_IDLE", nfi: 0, title: "Fleetie Platform Lead", mod: "2026-11-29 22:36:15+00:00" },
      { id: subId, status: "CASCADE_RUN_STATUS_IDLE", nfi: 0, killed: 0, parent: parentId, agentName: "self", mod: "2026-11-29 22:36:15+00:00" },
    ]);
    clock += 120_000;
    await discovery.tick();
    clock += 20_000;
    await discovery.tick();

    const subEnded = JSON.parse(store.agent(core.nodeId, "agy-58b834.a268d370c48e")!.body) as Record<string, unknown>;
    expect(subEnded.state).toBe("offline");
    const parentIdle = JSON.parse(store.agent(core.nodeId, "agy-58b834")!.body) as Record<string, unknown>;
    expect(parentIdle.state).toBe("idle");

    // Process exits (daemon itself still runs under this uid) -> parent goes offline too.
    procs = [{ pid: 100, ppid: 1, uid, startedAt: clock - 60_000, command: "/usr/local/bin/walkie daemon run" }];
    clock += 20_000;
    await discovery.tick();
    const parentOff = JSON.parse(store.agent(core.nodeId, "agy-58b834")!.body) as Record<string, unknown>;
    expect(parentOff.state).toBe("offline");
  });
});
