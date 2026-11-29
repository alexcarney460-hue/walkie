import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pendingCodexHome, PENDING_STALE_MS, sweepStalePendingHomes } from "../../src/accounts/vault/codex-home.ts";
import * as leaseOwner from "../../src/accounts/vault/codex-lease-home.ts";
import * as trusted from "../../src/switch/trusted.ts";
import * as shims from "../../src/switch/shims.ts";
import { vaultCommand } from "../../src/cli/commands/vault.ts";
import { setTtyForTests } from "../../src/cli/tty.ts";
import type { Ctx } from "../../src/cli/context.ts";
import { fixture } from "../helpers/accounts.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), "walk201-r10-pending-")); roots.push(root);
  const walkie = join(root, "walkie"); const base = join(root, "base");
  mkdirSync(walkie, { mode: 0o700 }); mkdirSync(base, { mode: 0o700 });
  const old = new Date(Date.now() - PENDING_STALE_MS * 2);
  const stale = (home: string) => utimesSync(home, old, old);
  const sweep = (referenced: string[] = [], onError?: (home: string, err: unknown) => void) => sweepStalePendingHomes(walkie, referenced, new Set(), Date.now(), onError);
  return { root, walkie, base, stale, sweep };
}

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }

test("R10 pending: interactive add stays active during native login and human confirmation beyond the stale interval", async () => {
  const t = setup(); const entered = deferred<string>(); const exited = deferred<number>();
  const confirming = deferred<void>(); const confirmed = deferred<string>();
  const env = { WALKIE_HOME: t.walkie, CODEX_HOME: t.base, WALKIE_VAULT_KEYSTORE: "file" };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const cli = spyOn(shims, "realCli").mockReturnValue("/synthetic-codex");
  const trust = spyOn(trusted, "trustedRecipient").mockReturnValue({ ok: true, argv: ["/synthetic-codex"], ids: [], refreshed: false });
  const same = spyOn(trusted, "sameObjects").mockReturnValue(true);
  // Stub only the native-login boundary. The actual add command, staging home, confirmation and vault commit run.
  const spawn = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: { env: Record<string, string> }) => {
    expect(argv[0]).toBe("/synthetic-codex"); entered.resolve(options.env.CODEX_HOME!);
    return { exited: exited.promise };
  }) as unknown as typeof Bun.spawn);
  setTtyForTests({ ask: async () => { confirming.resolve(); return confirmed.promise; }, secret: async () => "", close() {} });
  const ctx = { args: { pos: ["add", "codex"], flags: new Map() }, json: false, forAgent: false,
    agentSignals: () => ({ marker: null, inspection: "ok" }), out() {}, err() {}, client() { throw new Error("no live daemon"); } } as unknown as Ctx;
  const task = vaultCommand(ctx, "add");
  try {
    const pending = await Promise.race([entered.promise, task.then(() => { throw new Error("login did not run"); })]);
    t.stale(pending); expect(t.sweep()).toEqual([]); expect(existsSync(pending)).toBe(true);
    writeFileSync(join(pending, "auth.json"), JSON.stringify(fixture("codex-auth.json")), { mode: 0o600 }); exited.resolve(0);
    await Promise.race([confirming.promise, task.then(() => { throw new Error("confirmation did not run"); })]);
    t.stale(pending); expect(t.sweep()).toEqual([]); expect(existsSync(join(pending, "auth.json"))).toBe(true);
    confirmed.resolve("y"); expect(await task).toBe(0);
  } finally {
    exited.resolve(1); confirmed.resolve("n"); await task.catch(() => undefined);
    spawn.mockRestore(); same.mockRestore(); trust.mockRestore(); cli.mockRestore(); setTtyForTests(undefined);
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("R10 pending: an import stalled in another process keeps its staging home", async () => {
  const t = setup(); const resume = join(t.root, "resume");
  const importer = resolve("src/accounts/vault/import.ts"); const adapter = resolve("src/accounts/adapters/codex.ts");
  const code = `import { spyOn } from 'bun:test'; import * as fs from 'node:fs';
    import { importTracked } from ${JSON.stringify(importer)}; import { identifyCodex } from ${JSON.stringify(adapter)};
    const base=${JSON.stringify(t.base)}, walkie=${JSON.stringify(t.walkie)}, resume=${JSON.stringify(resume)};
    const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
    fs.writeFileSync(base+'/auth.json',JSON.stringify({auth_mode:'chatgpt',tokens:{account_id:'fixture-account',id_token:'x.'+b64({sub:'fixture-person'})+'.x',access_token:'synthetic-access',refresh_token:'synthetic-refresh'}}),{mode:0o600});
    const ident=identifyCodex({provider:'codex',dir:base,isDefault:false});
    const copy=fs.copyFileSync; spyOn(fs,'copyFileSync').mockImplementation((from,to,...rest)=>{
      copy(from,to,...rest); if(String(to).includes('/pending-')) { console.log(String(to).slice(0,-10));
        while(!fs.existsSync(resume)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10); }
    });
    const result=await importTracked({rows:[{...ident,dir:base,is_default:false}],vault:{get:()=>null,list:()=>[],addCodex:e=>({...e,provider:'codex',gen:'synthetic-generation'})},walkieHome:walkie,home:base,remote:[],approve:async()=>true});
    console.log(JSON.stringify({imported:result.imported.length,skipped:result.skipped.length}));`;
  const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
  try {
    const reader = child.stdout.getReader();
    const first = await reader.read(); const pending = new TextDecoder().decode(first.value).trim();
    expect(pending).toMatch(/\/pending-[0-9a-f]{12}$/);
    t.stale(pending); expect(t.sweep()).toEqual([]); expect(existsSync(pending)).toBe(true);
    writeFileSync(resume, "continue");
    let rest = ""; for (;;) { const part = await reader.read(); if (part.done) break; rest += new TextDecoder().decode(part.value); }
    expect(await child.exited).toBe(0); expect(rest).toContain('"imported":1,"skipped":0');
  } finally { writeFileSync(resume, "continue"); await child.exited; }
});

for (const contents of [null, "{broken", JSON.stringify({ v: 1, state: "active", pid: process.pid, start: "Mon Oct 19 18:00:00 2026" })])
test(`R10 pending: uncertain owner ${contents === null ? "missing" : contents === "{broken" ? "malformed" : "start lookup unavailable"} is retained`, () => {
  const t = setup();
  const lookup = spyOn(leaseOwner, "processStart").mockReturnValue(null);
  try {
    const pending = pendingCodexHome(t.walkie, t.base); const owner = join(pending, ".walkie-pending-owner");
    if (contents === null) rmSync(owner, { force: true }); else writeFileSync(owner, contents, { mode: 0o600 });
    t.stale(pending);
    expect(t.sweep()).toEqual([]); expect(existsSync(pending)).toBe(true);
  } finally { lookup.mockRestore(); }
});

test("R10 pending: a malformed process-start stamp is uncertainty even when ps answers", () => {
  const t = setup(); const pending = pendingCodexHome(t.walkie, t.base);
  writeFileSync(join(pending, ".walkie-pending-owner"), JSON.stringify({ v: 1, state: "active", pid: process.pid, start: "garbage" }), { mode: 0o600 });
  const lookup = spyOn(leaseOwner, "processStart").mockReturnValue("Mon Oct 19 18:00:00 2026");
  try { t.stale(pending); expect(t.sweep()).toEqual([]); expect(existsSync(pending)).toBe(true); }
  finally { lookup.mockRestore(); }
});

// Round 11 (Kimi R10 LOW): ps lstart pads a single-digit day with a second space ("Mon Oct  5 ..."). The start must
// still be recorded, the same answer must keep the home, and a reused pid with another start must be abandoned.
test("R11 pending: a single-digit-day process start is recorded; a reused pid with another start is abandoned", () => {
  const t = setup();
  const lookup = spyOn(leaseOwner, "processStart").mockReturnValue("Mon Oct  5 09:01:02 2026");
  try {
    const pending = pendingCodexHome(t.walkie, t.base);
    const owner = JSON.parse(readFileSync(join(pending, ".walkie-pending-owner"), "utf8")) as { pid: number; start: string | null };
    expect(owner.pid).toBe(process.pid);
    expect(typeof owner.start).toBe("string");
    expect(Number.isFinite(Date.parse(owner.start as string))).toBe(true);
    t.stale(pending);
    expect(t.sweep()).toEqual([]); expect(existsSync(pending)).toBe(true); // the same process, still running: kept
    lookup.mockReturnValue("Mon Oct  6 09:01:02 2026"); // the pid is alive but belongs to a process started later
    expect(t.sweep()).toEqual([pending]); expect(existsSync(pending)).toBe(false);
  } finally { lookup.mockRestore(); }
});

test("R10 pending: referenced and symlink targets stay untouched", () => {
  const t = setup(); const pending = pendingCodexHome(t.walkie, t.base); t.stale(pending);
  expect(t.sweep([pending])).toEqual([]);
  const outside = join(t.root, "outside"); mkdirSync(outside); writeFileSync(join(outside, "proof"), "keep");
  symlinkSync(outside, join(t.walkie, "vault", "codex", "pending-ffffffffffff"));
  t.sweep(); expect(readFileSync(join(outside, "proof"), "utf8")).toBe("keep");
});

test("R10 pending: a positively exited producer is abandoned and can be swept", async () => {
  const t = setup(); const module = resolve("src/accounts/vault/codex-home.ts");
  const code = `import { pendingCodexHome } from ${JSON.stringify(module)}; console.log(pendingCodexHome(${JSON.stringify(t.walkie)},${JSON.stringify(t.base)}));`;
  const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
  const pending = (await new Response(child.stdout).text()).trim(); expect(await child.exited).toBe(0);
  t.stale(pending); expect(t.sweep()).toEqual([pending]); expect(existsSync(pending)).toBe(false);
});
