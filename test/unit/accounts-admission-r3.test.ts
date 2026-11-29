// Synthetic admission regressions (walk201 r3): no real provider, login, daemon or network.
// A vault row from before credential generations keeps gen "" (vault.ts:119 adds the column with DEFAULT ''; nothing
// backfills it). "" is that row's generation: marks, the lender and a restart must treat it like any other.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService, vaultOf, type VaultSource } from "../../src/accounts/service.ts";
import { readMarks, refusalMark, writeMark, type Mark } from "../../src/accounts/leases.ts";
import type { VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { AccountUsage } from "../../src/protocol/accounts.ts";
import { grantLease, probeLease, NonceBook } from "../../src/daemon/vault-lease.ts";
import { ephemeralKey } from "../../src/accounts/vault/seal.ts";
import { makeCore } from "../helpers/core.ts";
import { createTeam, tnode } from "../helpers/events.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const id = "b".repeat(24);
const legacy = "";
const newGen = "c".repeat(16);
const DAY = 86_400_000;
const TOKEN = ("sk" + "-ant-oat01-FAKEHANDOUTTOKEN0123456789abcdefghijk");
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
function dir() {
  const root = mkdtempSync(join(tmpdir(), "walk201-admit-r3-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function entry(at: number, gen = legacy, provider: "codex" | "claude" = "codex"): VaultEntry {
  return { id, provider, label: "fixture", plan: null, policy: "own", share_with: [],
    created_at: at - 1000, expires_at: null, home: provider === "codex" ? "/nonexistent/synthetic-codex-home" : null, linked: false,
    gen, home_at: at - 1000, personal: false };
}
const usage = (at: number, state: "ok" | "relogin" = "ok"): AccountUsage => ({ at, state,
  reason: state === "relogin" ? "login_expired" : null, source: "api", until: null,
  windows: [{ kind: "session", scope: null, window_s: 18000, used_pct: 20, resets_at: at + 3600000 }] });
/** The mark the meter, the wrapper and the session log leave for a confirmed named refusal (one shared rule);
 *  null = a credential that could not be identified (no generation). */
const named = (at: number, gen: string | null = legacy) =>
  refusalMark(undefined, gen ?? undefined, { at, reason: "named_refusal", confirmed: true }) as Mark;

function lender(provider: "codex" | "claude" = "codex", gen = legacy) {
  const person = tnode("maren"); const { team, create } = createTeam(person);
  const core = makeCore(person, team, cleanups); core.ingest(create, "local");
  (core as unknown as { log: typeof quiet }).log = quiet;
  const at = Date.now(); let current = entry(at, gen, provider); let reads = 0;
  const vault: VaultSource = { list: () => [current], claudeToken: async () => { reads++; return TOKEN; },
    codexAccess: () => { reads++; return { json: JSON.stringify({ synthetic_fixture: true }), expiresAt: at + DAY }; } };
  const caller = { login: person.login, handle: "maren", role: "owner" as const };
  const deps = { vault, sharing: false, nonces: new NonceBook(), roomLeft: () => 80 };
  // What this machine's service publishes for the entry (vaultOf: no gen on the wire for a "" row).
  const snapshot = (state: "ok" | "relogin", published: VaultEntry | null = current) => {
    core.accounts = { at, accounts: [{ id, provider, label: "fixture", plan: null, agents: [], last_seen: at,
      usage: usage(at, state), ...(published ? { vault: vaultOf(published) } : {}) }] };
  };
  const grant = (crossPerson = false) => {
    const key = ephemeralKey();
    return grantLease(core, crossPerson ? { ...deps, teamPolicy: () => "company" as const } : deps, "synthetic-peer",
      crossPerson ? { login: "fixture-other", handle: "rowan", role: "member" } : caller,
      { account: id, epk: key.publicKey, nonce: crypto.randomUUID().replaceAll("-", ""), ts: at }, at);
  };
  return { core, at, deps, caller, snapshot, grant, reads: () => reads, current: () => current,
    reimport: () => { current = { ...current, gen: newGen, created_at: at + 1 }; } };
}

test("r3: the shared refusal rule keeps a legacy row's generation on its mark", () => {
  const at = Date.now();
  expect(named(at).gen).toBe(legacy);
  expect(refusalMark(undefined, legacy, { at, reason: "generic_401", confirmed: false })?.gen).toBe(legacy);
  // Unchanged: a credential that could not be identified still gets an unversioned mark.
  expect("gen" in named(at, null)).toBe(false);
  // A named refusal already on the legacy generation is left alone, as on any other generation.
  expect(refusalMark(named(at), legacy, { at: at + 1, reason: "generic_401", confirmed: false })).toBeNull();
});

test.each([false, true])("r3: a legacy row's confirmed named refusal fences the lender (cross-person=%s)", async (cross) => {
  const f = lender(); f.snapshot("ok");
  writeMark(f.core.paths.home, id, named(f.at), f.at);
  await expect(f.grant(cross)).rejects.toMatchObject({ code: "relogin" });
  f.core.accounts = null; // no snapshot at all: the mark alone fences
  await expect(f.grant(cross)).rejects.toMatchObject({ code: "relogin" });
  await expect(probeLease(f.core, f.deps, "synthetic-peer", f.caller, { account: id, provider: "codex" }, f.at))
    .rejects.toMatchObject({ code: "unavailable" });
  expect(f.reads()).toBe(0);
});

test.each([false, true])("r3: a legacy row's current relogin snapshot fences the lender (cross-person=%s)", async (cross) => {
  const f = lender(); f.snapshot("relogin");
  expect(f.core.accounts?.accounts[0]?.vault?.gen).toBeUndefined(); // as published for a "" row
  await expect(f.grant(cross)).rejects.toMatchObject({ code: "relogin" });
  expect(f.reads()).toBe(0);
});

test("r3: a legacy row's relogin mark lasts until its credential changes, as a gen-bearing one does", () => {
  const root = dir(); const at = Date.now();
  writeMark(root, id, named(at), at);
  writeMark(root, "d".repeat(24), named(at, "a".repeat(16)), at);
  const later = readMarks(root, at + 9 * DAY); // past the 8-day bound on unversioned marks
  expect(later[id]?.gen).toBe(legacy);
  expect(later["d".repeat(24)]?.gen).toBe("a".repeat(16));
});

test("r3: legacy controls still lend (healthy, first strike, re-imported, no vault metadata, older unversioned mark)", async () => {
  const f = lender(); f.snapshot("ok");
  await expect(f.grant()).resolves.toMatchObject({ provider: "codex" });
  writeMark(f.core.paths.home, id, refusalMark(undefined, legacy, { at: f.at, reason: "generic_401", confirmed: false }) as Mark, f.at);
  await expect(f.grant()).resolves.toMatchObject({ provider: "codex" }); // one unconfirmed strike excludes nothing
  // The old row's mark and a stale snapshot of it do not apply to the re-imported credential.
  const old = f.current(); writeMark(f.core.paths.home, id, named(f.at), f.at); f.snapshot("relogin", old); f.reimport();
  await expect(f.grant()).resolves.toMatchObject({ provider: "codex" });
  // Disclosed limits, unchanged from r2: a snapshot row with no vault metadata names no credential, and a mark an
  // older daemon wrote without a generation is not bound to the "" row (the meter's next refusal re-marks it with "").
  const g = lender(); g.snapshot("relogin", null);
  await expect(g.grant()).resolves.toMatchObject({ provider: "codex" });
  const h = lender(); h.snapshot("ok"); writeMark(h.core.paths.home, id, named(h.at, null), h.at);
  await expect(h.grant()).resolves.toMatchObject({ provider: "codex" });
});

test("r3: a legacy row keeps its reading and mark across a restart; reserve and renewal honour the mark", async () => {
  const root = dir(); const wh = join(root, "walkie"); mkdirSync(wh);
  let at = Date.now(); let current = entry(at); let launches = 0;
  // accounts.json as a daemon saves a "" vault row (service.ts save: gen "" is kept on the row).
  writeFileSync(join(wh, "accounts.json"), JSON.stringify({ version: 1, records: [{ id, provider: "codex", label: "fixture", plan: null,
    dir: current.home, is_default: false, last_seen: at, vault: true, gen: legacy, reading: usage(at) }] }), { mode: 0o600 });
  const start = () => {
    const svc = new AccountsService(wh, quiet, () => {}, { home: join(root, "user"), clock: () => at,
      fetch: async () => new Response("{}", { status: 500 }), poolOn: () => false,
      vault: { list: () => [current], claudeToken: async () => "unused", codexExpiry: () => at + 3600000 },
      codexAppServer: async () => { launches++; return { request: async () => ({}), notify() {}, close() {} }; } });
    cleanups.push(() => svc.stop()); svc.syncVault(); return svc;
  };
  const first = start();
  expect(first.roomLeft(id, at)).toBe(80); // the saved reading was kept: the row was not taken for a replacement
  writeMark(wh, id, named(at), at);
  expect(first.roomLeft(id, at)).toBeNull();
  first.renewCodex(id); await Bun.sleep(5); expect(launches).toBe(0);
  first.stop();
  const second = start(); // a daemon restart
  expect(readMarks(wh, at)[id]?.gen).toBe(legacy);
  expect(second.roomLeft(id, at)).toBeNull();
  second.renewCodex(id); await Bun.sleep(5); expect(launches).toBe(0);
  // Control: a re-import gives the row a new generation; the legacy mark no longer applies.
  current = { ...current, gen: newGen, created_at: at + 1 }; at += 3600001; second.syncVault();
  second.renewCodex(id); await Bun.sleep(5); expect(launches).toBe(1);
});

test("r3 (Kimi LOW 3 / Muse L-1): the lender fence is provider-agnostic; a Claude row is refused before its token is read", async () => {
  const gen = "a".repeat(16);
  const f = lender("claude", gen); f.snapshot("ok");
  await expect(f.grant()).resolves.toMatchObject({ owner: "maren", gen }); // control: a healthy Claude row lends
  expect(f.reads()).toBe(1);
  writeMark(f.core.paths.home, id, named(f.at, gen), f.at);
  await expect(f.grant()).rejects.toMatchObject({ code: "relogin" });
  const g = lender("claude", gen); g.snapshot("relogin");
  await expect(g.grant()).rejects.toMatchObject({ code: "relogin" });
  expect(f.reads() + g.reads()).toBe(1);
});
