import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import { codexFingerprint } from "../../src/accounts/vault/import.ts";
import { claudeFingerprint, claudeFingerprintFrom } from "../../src/accounts/adapters/claude.ts";
import { codexIdentityFrom } from "../../src/accounts/adapters/codex.ts";
import { passiveCodexReading } from "../../src/accounts/adapters/codex.ts";
import { writeLedgerFile } from "../../src/accounts/store.ts";
import { readMarks, readSessionReadings, writeMark, writeSessionReading } from "../../src/accounts/leases.ts";
import { codexAccessToken, fakeFetch, fixture, makeFakeHome } from "../helpers/accounts.ts";
import { USAGE_URLS } from "../../src/accounts/http.ts";
import { pollAccount } from "../../src/accounts/poll.ts";
import { loginFor } from "../../src/accounts/service.ts";
import { ClaudeWatcher, CodexWatcher } from "../../src/switch/watch.ts";
import { select, type Candidate } from "../../src/accounts/select.ts";
import { savedClocks, savedReadings } from "../../src/switch/accounts.ts";
import { candidatesFrom } from "../../src/switch/accounts.ts";
import type { VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { Logger } from "../../src/daemon/logger.ts";
import { mergeFleetAccounts } from "../../src/protocol/fleet.ts";
import { AccountsSnapshot, type AccountView, type AccountUsage } from "../../src/protocol/accounts.ts";

const now = Date.UTC(2026, 9, 19, 17, 45);
const id = "aaaaaaaaaaaaaaaaaaaaaaaa";
const old = { at: now - 60_000, state: "exhausted" as const, reason: "limit_reached" as const, source: "api" as const,
  windows: [{ kind: "weekly" as const, used_pct: 100, resets_at: now + 4 * 86_400_000, window_s: 604_800, scope: null }], until: now + 4 * 86_400_000 };
const entry = (gen: string): VaultEntry => ({ id, provider: "claude", label: "Claude account", plan: null,
  policy: "local", share_with: [], created_at: now - 86_400_000, expires_at: now + 100 * 86_400_000,
  home: null, linked: false, gen, home_at: now - 86_400_000, personal: false });
const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("a newly imported credential discards saved usage, hold, reset, and session mark", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-live-")); roots.push(root);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  writeFileSync(join(walkieHome, "accounts.json"), JSON.stringify({ version: 1, records: [{ id, provider: "claude", label: "Claude account", plan: null,
    dir: `vault:${id}`, is_default: false, last_seen: now - 60_000, vault: true, reading: old,
    clock: [{ kind: "weekly", scope: null, window_s: 604_800, resets_at: old.until, observed_at: old.at, exhausted: true, source: "api" }] }] }));
  writeLedgerFile(join(walkieHome, "reset-attempts.json"), { attemptRows: [], holds: new Map([[id, { not_before: now + 60_000, backoff_ms: 60_000 }]]), keychainBlockedUntil: 0, recovery: null });
  writeMark(walkieHome, id, { state: "relogin", until: null, at: now - 60_000, reason: "token_refused", strikes: 2 }, now);
  writeSessionReading(walkieHome, id, old, now);
  const svc = new AccountsService(walkieHome, log, () => undefined, { clock: () => now, poll: false, vault: { list: () => [entry("newgen")], claudeToken: async () => "fixture" } });
  svc.syncVault();
  const account = svc.snapshot().accounts.find((a) => a.id === id)!;
  expect(account.usage?.state === "exhausted" || account.usage?.state === "relogin").toBe(false);
  expect(account.usage?.reason).toBe("reading_now");
  expect(account.clock ?? []).toHaveLength(0);
});

test("same-ID Claude refresh credential change clears the mark and hold and polls now, keeping the reading (round 6 ruling)", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-r5-claude-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const f = fakeFetch();
  let clock = Date.now();
  chmodSync(join(home, ".claude", ".credentials.json"), 0o600);
  f.respond.set(USAGE_URLS.claude, () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await svc.tick();
  const before = svc.snapshot().accounts[0]!;
  expect(f.calls).toHaveLength(1);
  writeMark(walkieHome, before.id, { state: "relogin", until: null, at: clock, reason: "token_refused", strikes: 2 });
  writeSessionReading(walkieHome, before.id, { ...old, at: clock - 60_000, until: clock + 4 * 86_400_000 }, clock);
  const path = join(home, ".claude", ".credentials.json");
  const raw = JSON.parse(readFileSync(path, "utf8")) as { claudeAiOauth: { refreshToken: string } };
  writeFileSync(path, JSON.stringify({ ...raw, claudeAiOauth: { ...raw.claudeAiOauth, refreshToken: "replacement-claude-refresh-fixture" } }), { mode: 0o600 });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  // Round 6 (lead ruling): a Claude credential change may be a refresh, so the reading and session reading stay; only
  // the credential-bound state (re-login mark, hold) goes, and the login is polled at once.
  expect(svc.snapshot().accounts[0]?.usage?.at).toBe(before.usage?.at);
  expect(readMarks(walkieHome, clock)[before.id]).toBeUndefined();
  expect(readSessionReadings(walkieHome)[before.id]).toBeDefined();
  f.respond.delete(USAGE_URLS.claude);
  await svc.tick();
  expect(f.calls).toHaveLength(2);
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
  expect(readFileSync(join(walkieHome, "accounts.json"), "utf8")).not.toContain("replacement-claude-refresh-fixture");
  expect(JSON.stringify(svc.snapshot())).not.toContain("replacement-claude-refresh-fixture");
});

test("a Keychain-backed same-ID Claude replacement clears its hold on the next check", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-r5-keychain-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  rmSync(join(home, ".claude", ".credentials.json"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const f = fakeFetch();
  let clock = Date.now();
  let refresh = "keychain-original-fixture";
  f.respond.set(USAGE_URLS.claude, () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock,
    keychain: async () => JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKEKEYCHAIN0123456789", refreshToken: refresh,
      expiresAt: Date.now() + 3_600_000 } }) });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await svc.tick();
  const id = svc.snapshot().accounts[0]!.id;
  expect(f.calls).toHaveLength(1);
  writeMark(walkieHome, id, { state: "relogin", until: null, at: clock, reason: "token_refused", strikes: 2 });
  refresh = "keychain-replacement-fixture";
  f.respond.delete(USAGE_URLS.claude);
  clock += 61_000;
  await svc.tick();
  expect(f.calls).toHaveLength(2);
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
  expect(readMarks(walkieHome, clock)[id]).toBeUndefined();
});

test("Claude fingerprint ignores short-lived access-token rotation without a refresh credential", () => {
  const short = (accessToken: string) => JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: Date.now() + 3_600_000 } });
  expect(claudeFingerprintFrom(short("sk-ant-oat01-FAKESHORTLIVEDTOKEN0001"), id)).toBeNull();
  expect(claudeFingerprintFrom(short("sk-ant-oat01-FAKESHORTLIVEDTOKEN0002"), id)).toBeNull();
  const setup = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKELONGLIVEDTOKEN0001", expiresAt: Date.now() + 100 * 86_400_000 } });
  expect(claudeFingerprintFrom(setup, id)).toMatch(/^[0-9a-f]{64}$/);
});

test("a vault generation replacement clears a live credential's old limit hold", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-live-")); roots.push(root);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  let current = entry("oldgen");
  const svc = new AccountsService(walkieHome, log, () => undefined, { clock: () => now, poll: false, vault: { list: () => [current], claudeToken: async () => "fixture" } });
  svc.syncVault();
  writeMark(walkieHome, id, { state: "relogin", until: null, at: now - 60_000, reason: "token_refused", strikes: 2, gen: "oldgen" }, now);
  writeSessionReading(walkieHome, id, old, now);
  current = entry("newgen");
  svc.syncVault();
  const account = svc.snapshot().accounts.find((a) => a.id === id)!;
  expect(account.usage?.state === "exhausted" || account.usage?.state === "relogin").toBe(false);
  expect(account.clock ?? []).toHaveLength(0);
});

test("removing a vault entry clears its generation-bound re-login mark", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-remove-")); roots.push(root);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  let entries = [entry("oldgen")];
  const svc = new AccountsService(walkieHome, log, () => undefined, { clock: () => now, poll: false,
    vault: { list: () => entries, claudeToken: async () => "fixture" } });
  svc.syncVault();
  writeMark(walkieHome, id, { state: "relogin", until: null, at: now, reason: "token_refused", strikes: 2, gen: "oldgen" }, now);
  entries = [];
  svc.syncVault();
  expect(readMarks(walkieHome, now)[id]).toBeUndefined();
});

test("a re-login into the same Codex account drops the previous credential's usage", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-live-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const account = codexIdentityFrom(fixture("codex-auth.json"))!;
  const authPath = join(home, ".codex", "auth.json");
  const before = codexFingerprint(join(home, ".codex"))!;
  writeFileSync(join(walkieHome, "accounts.json"), JSON.stringify({ version: 1, records: [{ id: account.id, provider: "codex", label: account.label, plan: account.plan,
    dir: join(home, ".codex"), is_default: true, last_seen: now - 60_000, reading: old, fingerprint: before }] }));
  const auth = JSON.parse(readFileSync(authPath, "utf8")) as { tokens: { refresh_token: string } };
  writeFileSync(authPath, JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: "replacement-fixture-refresh-token" } }), { mode: 0o600 });
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => now, poll: false });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  const usage = svc.snapshot().accounts.find((a) => a.id === account.id)?.usage;
  expect(usage?.state === "exhausted" || usage?.state === "relogin").toBe(false);
});

test("importing a new Codex vault home over a tracker row clears the old reading", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-live-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const account = codexIdentityFrom(fixture("codex-auth.json"))!;
  const authPath = join(home, ".codex", "auth.json"); chmodSync(authPath, 0o600);
  const vaultHome = join(walkieHome, "vault", "codex", account.id); mkdirSync(vaultHome, { recursive: true, mode: 0o700 });
  copyFileSync(authPath, join(vaultHome, "auth.json")); chmodSync(join(vaultHome, "auth.json"), 0o600);
  writeFileSync(join(walkieHome, "accounts.json"), JSON.stringify({ version: 1, records: [{ id: account.id, provider: "codex", label: account.label, plan: account.plan,
    dir: join(home, ".codex"), is_default: true, last_seen: now - 60_000, reading: old }] }));
  const vaultAccount: VaultEntry = { ...entry("newgen"), id: account.id, provider: "codex", label: account.label, plan: account.plan, home: vaultHome, expires_at: null };
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => now, poll: false, vault: { list: () => [vaultAccount], claudeToken: async () => "fixture" } });
  svc.syncVault();
  expect(svc.snapshot().accounts.find((a) => a.id === account.id)?.usage?.state).not.toBe("exhausted");
});

test("a direct same-ID Codex re-login supersedes its old vault copy through discovery and sync", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-direct-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const vaultHome = join(walkieHome, "vault", "codex", "fixture"); mkdirSync(vaultHome, { recursive: true, mode: 0o700 });
  const authPath = join(home, ".codex", "auth.json");
  chmodSync(authPath, 0o600);
  copyFileSync(authPath, join(vaultHome, "auth.json"));
  chmodSync(join(vaultHome, "auth.json"), 0o600);
  expect(codexFingerprint(vaultHome, walkieHome)).toBe(codexFingerprint(join(home, ".codex"), walkieHome));
  const ident = codexIdentityFrom(fixture("codex-auth.json"))!;
  const vaultAccount: VaultEntry = { ...entry("aaaaaaaaaaaaaaaa"), id: ident.id, provider: "codex", label: ident.label, plan: ident.plan,
    home: vaultHome, expires_at: null };
  const requests: string[] = [];
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => now,
    fetch: async (_url, init) => { requests.push(new Headers(init?.headers).get("Authorization") ?? ""); return Response.json(fixture("codex-usage.json")); },
    vault: { list: () => [vaultAccount], claudeToken: async () => "fixture" } });
  svc.syncVault();
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  expect(svc.snapshot().accounts[0]?.vault?.gen).toBe("aaaaaaaaaaaaaaaa"); // same fingerprint: vault wins
  const auth = JSON.parse(readFileSync(authPath, "utf8")) as { tokens: { refresh_token: string } };
  const access = codexAccessToken(Date.now() + 5 * 86_400_000);
  writeFileSync(authPath, JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: "new-direct-login-fixture", access_token: access } }), { mode: 0o600 });
  for (const action of ["discovery", "sync", "discovery"] as const) {
    if (action === "sync") svc.syncVault();
    else svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
    const rows = svc.snapshot().accounts.filter((a) => a.id === ident.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.usage?.reason).toBe("reading_now");
    expect(rows[0]?.vault_needs_import).toBe(true);
    expect(rows[0]?.vault).toBeUndefined();
  }
  await svc.tick();
  expect(requests).toEqual([`Bearer ${access}`]);
});

for (const message of ["401 refresh_token_invalidated", "Your session has ended", "workspace routing discovery unauthorized", "workspace routing discovery unauthorized (401)"]) {
  test(`an explicit Codex authentication failure is confirmed: ${message}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "walk-201-watch-")); roots.push(root);
    const sid = "35a3fc06-a27b-7106-8fd8-f2bb6d700e29";
    const file = join(root, `rollout-2026-10-19T17-45-00-${sid}.jsonl`);
    writeFileSync(file, [
      { timestamp: new Date(now + 1).toISOString(), type: "session_meta", payload: { id: sid, cwd: root } },
      { timestamp: new Date(now + 2).toISOString(), type: "event_msg", payload: { type: "task_complete", error: { message } } },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");
    const watcher = new CodexWatcher({ sessionsDir: root, cwd: root, session: sid, since: now, openRollout: async () => file });
    expect((await watcher.refresh(now + 10)).refused).toMatchObject({ confirmed: true });
  });
}

test("a generic Codex 401 is one strike, while a named refusal is confirmed", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-generic-")); roots.push(root);
  const sid = "35a3fc06-a27b-7106-8fd8-f2bb6d700e29";
  const file = join(root, `rollout-2026-10-19T17-45-00-${sid}.jsonl`);
  writeFileSync(file, [
    { timestamp: new Date(now + 1).toISOString(), type: "session_meta", payload: { id: sid, cwd: root } },
    { timestamp: new Date(now + 2).toISOString(), type: "event_msg", payload: { type: "task_complete", error: { status: 401, message: "temporary upstream refusal" } } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const watcher = new CodexWatcher({ sessionsDir: root, cwd: root, session: sid, since: now, openRollout: async () => file });
  expect((await watcher.refresh(now + 10)).refused).toEqual({ at: now + 2 });
});

test("Claude confirms authentication_failed but gives a generic 401 one strike", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-claude-401-")); roots.push(root);
  const events = join(root, "events.jsonl");
  const transcript = join(root, "transcript.jsonl");
  const sid = "3f9a2b7c-1111-4222-8333-944455556666";
  writeFileSync(events, "");
  writeFileSync(transcript, "");
  const watcher = new ClaudeWatcher({ eventsFile: events, configDir: root, cwd: root, session: null, since: now });
  writeFileSync(events, JSON.stringify({ ev: "SessionStart", sid, tp: transcript, ts: now }) + "\n", { flag: "a" });
  writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date(now + 1).toISOString(),
    isApiErrorMessage: true, apiErrorStatus: 401, error: "upstream_unavailable" }) + "\n", { flag: "a" });
  expect(watcher.poll(now + 10).refused).toEqual({ at: now + 1 });
  writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date(now + 2).toISOString(),
    isApiErrorMessage: true, apiErrorStatus: 401, error: "authentication_failed" }) + "\n", { flag: "a" });
  expect(watcher.poll(now + 20).refused).toEqual({ at: now + 2, confirmed: true });
});

for (const message of ["refresh_token_invalidated", "Your session has ended", "workspace routing discovery unauthorized (401)"]) {
  test(`a first Codex usage request returning 401 requires re-login: ${message}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "walk-201-http-")); roots.push(root);
    const home = makeFakeHome(join(root, "user"));
    const f = fakeFetch();
    f.respond.set(USAGE_URLS.codex, () => new Response(JSON.stringify({ error: message }), { status: 401,
      headers: { "Content-Type": "application/json" } }));
    const result = await pollAccount("codex", loginFor({ runtime: "codex" }, home), codexIdentityFrom(fixture("codex-auth.json"))!, null, 0,
      { fetch: f.fetch, keychain: async () => { throw Error("unexpected keychain read"); }, now: Date.now(), keychainBlockedUntil: 0 });
    expect(result.reading).toMatchObject({ state: "relogin", reason: "login_expired" });
    expect(f.calls).toEqual([USAGE_URLS.codex]);
  });
}

test("a confirmed re-login hold and 401 reading still exclude a login after eight days", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-live-")); roots.push(root);
  const markedAt = now - 9 * 86_400_000;
  writeMark(root, id, { state: "relogin", until: null, at: markedAt, reason: "token_refused", strikes: 2, gen: "oldgen" }, markedAt);
  expect(readMarks(root, now)[id]?.state).toBe("relogin");
  const candidate: Candidate = { id, provider: "codex", label: "ChatGPT account", owner: null, own: true, source: "local", gen: "oldgen", leases: 0,
    usage: { at: markedAt, state: "relogin", reason: "login_expired", source: "api", windows: [], until: null } };
  expect(select([candidate], { provider: "codex", now }).pick).toBeNull();
});

test("a re-login mark without a detectable generation expires after eight days", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-mark-")); roots.push(root);
  const markedAt = now - 9 * 86_400_000;
  writeMark(root, id, { state: "relogin", until: null, at: markedAt, reason: "token_refused", strikes: 2 }, markedAt);
  expect(readMarks(root, now)[id]).toBeUndefined();
});

test("an explicitly named refusal without a readable fingerprint stays for eight days, then lapses (round 7)", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-named-mark-")); roots.push(root);
  // Unversioned: it cannot be tied to a credential, so it is bounded by MARK_MAX_MS (a versioned one lasts until its
  // credential changes; see accounts-walk201-r7.test.ts for the prune once the login reads again).
  const markedAt = now - 7 * 86_400_000;
  writeMark(root, id, { state: "relogin", until: null, at: markedAt, reason: "named_refusal", strikes: 2 }, markedAt);
  expect(readMarks(root, now)[id]?.state).toBe("relogin");
  expect(readMarks(root, now + 2 * 86_400_000)[id]).toBeUndefined();
});

test("a later successful Claude meter reading clears an unversioned re-login mark", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-claude-success-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  let clock = Date.now();
  const f = fakeFetch();
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => clock, fetch: f.fetch });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  const account = svc.snapshot().accounts[0]!;
  writeMark(walkieHome, account.id, { state: "relogin", until: null, at: clock, reason: "token_refused", strikes: 2 }, clock);
  clock += 1_000;
  await svc.tick();
  expect(readMarks(walkieHome, clock)[account.id]).toBeUndefined();
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
});

test("a current-generation wrapped Claude turn clears its old unversioned re-login mark", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-claude-turn-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => now + 1_000, poll: false });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  const account = svc.snapshot().accounts[0]!;
  writeMark(walkieHome, account.id, { state: "relogin", until: null, at: now, reason: "token_refused", strikes: 2 }, now);
  writeSessionReading(walkieHome, account.id, { at: now + 1_000, state: "ok", reason: null, source: "session", windows: [], until: null }, now + 1_000,
    claudeFingerprint({ provider: "claude", dir: join(home, ".claude"), isDefault: true }, account.id) ?? undefined);
  await svc.tick();
  expect(readMarks(walkieHome, now + 1_000)[account.id]).toBeUndefined();
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
});

test("a later wrapped Codex reading cannot clear its re-login mark", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-codex-turn-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => now + 1_000, poll: false });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  const account = svc.snapshot().accounts[0]!;
  writeMark(walkieHome, account.id, { state: "relogin", until: null, at: now, reason: "token_refused", strikes: 2 }, now);
  writeSessionReading(walkieHome, account.id, { at: now + 1_000, state: "ok", reason: null, source: "session", windows: [], until: null }, now + 1_000);
  await svc.tick();
  expect(readMarks(walkieHome, now + 1_000)[account.id]?.state).toBe("relogin");
});

test("a login-directory takeover removes the old account's re-login mark", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-takeover-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => now, poll: false });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  const previous = svc.snapshot().accounts[0]!;
  writeMark(walkieHome, previous.id, { state: "relogin", until: null, at: now, reason: "token_refused", strikes: 2 }, now);
  const identity = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as { oauthAccount: { accountUuid: string } };
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ ...identity, oauthAccount: { ...identity.oauthAccount, accountUuid: "bbbbbbbb-2222-4333-8444-555555555555" } }));
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  expect(readMarks(walkieHome, now)[previous.id]).toBeUndefined();
});

test("an old wrapped session cannot restore usage or clocks after a vault credential changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-session-")); roots.push(root);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  let current = entry("oldgen");
  const svc = new AccountsService(walkieHome, log, () => undefined, { clock: () => now, poll: false,
    vault: { list: () => [current], claudeToken: async () => "fixture" } });
  svc.syncVault();
  current = entry("newgen");
  svc.syncVault();
  const fresh = { at: now + 1_000, state: "ok" as const, reason: null, source: "session" as const, windows: [], until: null };
  writeSessionReading(walkieHome, id, fresh, now + 1_000, "newgen");
  writeSessionReading(walkieHome, id, { ...old, at: now + 2_000 }, now + 2_000, "oldgen");
  await svc.tick();
  expect(readSessionReadings(walkieHome, now + 1_000, { [id]: "newgen" })[id]).toEqual(fresh);
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
  expect(svc.snapshot().accounts[0]?.clock ?? []).toEqual([]);
});

test("Codex passive usage excludes sessions created before the current auth file", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-passive-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const dir = join(home, ".codex");
  const at = Date.now();
  const day = new Date(at);
  const folder = join(dir, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "rollout-old.jsonl"), JSON.stringify({ timestamp: new Date(at).toISOString(), payload: { type: "token_count", rate_limits: { primary: { used_percent: 100, window_minutes: 10080 } } } }) + "\n");
  const authPath = join(dir, "auth.json");
  utimesSync(authPath, new Date(at + 10_000), new Date(at + 10_000));
  expect(passiveCodexReading({ provider: "codex", dir, isDefault: true }, at + 20_000)).toBeNull();
});

test("Codex passive usage excludes a session born exactly when auth was written", async () => {
  const codex = await import("../../src/accounts/adapters/codex.ts");
  expect(codex.sessionBornAfterAuth(100, 100)).toBe(false);
  expect(codex.sessionBornAfterAuth(101, 100)).toBe(true);
});

test("offline saved Codex readings require the current login fingerprint", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-fingerprint-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const dir = join(home, ".codex");
  const before = codexFingerprint(dir)!;
  writeFileSync(join(root, "accounts.json"), JSON.stringify({ version: 1, records: [{ id, provider: "codex", label: "ChatGPT account", plan: "Pro",
    dir, is_default: true, last_seen: now, fingerprint: before, reading: old,
    clock: [{ kind: "weekly", scope: null, window_s: 604_800, resets_at: old.until, observed_at: old.at, exhausted: true, source: "api" }] }] }));
  const authPath = join(dir, "auth.json");
  const auth = JSON.parse(readFileSync(authPath, "utf8")) as { tokens: { refresh_token: string } };
  writeFileSync(authPath, JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: "new-fixture-refresh" } }), { mode: 0o600 });
  expect(savedReadings(root).get(id)).toBeUndefined();
  expect(savedClocks(root).get(id)).toBeUndefined();
});

test("a plain Codex session's explicit 401 is attributed only to its current login", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-passive-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const at = Date.now();
  const d = new Date(at);
  const dir = join(home, ".codex");
  const folder = join(dir, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "rollout-plain-401.jsonl");
  writeFileSync(file, JSON.stringify({ timestamp: new Date(at + 1000).toISOString(), type: "event_msg",
    payload: { type: "task_complete", error: { message: "workspace routing discovery unauthorized (401)" } } }) + "\n");
  expect(passiveCodexReading({ provider: "codex", dir, isDefault: true }, at + 2000)).toMatchObject({ state: "relogin", reason: "login_expired" });
  utimesSync(join(dir, "auth.json"), new Date(at + 3000), new Date(at + 3000));
  expect(passiveCodexReading({ provider: "codex", dir, isDefault: true }, at + 4000)).toBeNull();
});

test("a plain Codex session's generic 401 does not create a persistent re-login reading", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-passive-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const at = Date.now();
  const d = new Date(at);
  const dir = join(home, ".codex");
  const folder = join(dir, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "rollout-generic-401.jsonl"), JSON.stringify({ timestamp: new Date(at + 1000).toISOString(), type: "event_msg",
    payload: { type: "task_complete", error: { status: 401, message: "temporary upstream refusal" } } }) + "\n");
  expect(passiveCodexReading({ provider: "codex", dir, isDefault: true }, at + 2000)?.state).not.toBe("relogin");
});

test("a confirmed usage 401 stays needs re-login after a later meter response", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-http-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const f = fakeFetch();
  let clock = Date.now();
  f.respond.set(USAGE_URLS.codex, () => new Response('{"error":"refresh_token_invalidated"}', { status: 401,
    headers: { "Content-Type": "application/json" } }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
  f.respond.delete(USAGE_URLS.codex);
  clock += 16 * 60_000;
  await svc.tick();
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
  expect(readMarks(walkieHome, clock)[svc.snapshot().accounts[0]!.id]?.strikes).toBe(2);
});

test("generic meter 401 keeps the prior reading, then a successful Codex check clears its strike", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-r5-http-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".codex", "auth.json"), 0o600);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const f = fakeFetch();
  let clock = Date.now();
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  const before = svc.snapshot().accounts[0]!;
  f.respond.set(USAGE_URLS.codex, () => new Response('{"error":"temporary upstream refusal"}', { status: 401 }));
  clock += 6 * 60_000;
  await svc.tick();
  expect(svc.snapshot().accounts[0]?.usage).toMatchObject({ state: before.usage?.state, at: before.usage?.at, check_reason: "http_error" });
  expect(readMarks(walkieHome, clock)[before.id]?.strikes).toBe(1);
  f.respond.delete(USAGE_URLS.codex);
  clock += 2 * 60_000;
  await svc.tick();
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
  expect(readMarks(walkieHome, clock)[before.id]).toBeUndefined();
});

test("two generic meter 401s mark Codex, and a later success clears that confirmed generic mark", async () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-r5-http-")); roots.push(root);
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".codex", "auth.json"), 0o600);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  const f = fakeFetch();
  let clock = Date.now();
  f.respond.set(USAGE_URLS.codex, () => new Response("{}", { status: 401 }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  const id = svc.snapshot().accounts[0]!.id;
  expect(readMarks(walkieHome, clock)[id]?.strikes).toBe(1);
  clock += 2 * 60_000;
  await svc.tick();
  expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "generic_401", strikes: 2 });
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
  f.respond.delete(USAGE_URLS.codex);
  clock += 16 * 60_000;
  await svc.tick();
  expect(readMarks(walkieHome, clock)[id]).toBeUndefined();
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
});

for (const [provider, body] of [
  ["codex", "refresh_token_invalidated"], ["codex", "Your session has ended"],
  ["codex", "workspace routing discovery unauthorized"], ["claude", "authentication_failed"],
] as const) {
  test(`named ${provider} meter refusal ${body} survives a later success`, async () => {
    const root = mkdtempSync(join(tmpdir(), "walk-201-r5-named-")); roots.push(root);
    const home = makeFakeHome(join(root, "user"));
    chmodSync(join(home, ".codex", "auth.json"), 0o600);
    const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
    const f = fakeFetch();
    let clock = Date.now();
    f.respond.set(USAGE_URLS[provider], () => new Response(JSON.stringify({ error: body }), { status: 401 }));
    const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
    svc.observe([{ agent: `${provider}-fixture`, runtime: provider === "claude" ? "claude-code" : "codex" }]);
    await svc.tick();
    const id = svc.snapshot().accounts[0]!.id;
    expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "named_refusal", strikes: 2 });
    expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
    f.respond.delete(USAGE_URLS[provider]);
    clock += 16 * 60_000;
    await svc.tick();
    expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
    expect(readMarks(walkieHome, clock)[id]?.reason).toBe("named_refusal");
  });
}

for (const stale of ["reading", "401"] as const) {
  test(`an in-flight old Codex credential cannot apply its ${stale} to a same-ID replacement`, async () => {
    const root = mkdtempSync(join(tmpdir(), "walk-201-race-")); roots.push(root);
    const home = makeFakeHome(join(root, "user"));
    chmodSync(join(home, ".codex", "auth.json"), 0o600);
    const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    let calls = 0;
    const svc = new AccountsService(walkieHome, log, () => undefined, {
      home, clock: () => now, fetch: async () => { calls++; if (calls === 1) { start(); return pending; } return Response.json(fixture("codex-usage.json")); },
    });
    svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
    const originalFingerprint = svc.snapshot().accounts[0]?.fingerprint;
    const first = svc.tick();
    await started;
    const authPath = join(home, ".codex", "auth.json");
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as { tokens: { refresh_token: string } };
    writeFileSync(authPath, JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: "replacement-race-fixture" } }), { mode: 0o600 });
    svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
    const replaced = svc.snapshot().accounts[0]!;
    expect(originalFingerprint).toBeDefined();
    expect(replaced.fingerprint).not.toBe(originalFingerprint);
    expect(replaced.usage?.reason).toBe("reading_now");
    finish(stale === "401"
      ? Response.json({ error: "refresh_token_invalidated" }, { status: 401 })
      : Response.json(fixture("codex-usage.json")));
    await first;
    const current = svc.snapshot().accounts[0]!;
    expect(current.usage?.reason).toBe("reading_now");
    expect(current.usage?.state).toBe("unknown");
    expect(readMarks(walkieHome, now)[current.id]?.state).not.toBe("relogin");
    await svc.tick();
    expect(calls).toBe(2);
    expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
  });
}

test("offline pick ignores a saved reading and reset from an older vault generation", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-saved-")); roots.push(root);
  writeFileSync(join(root, "accounts.json"), JSON.stringify({ version: 1, records: [{ id, provider: "claude", label: "Claude account", plan: null,
    dir: `vault:${id}`, is_default: false, last_seen: now, vault: true, gen: "oldgen", reading: old,
    clock: [{ kind: "weekly", scope: null, window_s: 604_800, resets_at: old.until, observed_at: old.at, exhausted: true, source: "api" }] }] }));
  expect(savedReadings(root, [entry("newgen")]).get(id)).toBeUndefined();
  expect(savedClocks(root, [entry("newgen")]).get(id)).toBeUndefined();
});

test("fleet display drops another machine's exhausted reading and clock after a credential replacement", () => {
  const waiting: AccountUsage = { at: now, state: "unknown", reason: "reading_now", source: "none", windows: [], until: null };
  const oldMachine: AccountView["machines"][number] = { node_id: "old", hostname: "old-mac", handle: "alex", online: true, self: false,
    agents: [], usage: old, vault: { policy: "local", gen: "aaaa" } };
  const newMachine: AccountView["machines"][number] = { ...oldMachine, node_id: "new", hostname: "new-mac", self: true,
    usage: waiting, vault: { policy: "local", gen: "bbbb" } };
  const base: AccountView = { key: `alex:${id}`, id, provider: "codex", label: "ChatGPT account", plan: "Pro", owners: ["alex"],
    claimed_by: [], machines: [oldMachine], usage: old, usage_host: "old-mac", usage_node_id: "old", last_seen: now - 60_000,
    clock: [{ kind: "weekly", scope: null, window_s: 604_800, resets_at: old.until, observed_at: old.at, exhausted: true, source: "api" }] };
  const incoming: AccountView = { ...base, key: `other:${id}`, owners: ["other"], machines: [newMachine], usage: waiting,
    usage_host: "new-mac", usage_node_id: "new", last_seen: now, clock: [] };
  const merged = mergeFleetAccounts([base, incoming], now)[0]!;
  expect(merged.usage).toEqual(waiting);
  expect(merged.clock ?? []).toHaveLength(0);
});

test("fleet aggregate is unknown for unordered remote generations and prefers a sole generation", () => {
  const waiting: AccountUsage = { at: now, state: "unknown", reason: "reading_now", source: "none", windows: [], until: null };
  const machine = (node: string, usage: AccountUsage, gen?: string): AccountView["machines"][number] => ({
    node_id: node, hostname: `${node}-mac`, handle: "alex", online: true, self: false, agents: [], usage,
    ...(gen ? { vault: { policy: "local", gen } } : {}),
  });
  const view = (node: string, usage: AccountUsage, gen?: string): AccountView => ({
    key: `alex:${id}:${node}`, id, provider: "codex", label: "ChatGPT account", plan: "Pro", owners: ["alex"], claimed_by: [],
    machines: [machine(node, usage, gen)], usage, usage_host: `${node}-mac`, usage_node_id: node, last_seen: now,
    ...(gen ? { vault: { policy: "local", gen } } : {}),
    clock: usage === old ? [{ kind: "weekly", scope: null, window_s: 604_800, resets_at: old.until, observed_at: old.at, exhausted: true, source: "api" }] : [],
  });
  for (const rows of [[view("old", old, "aaaa"), view("new", waiting, "bbbb")], [view("new", waiting, "bbbb"), view("old", old, "aaaa")]]) {
    const merged = mergeFleetAccounts(rows, now)[0]!;
    expect(merged.usage).toBeNull();
    expect(merged.clock ?? []).toEqual([]);
    expect(merged.machines.find((m) => m.node_id === "old")?.usage).toEqual(old);
  }
  for (const rows of [[view("old", old), view("new", waiting, "bbbb")], [view("new", waiting, "bbbb"), view("old", old)]]) {
    const merged = mergeFleetAccounts(rows, now)[0]!;
    expect(merged.usage).toEqual(waiting);
    expect(merged.clock ?? []).toEqual([]);
  }
});

test("a newer credential's failed first poll beats an older machine's exhausted reading and reset", () => {
  const failed: AccountUsage = { at: now + 1_000, state: "unknown", reason: "http_error", source: "none", windows: [], until: null };
  const oldMachine: AccountView["machines"][number] = { node_id: "old", hostname: "old-mac", handle: "alex", online: true, self: false,
    agents: [], usage: old, vault: { policy: "local", gen: "aaaa", credential_at: now - 86_400_000 } };
  const newMachine: AccountView["machines"][number] = { ...oldMachine, node_id: "new", hostname: "new-mac", self: true,
    usage: failed, vault: { policy: "local", gen: "bbbb", credential_at: now } };
  const oldView: AccountView = { key: `alex:${id}`, id, provider: "codex", label: "ChatGPT account", plan: "Pro", owners: ["alex"],
    claimed_by: [], machines: [oldMachine], usage: old, usage_host: "old-mac", usage_node_id: "old", last_seen: now, vault: oldMachine.vault,
    clock: [{ kind: "weekly", scope: null, window_s: 604_800, resets_at: old.until, observed_at: old.at, exhausted: true, source: "api" }] };
  const newView: AccountView = { ...oldView, key: `other:${id}`, machines: [newMachine], usage: failed, usage_host: "new-mac", usage_node_id: "new", vault: newMachine.vault, clock: [] };
  for (const rows of [[oldView, newView], [newView, oldView]]) {
    const merged = mergeFleetAccounts(rows, now)[0]!;
    expect(merged.usage).toEqual(failed);
    expect(merged.clock ?? []).toEqual([]);
    expect(merged.vault?.gen).toBe("bbbb");
    const [candidate] = candidatesFrom({ provider: "codex", entries: [{ ...entry("bbbb"), provider: "codex" }],
      pooled: { accounts: [merged], me: "alex" }, saved: new Map(), marks: {}, localLeases: new Map() });
    expect(select([candidate!], { provider: "codex", now }).pick?.id).toBe(id);
  }
  const legacy = mergeFleetAccounts([oldView, { ...newView, machines: [{ ...newMachine, vault: { policy: "local", gen: "bbbb" } }] }], now)[0]!;
  expect(legacy.usage).toEqual(failed); // unknown order: this machine's generation owns its reading
  expect(legacy.clock ?? []).toEqual([]);
  expect(legacy.machines.find((m) => m.node_id === "old")?.usage).toEqual(old);
  expect(AccountsSnapshot.parse({ at: now, accounts: [{ id, provider: "codex", label: "ChatGPT account", plan: "Pro",
    agents: [], usage: old, last_seen: now, vault: { policy: "local", gen: "aaaa" } }] }).accounts[0]?.vault?.credential_at).toBeUndefined();
});

test("pick ignores a daemon view from an older vault generation", () => {
  const e = { ...entry("bbbb"), provider: "codex" as const };
  const stale: AccountView = { key: `alex:${id}`, id, provider: "codex", label: "ChatGPT account", plan: "Pro", owners: ["alex"],
    claimed_by: [], machines: [{ node_id: "mac", hostname: "mac", handle: "alex", online: true, self: true, agents: [],
      usage: old, vault: { policy: "local", gen: "aaaa" } }], usage: old, usage_host: "mac", usage_node_id: "mac", last_seen: now,
    clock: [{ kind: "weekly", scope: null, window_s: 604_800, resets_at: old.until, observed_at: old.at, exhausted: true, source: "api" }] };
  const [candidate] = candidatesFrom({ provider: "codex", entries: [e], pooled: { accounts: [stale], me: "alex" },
    saved: new Map(), marks: {}, localLeases: new Map() });
  expect(candidate?.usage).toBeNull();
  expect(candidate?.clock).toBeUndefined();
  expect(select([candidate!], { provider: "codex", now }).pick?.id).toBe(id);
});
