import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import * as claudeAdapter from "../../src/accounts/adapters/claude.ts";
import { identifyClaude, type KeychainReader } from "../../src/accounts/adapters/claude.ts";
import { readMarks, writeMark } from "../../src/accounts/leases.ts";
import type { VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { FetchLike } from "../../src/accounts/http.ts";
import { fixture, makeFakeHome } from "../helpers/accounts.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const vaultToken = "synthetic-vault-token";
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }
const fileOr = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return "absent"; } };
function setup(profile = false) {
  const root = mkdtempSync(join(tmpdir(), "walk201-r10-direct-")); roots.push(root);
  // Events are recorded as "<event>" or "<event>:<cause>" (round 12: the stale-drop log names its cause).
  const logged: string[] = [];
  const record = (event: string, fields?: Record<string, unknown>) => { logged.push(typeof fields?.cause === "string" ? `${event}:${fields.cause}` : event); };
  const log = { debug() {}, info: record, warn: record, error: record };
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const dir = profile ? join(home, "workingA") : join(home, ".claude");
  if (profile) { mkdirSync(dir); writeFileSync(join(dir, ".claude.json"), readFileSync(join(home, ".claude.json"))); }
  const file = join(dir, ".credentials.json");
  const raw = readFileSync(join(home, ".claude", ".credentials.json"), "utf8");
  writeFileSync(file, raw, { mode: 0o600 }); chmodSync(file, 0o600);
  const login = { provider: "claude" as const, dir, isDefault: !profile };
  const ident = identifyClaude(login, home)!;
  let clock = Date.now(); let publishes = 0;
  let entry: VaultEntry = { id: ident.id, provider: "claude", label: ident.label, plan: ident.plan, policy: "local", share_with: [],
    created_at: clock, expires_at: clock + 100 * 86_400_000, home: null, linked: true, gen: "vault-generation-a", home_at: clock, personal: false };
  let keychain: KeychainReader = async () => raw;
  let directReply: () => Promise<Response> = async () => Response.json({ five_hour: { utilization: 23 } });
  let vaultReply = () => Response.json({ five_hour: { utilization: 67 } });
  const calls: string[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const who = new Headers(init?.headers).get("Authorization") === `Bearer ${vaultToken}` ? "vault" : "direct";
    calls.push(who); return who === "vault" ? vaultReply() : directReply();
  };
  const svc = new AccountsService(walkieHome, log, () => { publishes++; }, { home, clock: () => clock, fetch,
    keychain: (...args) => keychain(...args), vault: { list: () => [entry], claudeToken: async () => vaultToken } });
  const observe = () => svc.observe([{ agent: "fixture", runtime: "claude-code", ...(profile ? { login_dir: dir } : {}) }]);
  svc.syncVault(); observe();
  const replace = () => {
    const cred = JSON.parse(raw); cred.claudeAiOauth.refreshToken = "synthetic-replacement-refresh";
    const replacement = JSON.stringify(cred); writeFileSync(file, replacement); keychain = async () => replacement;
  };
  const reassign = (path: string) => writeFileSync(path, JSON.stringify({ oauthAccount: { accountUuid: "another-account-b", organizationUuid: "another-org-b" } }));
  // Everything a stale tick must leave alone (round 11): the account's snapshot entry, publishes, the vault-token
  // request count, accounts.json and account-marks.json bytes.
  const untouched = () => ({ account: JSON.stringify(svc.snapshot().accounts.find((a) => a.id === ident.id)), publishes,
    vaultCalls: calls.filter((c) => c === "vault").length, saved: fileOr(join(walkieHome, "accounts.json")), marks: fileOr(join(walkieHome, "account-marks.json")) });
  return { home, walkieHome, dir, file, raw, svc, entry, ident, calls, observe, replace, reassign, logged, untouched,
    now: () => clock, usage: () => svc.snapshot().accounts.find((a) => a.id === ident.id)?.usage, publishes: () => publishes,
    tick: async () => { clock += 6 * 60_000; await svc.tick(); },
    setKeychain: (f: KeychainReader) => { keychain = f; }, setDirect: (f: () => Promise<Response>) => { directReply = f; },
    setVault: (f: () => Response) => { vaultReply = f; }, setGen: (gen: string) => { entry = { ...entry, gen }; } };
}

for (const defaultState of ["absent", "other"] as const) test(`R10 profile: workingA survives observe/sync/tick with default ${defaultState}`, async () => {
  const t = setup(true);
  if (defaultState === "absent") rmSync(join(t.home, ".claude.json")); else t.reassign(join(t.home, ".claude.json"));
  await t.svc.tick();
  expect(t.usage()).toMatchObject({ via: "direct", windows: [{ used_pct: 23 }] });
  const saved = readFileSync(join(t.walkieHome, "accounts.json"), "utf8"); const count = t.publishes();
  for (let i = 0; i < 3; i++) { t.observe(); t.svc.syncVault(); }
  expect(t.publishes()).toBe(count);
  expect(readFileSync(join(t.walkieHome, "accounts.json"), "utf8")).toBe(saved);
  await t.tick(); expect(t.usage()?.via).toBe("direct");
  expect(t.svc.snapshot().accounts.filter((a) => a.id === t.ident.id)).toHaveLength(1);
  t.reassign(join(t.dir, ".claude.json")); await t.tick(); expect(t.usage()?.via).toBe("vault");
  writeFileSync(join(t.dir, ".claude.json"), JSON.stringify(fixture("claude.json"))); t.observe(); await t.tick();
  expect(t.usage()?.via).toBe("direct");
  rmSync(join(t.dir, ".claude.json")); await t.tick(); expect(t.usage()?.via).toBe("vault");
});

for (const race of ["identity-during-keychain", "replacement-in-flight", "replacement-after-read", "keychain-replacement-in-flight"] as const) {
  test(`R10 fence: ${race} cannot apply stale direct usage or alter the vault mark`, async () => {
    const t = setup();
    const mark = { state: "relogin" as const, until: null, at: t.now(), reason: "named_refusal" as const, strikes: 2, gen: t.entry.gen };
    writeMark(t.walkieHome, t.ident.id, mark, t.now());
    const entered = deferred<void>(); const response = deferred<Response>(); const credential = deferred<string>();
    if (race === "keychain-replacement-in-flight") rmSync(t.file);
    if (race === "identity-during-keychain") {
      rmSync(t.file); t.setKeychain(async () => { entered.resolve(); return credential.promise; });
    } else t.setDirect(async () => {
      if (race === "replacement-after-read") t.replace();
      entered.resolve(); return response.promise;
    });
    const pending = t.svc.tick(); await entered.promise;
    if (race === "identity-during-keychain") t.reassign(join(t.home, ".claude.json"));
    if (race === "replacement-in-flight") { t.replace(); t.observe(); t.svc.syncVault(); }
    if (race === "keychain-replacement-in-flight") {
      const raw = JSON.parse(t.raw); raw.claudeAiOauth.refreshToken = "synthetic-keychain-replacement";
      t.setKeychain(async () => JSON.stringify(raw));
    }
    // Round 11 (lead ruling on Codex R10 HIGH): from here the direct result is stale, and the tick must END: no
    // vault-token request, no reading, no mark change, no save, no publish; only the stale-drop log line.
    const before = t.untouched(); const logged = t.logged.length;
    if (race === "identity-during-keychain") credential.resolve(t.raw);
    else response.resolve(Response.json({ five_hour: { utilization: 99 } }));
    await pending;
    expect(t.untouched()).toEqual(before);
    expect(t.logged.slice(logged)).toEqual(["account_poll_dropped_stale_credential:direct_credential_changed"]);
    // Marks mask usage in snapshot, so remove only the fixture mark before inspecting the production snapshot.
    expect(readMarks(t.walkieHome, t.now())[t.ident.id]).toEqual(mark);
    writeMark(t.walkieHome, t.ident.id, null, t.now());
    expect(t.usage()?.windows.some((w) => w.used_pct === 99)).toBe(false);
    if (race === "identity-during-keychain") expect(t.usage()?.via).not.toBe("direct");
  });
}

// Round 11: the tick after a stale direct result decides afresh. The direct login now identifies as another account
// (or is gone): the vault copy is metered. The same account with a new, working credential: metered directly.
for (const next of ["another-account", "absent", "new-credential"] as const) test(`R11 next tick after a stale direct result: ${next}`, async () => {
  const t = setup();
  const entered = deferred<void>(); const response = deferred<Response>();
  t.setDirect(async () => { entered.resolve(); return response.promise; });
  const pending = t.svc.tick(); await entered.promise;
  t.replace(); // the credential changes while the direct request is in flight
  response.resolve(Response.json({ five_hour: { utilization: 99 } }));
  await pending;
  expect(t.logged).toContain("account_poll_dropped_stale_credential:direct_credential_changed");
  expect(t.calls).toEqual(["direct"]);
  expect(t.usage()?.windows?.some((w) => w.used_pct === 99) ?? false).toBe(false);
  if (next === "another-account") t.reassign(join(t.home, ".claude.json"));
  if (next === "absent") rmSync(join(t.home, ".claude.json"));
  t.setDirect(async () => Response.json({ five_hour: { utilization: 31 } }));
  await t.tick();
  if (next === "new-credential") {
    expect(t.calls).toEqual(["direct", "direct"]);
    expect(t.usage()).toMatchObject({ via: "direct", state: "ok", windows: [{ used_pct: 31 }] });
  } else {
    expect(t.calls).toEqual(["direct", "vault"]);
    expect(t.usage()).toMatchObject({ via: "vault", state: "ok", windows: [{ used_pct: 67 }] });
  }
  expect(readMarks(t.walkieHome, t.now())[t.ident.id]).toBeUndefined();
});

// Round 12 (lead ruling on Codex R11 HIGH): the poll read a fingerprinted FILE-backed credential; between the post-reply
// re-read and the final synchronous check the file is removed or replaced by one that cannot be fingerprinted. The final
// fingerprint is null, which contradicts the credential the poll read: that tick ends with nothing applied.
for (const change of ["removed", "unfingerprintable"] as const) test(`R12 final check: a file-backed credential ${change} after the post-reply re-read ends the tick`, async () => {
  const t = setup();
  const original = claudeAdapter.readClaudeToken; let reads = 0;
  let before: ReturnType<typeof t.untouched> | undefined; let logged = 0;
  const spy = spyOn(claudeAdapter, "readClaudeToken").mockImplementation(async (...args: Parameters<typeof original>) => {
    // The first read is the poll's own: the tick's pre-poll phase is over, so this is the baseline the poll must keep.
    if (++reads === 1) { before = t.untouched(); logged = t.logged.length; }
    const result = await original(...args);
    if (reads === 2) { // the post-reply re-read has just answered; the final synchronous check comes next
      if (change === "removed") rmSync(t.file);
      else { const cred = JSON.parse(t.raw); delete cred.claudeAiOauth.refreshToken; writeFileSync(t.file, JSON.stringify(cred)); }
    }
    return result;
  });
  try {
    await t.svc.tick();
    expect(reads).toBe(2);
    expect(t.calls).toEqual(["direct"]);
    if (!before) throw new Error("the poll never read the credential");
    expect(t.untouched()).toEqual(before);
    expect(t.logged.slice(logged)).toEqual(["account_poll_dropped_stale_credential:direct_credential_changed"]);
    expect(t.usage()?.windows?.some((w) => w.used_pct === 23) ?? false).toBe(false);
  } finally { spy.mockRestore(); }
});

// Round 12 (lead ruling on Kimi R11 INFO 1): a Keychain that answers the poll's read but not the post-reply re-read drops
// that tick AND parks the Keychain like a first-read failure, so the next tick takes the unreadable-login vault fallback.
test("R12 Keychain: unavailable on the post-reply re-read drops tick 1; tick 2 meters through the vault", async () => {
  const t = setup(); rmSync(t.file);
  let reads = 0; let before: ReturnType<typeof t.untouched> | undefined; let logged = 0;
  // The first Keychain read is the poll's own (the tick's pre-poll phase is over): the baseline the poll must keep.
  t.setKeychain(async () => { if (++reads === 1) { before = t.untouched(); logged = t.logged.length; return t.raw; } return "unavailable"; });
  await t.svc.tick();
  expect(reads).toBe(2);
  expect(t.calls).toEqual(["direct"]);
  if (!before) throw new Error("the poll never read the Keychain");
  expect(t.untouched()).toEqual(before);
  expect(t.logged.slice(logged)).toEqual(["account_poll_dropped_stale_credential:direct_credential_changed"]);
  await t.tick();
  expect(t.calls).toEqual(["direct", "vault"]);
  expect(t.usage()).toMatchObject({ via: "vault", state: "ok", windows: [{ used_pct: 67 }] });
  expect(readMarks(t.walkieHome, t.now())[t.ident.id]).toBeUndefined();
});

// Round 12 (Kimi R11 INFO 2): the existing drop, a vault generation that changed under the vault poll, says so.
test("R12 cause: a vault generation changed under the vault poll is dropped as generation_changed", async () => {
  const t = setup(); t.reassign(join(t.home, ".claude.json")); // no direct login: the vault copy is polled
  const entered = deferred<void>(); const response = deferred<Response>();
  t.setVault((() => { entered.resolve(); return response.promise; }) as unknown as () => Response);
  const logged = t.logged.length;
  const pending = t.svc.tick(); await entered.promise;
  t.setGen("vault-generation-b"); t.svc.syncVault();
  response.resolve(Response.json({ five_hour: { utilization: 67 } }));
  await pending;
  expect(t.calls).toEqual(["vault"]);
  expect(t.logged.slice(logged)).toContain("account_poll_dropped_stale_credential:generation_changed");
  expect(t.usage()?.windows?.some((w) => w.used_pct === 67) ?? false).toBe(false);
});

for (const failure of [401, 403, 429, "keychain"] as const) {
  for (const prior of [false, true]) test(`R10 fallback: ${failure}, prior=${prior}`, async () => {
    const t = setup();
    if (prior) { await t.svc.tick(); expect(t.usage()?.via).toBe("direct"); }
    if (failure === "keychain") { rmSync(t.file); t.setKeychain(async () => "unavailable"); }
    else t.setDirect(async () => new Response("{}", { status: failure }));
    await t.tick();
    expect(t.calls.at(-1)).toBe("vault");
    expect(t.usage()).toMatchObject({ via: "vault", state: "ok", windows: [{ used_pct: 67 }] });
    expect(readMarks(t.walkieHome, t.now())[t.ident.id]).toBeUndefined();
  });
}

test("R10 fallback: both meters fail, keep old time and failure evidence without a vault refusal", async () => {
  const t = setup(); await t.svc.tick(); const at = t.usage()?.at;
  t.setDirect(async () => new Response("{}", { status: 429 })); t.setVault(() => new Response("{}", { status: 500 }));
  await t.tick();
  expect(t.calls.slice(-2)).toEqual(["direct", "vault"]);
  expect(t.usage()).toMatchObject({ at, via: "direct", check_reason: "http_error" });
  expect(readMarks(t.walkieHome, t.now())[t.ident.id]).toBeUndefined();
  const calls = t.calls.length; await t.svc.tick(); expect(t.calls.length).toBe(calls);
});

test("R10 fallback: direct Retry-After is honored while the working vault keeps metering", async () => {
  const t = setup(); await t.svc.tick();
  t.setDirect(async () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } }));
  await t.tick(); expect(t.calls.slice(-2)).toEqual(["direct", "vault"]);
  const attempts = t.calls.filter((c) => c === "direct").length;
  await t.tick(); expect(t.calls.filter((c) => c === "direct")).toHaveLength(attempts);
  expect(t.usage()).toMatchObject({ via: "vault", windows: [{ used_pct: 67 }] });
});

for (const keychain of [false, true]) test(`R10 fallback: a replaced direct credential starts its own failure backoff (keychain=${keychain})`, async () => {
  const t = setup(); await t.svc.tick();
  if (keychain) rmSync(t.file);
  t.setDirect(async () => new Response("{}", { status: 500 })); await t.tick();
  t.replace(); if (keychain) rmSync(t.file); await t.tick();
  const attempts = t.calls.filter((c) => c === "direct").length;
  await t.tick(); expect(t.calls.filter((c) => c === "direct")).toHaveLength(attempts + 1);
});

test("R10 fallback: Keychain credential replacement clears the direct Retry-After hold", async () => {
  const t = setup(); rmSync(t.file); await t.svc.tick();
  t.setDirect(async () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } })); await t.tick();
  t.replace(); rmSync(t.file);
  t.setDirect(async () => Response.json({ five_hour: { utilization: 11 } }));
  await t.tick(); expect(t.usage()).toMatchObject({ via: "direct", windows: [{ used_pct: 11 }] });
});

test("R10 direct: an explicit refresh after success measures the own login again", async () => {
  const t = setup(); await t.svc.tick();
  t.setDirect(async () => Response.json({ five_hour: { utilization: 11 } }));
  expect(t.svc.refresh(t.ident.id)).toBe("scheduled"); await t.svc.tick();
  expect(t.usage()).toMatchObject({ via: "direct", windows: [{ used_pct: 11 }] });
});
