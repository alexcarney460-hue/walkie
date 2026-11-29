// A driver for `runWrapped` over the FAKE CLIs in test/fixtures/switch (the same pieces test/integration/switch.test.ts
// keeps inline; copied here, not moved, so that file stays byte-identical). Real processes, a real file-key vault, no
// daemon and no network; the test types each turn into the fake's stdin and reads what the wrapper says.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileKeyStore } from "../../src/accounts/vault/keystore.ts";
import { Vault } from "../../src/accounts/vault/vault.ts";
import { defaultSource } from "../../src/switch/accounts.ts";
import type { Child, Spawner } from "../../src/switch/launch.ts";

export const FAKES = join(import.meta.dir, "..", "fixtures", "switch");
export const TOK = { a: ("sk" + "-ant-oat01-FAKESWITCHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), b: ("sk" + "-ant-oat01-FAKESWITCHBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB") };
export const fp = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
export const IDS = { a: "a".repeat(24), b: "b".repeat(24) };

export interface Driven { child: Child; out: string[]; write(line: string): void; end(): void }

/** Kept alive for the whole run: Bun closes a finalized Subprocess's stdio[3] again (see launch.ts keepAlive). */
const keepAlive: unknown[] = [];

/** Spawns like spawnInherit but with piped stdio, so the test types the turns and reads the screen. */
export function pipeSpawner(launched: Driven[]): Spawner {
  return (o) => {
    const proc = Bun.spawn(o.argv, {
      cwd: o.cwd, env: o.env,
      stdio: (o.fd3 !== undefined ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"]) as ["pipe", "pipe", "pipe"],
    });
    if (o.fd3 !== undefined) {
      keepAlive.push(proc);
      const fd = (proc as unknown as { stdio: unknown[] }).stdio[3];
      if (typeof fd === "number") { const fs = require("node:fs") as typeof import("node:fs"); fs.writeSync(fd, o.fd3); fs.closeSync(fd); }
    }
    const out: string[] = [];
    const raw: Uint8Array[] = [];
    const stdoutStream = proc.stdout as ReadableStream<Uint8Array> | undefined;
    const stderrStream = proc.stderr as ReadableStream<Uint8Array> | undefined;
    const drained = (async () => { if (stdoutStream) for await (const c of stdoutStream) { raw.push(c); out.push(new TextDecoder().decode(c)); } })().catch(() => undefined);
    void (async () => { if (stderrStream) for await (const c of stderrStream) out.push(`[stderr] ${new TextDecoder().decode(c)}`); })().catch(() => undefined);
    const exited = Promise.all([proc.exited, drained]).then(() => proc.exitCode ?? 128 + 15);
    const child: Child = {
      pid: proc.pid, exited,
      kill: (sig) => { try { proc.kill(sig); } catch { /* gone */ } },
      async stop() { try { proc.kill("SIGTERM"); } catch { /* gone */ } return exited; },
      ...(o.captureStdout ? { output: () => Buffer.concat(raw) } : {}),
    };
    const stdin = proc.stdin as import("bun").FileSink | undefined;
    launched.push({ child, out, write: (line) => { stdin?.write(`${line}\n`); stdin?.flush(); }, end: () => { void stdin?.end(); } });
    return child;
  };
}

export function harnessEnv(d: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: d, WALKIE_HOME: join(d, "w"), WALKIE_SOCKET: join(d, "w", "none.sock"), WALKIE_VAULT_KEYSTORE: "file",
    WALKIE_REAL_CLAUDE: join(FAKES, "fake-claude"), WALKIE_REAL_CODEX: join(FAKES, "fake-codex"), CLAUDE_CONFIG_DIR: join(d, "cfg"),
    FAKE_LOG: join(d, "log.jsonl"), ...extra,
  };
}

export async function claudeVault(d: string): Promise<void> {
  const home = join(d, "w");
  const v = Vault.open(home, { keystore: fileKeyStore(home) });
  await v.addClaude({ id: IDS.a, label: "al***@ex***.com", plan: "Max", token: TOK.a, linked: false });
  await v.addClaude({ id: IDS.b, label: "bo***@ex***.com", plan: "Pro", token: TOK.b, linked: false });
  v.close();
}

/** The credential generation of each vault account (marks bind to it). */
export function genOf(d: string): Record<string, string> {
  const v = Vault.open(join(d, "w"), { keystore: fileKeyStore(join(d, "w")) });
  const out = Object.fromEntries(v.list().map((e) => [e.id, e.gen]));
  v.close();
  return out;
}

export function logOf(d: string): Record<string, unknown>[] {
  const p = join(d, "log.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
}

export async function until(cond: () => boolean, what: () => string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting; ${what()}`);
    await Bun.sleep(50);
  }
}

export function harnessTmp(cleanups: (() => void)[]): string {
  const d = mkdtempSync("/tmp/walkie-switch-r8-");
  mkdirSync(join(d, "cfg"), { recursive: true });
  mkdirSync(join(d, "work"), { recursive: true });
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The fakes live in this repository, which the real trust check rightly refuses: the tests trust them explicitly. */
export const trustFakes = (_p: "claude" | "codex", resolved: string) => ({ ok: true as const, argv: [resolved], ids: [], refreshed: false });

export function harnessOpts(d: string, provider: "claude" | "codex", args: string[], launched: Driven[], says: string[]) {
  const e = harnessEnv(d);
  says.length = 0;
  return {
    provider, args, walkieHome: join(d, "w"), env: e, cwd: join(d, "work"), source: defaultSource(join(d, "w"), e),
    spawn: pipeSpawner(launched), say: (l: string) => { says.push(l); }, tickMs: 100, settleMs: 300,
    backgroundWaitMs: 20_000, trust: trustFakes, stdout: () => undefined,
  };
}
