// walk201 r4: `walkie codex` (runWrapped) over the FAKE Codex CLI (test/fixtures/switch) for vault rows from before
// credential generations (gen "", vault.ts:119). The wrapper's own record of the session (its usage reading and the limit
// mark it leaves) must carry gen "" like a gen-bearing row's carry their generation, so the daemon and the selector read
// them back. Real processes, a real vault (file key store), no daemon (an isolated socket path) and no network.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { identifyCodex } from "../../src/accounts/adapters/codex.ts";
import { markApplies, readMarks, readSessionReadings } from "../../src/accounts/leases.ts";
import { fileKeyStore } from "../../src/accounts/vault/keystore.ts";
import { Vault } from "../../src/accounts/vault/vault.ts";
import { defaultSource } from "../../src/switch/accounts.ts";
import type { Child, Spawner } from "../../src/switch/launch.ts";
import { runWrapped } from "../../src/switch/wrapper.ts";

const FAKES = join(import.meta.dir, "..", "fixtures", "switch");
const saved = { keystore: process.env.WALKIE_VAULT_KEYSTORE, socket: process.env.WALKIE_SOCKET };
let sockDir = "";
beforeAll(() => {
  process.env.WALKIE_VAULT_KEYSTORE = "file";
  sockDir = mkdtempSync("/tmp/walkie-legacy-gen-sock-");
  process.env.WALKIE_SOCKET = join(sockDir, "none.sock"); // the selector's daemon client never reaches a real daemon
});
afterAll(() => {
  for (const [k, v] of [["WALKIE_VAULT_KEYSTORE", saved.keystore], ["WALKIE_SOCKET", saved.socket]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  rmSync(sockDir, { recursive: true, force: true });
});
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) (cleanups.pop() as () => void)(); });

interface Driven { child: Child; write(line: string): void }

/** Spawns with piped stdio so the test types the turns (as test/integration/switch.test.ts does). */
function pipeSpawner(launched: Driven[]): Spawner {
  return (o) => {
    const proc = Bun.spawn(o.argv, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"] });
    void (async () => { for await (const _ of proc.stdout as ReadableStream<Uint8Array>) { /* drained */ } })().catch(() => undefined);
    void (async () => { for await (const _ of proc.stderr as ReadableStream<Uint8Array>) { /* drained */ } })().catch(() => undefined);
    const exited = proc.exited.then(() => proc.exitCode ?? 128 + 15);
    const child: Child = {
      pid: proc.pid, exited,
      kill: (sig) => { try { proc.kill(sig); } catch { /* gone */ } },
      async stop() { try { proc.kill("SIGTERM"); } catch { /* gone */ } return exited; },
    };
    const stdin = proc.stdin as import("bun").FileSink;
    launched.push({ child, write: (line) => { stdin.write(`${line}\n`); stdin.flush(); } });
    return child;
  };
}

function logOf(d: string): Record<string, unknown>[] {
  const p = join(d, "log.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
}

async function until(cond: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(50);
  }
}

/** Two vault Codex logins, then both rows set back to gen "" as a vault from before generations has them. */
function legacyCodexVault(d: string): string[] {
  const home = join(d, "w");
  const base = join(d, "codexbase");
  mkdirSync(join(base, "sessions"), { recursive: true });
  writeFileSync(join(base, "config.toml"), "model = \"fake\"\n");
  const v = Vault.open(home, { keystore: fileKeyStore(home) });
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const ids: string[] = [];
  for (const [acct, email] of [["acct-one", "carol@example.com"], ["acct-two", "dave@example.com"]] as const) {
    const dir = join(home, "vault", "codex", `pending-${acct}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const idt = `${b64({ alg: "none" })}.${b64({ email, "https://api.openai.com/auth": { chatgpt_user_id: `user-${acct}`, chatgpt_plan_type: "pro" } })}.x`;
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { id_token: idt, refresh_token: `fixture-refresh-${acct}`, access_token: `${b64({})}.${b64({ exp: 9_999_999_999 })}.x`, account_id: acct } }), { mode: 0o600 });
    const ident = identifyCodex({ provider: "codex", dir, isDefault: false });
    if (!ident) throw new Error("fixture login not identified");
    const final = join(home, "vault", "codex", ident.id);
    renameSync(dir, final);
    v.addCodex({ id: ident.id, label: ident.label, plan: ident.plan, home: final });
    ids.push(ident.id);
  }
  v.close();
  const db = new Database(join(home, "vault.db"));
  db.run("UPDATE accounts SET gen = ''");
  db.close();
  const check = Vault.open(home, { keystore: fileKeyStore(home) });
  const gens = check.list().map((e) => e.gen);
  check.close();
  if (gens.length !== 2 || gens.some((g) => g !== "")) throw new Error("fixture rows not legacy");
  return ids;
}

test("a '' vault row's session reading and limit mark carry gen '' and are read back for that generation", async () => {
  const d = mkdtempSync("/tmp/walkie-legacy-gen-");
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  mkdirSync(join(d, "work"), { recursive: true });
  const ids = legacyCodexVault(d);
  const e: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: d, WALKIE_HOME: join(d, "w"), WALKIE_SOCKET: join(sockDir, "none.sock"), WALKIE_VAULT_KEYSTORE: "file",
    WALKIE_REAL_CODEX: join(FAKES, "fake-codex"), FAKE_LOG: join(d, "log.jsonl"),
    CODEX_HOME: join(d, "codexbase"), FAKE_METER: join(d, "meter.json"), FAKE_STEP: "48",
  };
  const launched: Driven[] = [];
  const run = runWrapped({
    provider: "codex", args: ["-m", "gpt-fake", "start"], walkieHome: join(d, "w"), env: e, cwd: join(d, "work"),
    source: defaultSource(join(d, "w"), e), spawn: pipeSpawner(launched), say: () => {}, tickMs: 100, settleMs: 300,
    backgroundWaitMs: 20_000, trust: (_p: "claude" | "codex", resolved: string) => ({ ok: true as const, argv: [resolved], ids: [], refreshed: false }),
    stdout: () => {}, openRollout: async (pid: number) => (logOf(d).find((l) => l.pid === pid && l.start)?.rollout as string | undefined) ?? null,
  });
  await until(() => logOf(d).some((l) => l.turn === "start"));
  launched[0]?.write("limit");
  await until(() => launched.length === 2 && logOf(d).filter((l) => l.start).length === 2);
  launched[1]?.write("/exit");
  expect(await run).toBe(0);
  const now = Date.now();
  // The limit mark the wrapper left for the account that hit it is about generation "".
  const marks = readMarks(join(d, "w"), now);
  const limited = ids.filter((id) => marks[id]?.state === "exhausted");
  expect(limited).toHaveLength(1);
  const id = limited[0] as string;
  expect(marks[id]?.gen).toBe("");
  expect(markApplies(marks[id], "")).toBe(true);
  // The session's reading is stored for generation "" and read back when "" is expected.
  const file = JSON.parse(readFileSync(join(d, "w", "session-readings.json"), "utf8")) as { readings: Record<string, { gen?: string }> };
  expect(file.readings[`${id}:`]).toMatchObject({ gen: "" });
  expect(readSessionReadings(join(d, "w"), now, { [id]: "" })[id]).toBeDefined();
}, 30_000);
