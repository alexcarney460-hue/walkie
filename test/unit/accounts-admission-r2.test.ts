// Synthetic admission regressions: no real provider, login, daemon or network.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService, type VaultSource } from "../../src/accounts/service.ts";
import { getUsageJson, USAGE_URLS, UsageHttpError } from "../../src/accounts/http.ts";
import { writeMark, writeSessionReading } from "../../src/accounts/leases.ts";
import type { VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { AccountUsage } from "../../src/protocol/accounts.ts";
import { grantLease, probeLease, NonceBook } from "../../src/daemon/vault-lease.ts";
import { ephemeralKey } from "../../src/accounts/vault/seal.ts";
import { makeCore } from "../helpers/core.ts";
import { createTeam, tnode } from "../helpers/events.ts";
import { makeFakeHome } from "../helpers/accounts.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const id = "b".repeat(24);
const gen = "a".repeat(16);
const otherGen = "c".repeat(16);
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
function dir() {
  const root = mkdtempSync(join(tmpdir(), "walk201-admit-r2-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function entry(at: number): VaultEntry {
  return { id, provider: "codex", label: "fixture", plan: null, policy: "own", share_with: [],
    created_at: at - 1000, expires_at: null, home: "/nonexistent/synthetic-codex-home", linked: false,
    gen, home_at: at - 1000, personal: false };
}
const usage = (at: number, state: "ok" | "relogin" = "ok"): AccountUsage => ({ at, state,
  reason: state === "relogin" ? "login_expired" : null, source: "api", until: null,
  windows: [{ kind: "session", scope: null, window_s: 18000, used_pct: 20, resets_at: at + 3600000 }] });
const mark = (at: number, generation = gen, strikes = 2) => ({ state: "relogin" as const,
  until: null, at, reason: "named_refusal", gen: generation, strikes });

test("M2 arbitrary body text is absent from diagnostics", async () => {
  const body = "<html>Synthetic Person; fixture-account-123; confidential detail</html>";
  const fetch = async () => new Response(body, { headers: { "content-type": "text/html" } });
  const err = await getUsageJson(fetch, USAGE_URLS.codex, {}, "synthetic-unused").catch((e: UsageHttpError) => e);
  expect(err).toBeInstanceOf(UsageHttpError);
  expect((err as UsageHttpError).diagnostic).toBe("HTTP 200; content-type text/html");
});

test("M2 eventual service logs contain no arbitrary provider body text", async () => {
  const body = "<html>Synthetic Person; fixture-account-123; confidential detail</html>";
  const fetch = async () => new Response(body, { headers: { "content-type": "text/html" } });
  const root = dir(); const home = makeFakeHome(join(root, "user"));
  const wh = join(root, "walkie"); mkdirSync(wh);
  const logs: unknown[] = [];
  const svc = new AccountsService(wh, { ...quiet, warn: (event, fields) => logs.push({ event, fields }) }, () => {}, { home, fetch });
  cleanups.push(() => svc.stop());
  svc.observe([{ agent: "fixture", runtime: "codex" }]);
  await svc.tick();
  const encoded = JSON.stringify(logs);
  expect(encoded).toContain("account_usage_failed");
  expect(encoded).toContain("HTTP 200; content-type text/html");
  for (const text of [body, "Synthetic Person", "fixture-account-123", "confidential detail"]) expect(encoded).not.toContain(text);
});

function lender() {
  const person = tnode("maren"); const { team, create } = createTeam(person);
  const core = makeCore(person, team, cleanups); core.ingest(create, "local");
  (core as unknown as { log: typeof quiet }).log = quiet;
  const at = Date.now(); let current = entry(at); let reads = 0;
  const vault: VaultSource = { list: () => [current], claudeToken: async () => { throw new Error("unused"); },
    codexAccess: () => { reads++; return { json: JSON.stringify({ synthetic_fixture: true }), expiresAt: at + 86400000 }; } };
  const caller = { login: person.login, handle: "maren", role: "owner" as const };
  const deps = { vault, sharing: false, nonces: new NonceBook(), roomLeft: () => 80 };
  const snapshot = (state: "ok" | "relogin", generation: string | null = gen, atUsage = at, superseded = false) => {
    core.accounts = { at, accounts: [{ id, provider: "codex", label: "fixture", plan: null, agents: [], last_seen: at,
      usage: usage(atUsage, state), vault: { policy: "own", ...(generation ? { gen: generation } : {}) },
      ...(superseded ? { vault_needs_import: true as const } : {}) }] };
  };
  const grant = (crossPerson = false) => {
    const key = ephemeralKey();
    return grantLease(core, crossPerson ? { ...deps, teamPolicy: () => "company" as const } : deps, "synthetic-peer",
      crossPerson ? { login: "fixture-other", handle: "rowan", role: "member" } : caller,
      { account: id, epk: key.publicKey, nonce: crypto.randomUUID().replaceAll("-", ""), ts: at }, at);
  };
  return { core, at, deps, caller, snapshot, grant, reads: () => reads, replace: () => { current = { ...current, gen: otherGen, created_at: at + 1 }; } };
}

test.each([false, true])("M3 current relogin snapshot fences the lender (cross-person=%s)", async (cross) => {
  const f = lender(); f.snapshot("relogin");
  await expect(f.grant(cross)).rejects.toMatchObject({ code: "relogin" });
  expect(f.reads()).toBe(0);
});

test("M3 a durable current mark fences a healthy or missing snapshot immediately", async () => {
  const f = lender(); f.snapshot("ok");
  writeMark(f.core.paths.home, id, mark(f.at - 3 * 86400000), f.at);
  await expect(f.grant()).rejects.toMatchObject({ code: "relogin" });
  f.core.accounts = null;
  await expect(f.grant()).rejects.toMatchObject({ code: "relogin" });
  await expect(probeLease(f.core, f.deps, "synthetic-peer", f.caller, { account: id, provider: "codex" }, f.at))
    .rejects.toMatchObject({ code: "unavailable" });
  expect(f.reads()).toBe(0);
});

test("M3 healthy, other-generation, unversioned and first-strike controls still lend", async () => {
  const f = lender(); f.snapshot("ok"); await expect(f.grant()).resolves.toMatchObject({ provider: "codex" });
  f.snapshot("relogin", otherGen); writeMark(f.core.paths.home, id, mark(f.at, otherGen), f.at);
  await expect(f.grant()).resolves.toMatchObject({ provider: "codex" });
  f.snapshot("relogin", null); // no assertion of current credential identity
  await expect(f.grant()).resolves.toMatchObject({ provider: "codex" });
  f.snapshot("ok"); writeMark(f.core.paths.home, id, { ...mark(f.at), reason: "generic_401", strikes: 1 }, f.at);
  await expect(f.grant()).resolves.toMatchObject({ provider: "codex" });
});

test("M3 old current-generation refusals remain fenced; replacement and superseded controls", async () => {
  const f = lender(); f.snapshot("relogin", gen, f.at - 3 * 86400000);
  await expect(f.grant()).rejects.toMatchObject({ code: "relogin" });
  f.replace(); // stale snapshot still names the old generation
  await expect(f.grant()).resolves.toMatchObject({ provider: "codex" });
  f.snapshot("ok", otherGen, f.at, true);
  await expect(f.grant()).rejects.toMatchObject({ code: "superseded" });
});

test("M3 a refusal arriving during credential read prevents the final handout", async () => {
  const f = lender(); f.snapshot("ok");
  const original = f.deps.vault.codexAccess!;
  f.deps.vault = { ...f.deps.vault, codexAccess: (account, at) => {
    const access = original(account, at); writeMark(f.core.paths.home, id, mark(f.at), f.at); return access;
  } };
  await expect(f.grant()).rejects.toMatchObject({ code: "relogin" });
  expect(f.reads()).toBe(1);
});

test.each([false, true])("M3 current marks block demand and scheduled renewal (scheduled=%s)", async (scheduled) => {
  const root = dir(); const wh = join(root, "walkie"); mkdirSync(wh);
  let at = Date.now(); let current = entry(at); let launches = 0;
  const svc = new AccountsService(wh, quiet, () => {}, { home: join(root, "user"), clock: () => at,
    fetch: async () => new Response("{}", { status: 500 }), poolOn: () => scheduled,
    vault: { list: () => [current], claudeToken: async () => "unused", codexExpiry: () => at + 3600000 },
    codexAppServer: async () => { launches++; return { request: async () => ({}), notify() {}, close() {} }; } });
  cleanups.push(() => svc.stop()); svc.syncVault();
  writeSessionReading(wh, id, usage(at), at, gen);
  writeMark(wh, id, mark(at - 3 * 86400000), at);
  const attempt = async () => { if (scheduled) await svc.tick(); else svc.renewCodex(id); await Bun.sleep(5); };
  await attempt(); expect(launches).toBe(0);
  expect(svc.roomLeft(id, at)).toBeNull();
  current = { ...current, gen: otherGen, created_at: at + 1 }; at += 3600001; svc.syncVault();
  await attempt(); expect(launches).toBe(1);
});
