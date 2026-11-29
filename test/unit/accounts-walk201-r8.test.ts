// WALK-201 round 8: behavioural tests through the service, the importer and the marks store. Every import exists on
// 65bf60252, so each fix test fails there for the behaviour it names; the item 6 tests PIN accepted behaviour and the
// item 9a test fails on 8c063653d (where `sid` was still part of the digest).
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import { codexFingerprint, codexVaultSuperseded, importTracked } from "../../src/accounts/vault/import.ts";
import { abandonPendingCodexHome, pendingCodexHome } from "../../src/accounts/vault/codex-home.ts";
import { claudeFingerprint, identifyClaude } from "../../src/accounts/adapters/claude.ts";
import { identifyCodex } from "../../src/accounts/adapters/codex.ts";
import { readMarks, writeMark } from "../../src/accounts/leases.ts";
import { select } from "../../src/accounts/select.ts";
import { USAGE_URLS } from "../../src/accounts/http.ts";
import { codexAccessToken, fixture, makeFakeHome, TOKENS } from "../helpers/accounts.ts";
import type { Vault, VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { Logger } from "../../src/daemon/logger.ts";
import type { FetchLike } from "../../src/accounts/http.ts";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const roots: string[] = [];
const restore: Array<() => void> = [];
afterEach(() => { for (const f of restore.splice(0)) { try { f(); } catch { /* best effort */ } } for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const b64 = (body: object) => Buffer.from(JSON.stringify(body)).toString("base64url");
const claimsOf = (idToken: string) => JSON.parse(Buffer.from(idToken.split(".")[1] as string, "base64url").toString("utf8")) as Record<string, unknown>;
function codexAuth(claims: Record<string, unknown> | null, refresh: string) {
  const auth = fixture("codex-auth.json") as { tokens: Record<string, string> };
  const base = claimsOf(auth.tokens.id_token as string);
  return { ...auth, tokens: { ...auth.tokens, id_token: `x.${b64({ ...base, ...(claims ?? {}) })}.x`, access_token: codexAccessToken(Date.now() + 86_400_000), refresh_token: refresh } };
}
function temp(prefix: string): { root: string; walkieHome: string } {
  const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  return { root, walkieHome };
}
const VAULT_TOKEN = "sk-ant-oat01-FAKEVAULTSETUPTOKEN0123456789abcdef";
const now0 = Date.now();
const claudeEntry = (id: string, label: string, plan: string | null): VaultEntry => ({ id, provider: "claude", label, plan, policy: "local", share_with: [],
  created_at: now0 - 86_400_000, expires_at: now0 + 100 * 86_400_000, home: null, linked: true, gen: "a1b2c3d4e5f6", home_at: now0 - 86_400_000, personal: false });

/** The usage endpoint answers per credential: the vault setup-token (meterless or metered) and this machine's login. */
function perCredentialFetch(answer: { vault: "meterless" | "metered"; direct: "metered" | "named_401" }): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    const who = auth === `Bearer ${VAULT_TOKEN}` ? "vault" : auth === `Bearer ${TOKENS.claude}` ? "direct" : "other";
    calls.push(who);
    if (String(url) !== USAGE_URLS.claude) throw new Error("unexpected url");
    if (who === "vault") return answer.vault === "meterless" ? new Response("{}", { status: 403 }) : Response.json(fixture("claude-usage.json"));
    if (who === "direct") return answer.direct === "metered" ? Response.json(fixture("claude-usage.json")) : Response.json({ error: { type: "authentication_failed" } }, { status: 401 });
    return new Response("{}", { status: 401 });
  };
  return { fetch, calls };
}

/** A vault Claude account that is also this machine's own login. */
function dualAccount(prefix: string, answer: Parameters<typeof perCredentialFetch>[0]) {
  const { root, walkieHome } = temp(prefix);
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".claude", ".credentials.json"), 0o600);
  const ident = identifyClaude({ provider: "claude", dir: join(home, ".claude"), isDefault: true }, home)!;
  const entry = claudeEntry(ident.id, ident.label, ident.plan);
  const f = perCredentialFetch(answer);
  let clock = Date.now();
  let publishes = 0;
  const svc = new AccountsService(walkieHome, log, () => { publishes++; }, { home, fetch: f.fetch, keychain: async () => null, clock: () => clock,
    vault: { list: () => [entry], claudeToken: async () => VAULT_TOKEN } });
  return { root, walkieHome, home, ident, entry, f, svc, publishes: () => publishes, tick: async (ms = 6 * 60_000) => { clock += ms; await svc.tick(); }, clockNow: () => clock };
}

test("item 1: a vault account that is also this machine's login shows the metered reading from that login, as one record without churn", async () => {
  const t = dualAccount("walk-201-r8-dual-", { vault: "meterless", direct: "metered" });
  t.svc.syncVault();
  t.svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await t.svc.tick();
  const shown = t.svc.snapshot().accounts.filter((a) => a.id === t.ident.id);
  expect(shown).toHaveLength(1);
  expect(shown[0]?.vault?.gen).toBe(t.entry.gen);
  expect(shown[0]?.usage?.state).toBe("ok");
  expect(shown[0]?.usage?.windows.length).toBeGreaterThan(0);
  expect(shown[0]?.usage?.via).toBe("direct");
  expect(t.f.calls).toEqual(["direct"]); // the vault copy was not even asked
  const settled = t.publishes();
  const saved = readFileSync(join(t.walkieHome, "accounts.json"), "utf8");
  for (let pass = 0; pass < 2; pass++) { t.svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]); t.svc.syncVault(); }
  expect(t.svc.snapshot().accounts.filter((a) => a.id === t.ident.id)).toHaveLength(1);
  expect(t.publishes()).toBe(settled);
  expect(readFileSync(join(t.walkieHome, "accounts.json"), "utf8")).toBe(saved);
  expect(saved).not.toContain(VAULT_TOKEN);
  expect(saved).not.toContain(TOKENS.claude);
});

test("item 1: when the direct login is removed, the vault copy's own reading comes back", async () => {
  const t = dualAccount("walk-201-r8-removed-", { vault: "metered", direct: "metered" });
  t.svc.syncVault();
  t.svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await t.svc.tick();
  expect(t.svc.snapshot().accounts[0]?.usage?.via).toBe("direct");
  rmSync(join(t.home, ".claude.json")); // the machine's own login is gone
  await t.tick();
  expect(t.f.calls.at(-1)).toBe("vault");
  expect(t.svc.snapshot().accounts[0]?.usage?.via).toBe("vault");
  expect(t.svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
});

test("item 1: a vault named refusal keeps excluding the vault entry while the direct poll keeps succeeding", async () => {
  const t = dualAccount("walk-201-r8-vault-named-", { vault: "meterless", direct: "metered" });
  t.svc.syncVault();
  t.svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  const at = t.clockNow();
  writeMark(t.walkieHome, t.ident.id, { state: "relogin", until: null, at, reason: "named_refusal", strikes: 2, gen: t.entry.gen }, at);
  await t.svc.tick();
  await t.tick();
  expect(t.f.calls).toEqual(["direct", "direct"]);
  const mark = readMarks(t.walkieHome, t.clockNow())[t.ident.id];
  expect(mark).toMatchObject({ reason: "named_refusal", strikes: 2, at, gen: t.entry.gen });
  expect(t.svc.snapshot().accounts[0]?.usage?.state).toBe("relogin"); // the vault copy needs re-login
  expect(select([{ id: t.ident.id, provider: "claude", label: "f", owner: null, own: true, source: "local", usage: null, leases: 0, mark, gen: t.entry.gen }],
    { provider: "claude", now: t.clockNow() }).pick).toBeNull();
});

test("item 1: a direct-login failure never marks the vault entry; the vault copy is polled instead", async () => {
  const t = dualAccount("walk-201-r8-direct-fails-", { vault: "metered", direct: "named_401" });
  t.svc.syncVault();
  t.svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await t.svc.tick();
  expect(t.f.calls).toEqual(["direct", "vault"]);
  expect(readMarks(t.walkieHome, t.clockNow())[t.ident.id]).toBeUndefined();
  expect(t.svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
  expect(t.svc.snapshot().accounts[0]?.usage?.via).toBe("vault");
});

function codexRows(home: string): Array<{ id: string; provider: "codex"; label: string; plan: string | null; dir: string; is_default: boolean }> {
  return [1, 2, 3].map((n) => {
    const dir = join(home, `codex-${n}`); mkdirSync(dir);
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: `acct-${n}`, id_token: `x.${b64({ sub: `person-${n}` })}.x`,
      access_token: `x.${b64({ exp: 2_000_000_000 })}.x`, refresh_token: `fixture-refresh-${n}` } }), { mode: 0o600 });
    const ident = identifyCodex({ provider: "codex", dir, isDefault: false })!;
    return { id: ident.id, provider: "codex" as const, label: ident.label, plan: ident.plan, dir, is_default: false };
  });
}

test("item 2: a double cleanup failure names the staging copy's path; the sweep retires it once stale and keeps referenced or fresh homes", async () => {
  const { root, walkieHome } = temp("walk-201-r8-sweep-");
  const home = join(root, "user"); mkdirSync(home);
  const rows = codexRows(home);
  const vaultRoot = join(walkieHome, "vault", "codex"); mkdirSync(vaultRoot, { recursive: true, mode: 0o700 }); chmodSync(join(walkieHome, "vault"), 0o700);
  const oldHome = join(vaultRoot, rows[1]!.id); mkdirSync(oldHome, { mode: 0o700 });
  writeFileSync(join(oldHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-2", id_token: `x.${b64({ sub: "person-2" })}.x`,
    access_token: `x.${b64({ exp: 2_000_000_000 })}.x`, refresh_token: "fixture-refresh-2-old" } }), { mode: 0o600 });
  const vault = {
    list: () => [{ id: rows[1]!.id, provider: "codex", gen: "oldgen", home: oldHome }],
    get: (id: string) => id === rows[1]!.id ? { id, provider: "codex", gen: "oldgen", home: oldHome } : null,
    addCodex: (arg: { id: string; home: string }) => ({ id: arg.id, provider: "codex", gen: "newgen", home: arg.home }) as unknown as VaultEntry,
    replaceCodex: (arg: { home: string }) => { const junk = join(arg.home, "junk"); mkdirSync(junk); writeFileSync(join(junk, "f"), "x"); chmodSync(junk, 0o000); throw new Error("fixture replacement failed"); },
  } as unknown as Vault;
  const unlockJunk = () => { for (const name of readdirSync(vaultRoot)) { try { chmodSync(join(vaultRoot, name, "junk"), 0o700); } catch { /* none */ } } };
  restore.push(unlockJunk);
  const result = await importTracked({ rows, vault, walkieHome, home, remote: [], approve: async () => true });
  const skipped = result.skipped[0];
  expect(result.imported.map((e) => e.id)).toEqual([rows[0]!.id, rows[2]!.id]);
  expect(skipped?.id).toBe(rows[1]!.id);
  const pending = readdirSync(vaultRoot).find((n) => n.startsWith("pending-"));
  expect(pending).toBeDefined();
  expect(skipped?.pending).toBe(join(vaultRoot, pending as string));
  expect(skipped?.reason).toBe(`replacement failed; staging copy left at ${join(vaultRoot, pending as string)} (Error)`);
  expect((result as { swept?: string[] }).swept ?? []).toEqual([]); // fresh: not swept by the import's own sweep
  // Later: the copy is stale and nothing references it; the service's start-up sweep retires it and keeps a staging
  // home a vault entry references and a fresh one.
  unlockJunk();
  const stale = join(vaultRoot, pending as string);
  const old = new Date(Date.now() - 20 * 60_000);
  utimesSync(stale, old, old);
  const referenced = join(vaultRoot, "pending-aaaaaaaaaaaa"); mkdirSync(referenced, { mode: 0o700 }); utimesSync(referenced, old, old);
  // R10: age alone is not abandonment. Use the producer and explicitly release this finished fixture's ownership.
  const fresh = pendingCodexHome(walkieHome, rows[0]!.dir); abandonPendingCodexHome(fresh, walkieHome);
  const freshName = fresh.split("/").at(-1)!;
  const vaultSource = { list: () => [{ ...claudeEntry(rows[1]!.id, "x", null), provider: "codex" as const, home: referenced } as VaultEntry], claudeToken: async () => "x" };
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, poll: false, vault: vaultSource });
  svc.start(); svc.stop();
  expect(readdirSync(vaultRoot).filter((n) => n.startsWith("pending-")).sort()).toEqual(["pending-aaaaaaaaaaaa", freshName].sort());
  // Once the fresh one is stale too, it goes; the referenced one never does.
  utimesSync(fresh, old, old);
  const again = new AccountsService(walkieHome, log, () => undefined, { home, poll: false, vault: vaultSource });
  again.start(); again.stop();
  expect(readdirSync(vaultRoot).filter((n) => n.startsWith("pending-"))).toEqual(["pending-aaaaaaaaaaaa"]);
});

test("item 3: after a restart with the login still unreadable, an unversioned named mark is kept; it goes once the login reads again", async () => {
  const { root, walkieHome } = temp("walk-201-r8-restart-");
  const home = makeFakeHome(join(root, "user"));
  const credPath = join(home, ".claude", ".credentials.json"); chmodSync(credPath, 0o600);
  const login = { provider: "claude" as const, dir: join(home, ".claude"), isDefault: true };
  const ident = identifyClaude(login, home)!;
  const saved = claudeFingerprint(login, ident.id)!;
  const raw = readFileSync(credPath, "utf8");
  let clock = Date.now();
  const markedAt = clock - 60_000;
  writeMark(walkieHome, ident.id, { state: "relogin", until: null, at: markedAt, reason: "named_refusal", strikes: 2 }, markedAt);
  writeFileSync(join(walkieHome, "accounts.json"), JSON.stringify({ version: 1, records: [{ id: ident.id, provider: "claude", label: ident.label, plan: ident.plan,
    dir: login.dir, is_default: true, last_seen: clock, reading: null, fingerprint: saved }] }));
  rmSync(credPath); // unreadable at restart (and no Keychain item)
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, clock: () => clock, keychain: async () => null, fetch: async () => new Response("{}", { status: 500 }) });
  await svc.tick();
  clock += 60_000;
  await svc.tick();
  expect(readMarks(walkieHome, clock)[ident.id]).toMatchObject({ reason: "named_refusal" }); // no newer digest was read
  writeFileSync(credPath, raw, { mode: 0o600 }); // the login reads again: a digest newer than the mark
  clock += 60_000;
  await svc.tick();
  clock += 60_000;
  await svc.tick();
  expect(readMarks(walkieHome, clock)[ident.id]).toBeUndefined();
});

test("item 6 (pinned, accepted limit): a re-login that coincides with the id_token losing auth_time is handled softly, not as a new login", () => {
  const { root, walkieHome } = temp("walk-201-r8-pin-soft-");
  const home = makeFakeHome(join(root, "user"));
  const authPath = join(home, ".codex", "auth.json"); chmodSync(authPath, 0o600);
  writeFileSync(authPath, JSON.stringify(codexAuth({ auth_time: 1_760_000_000 }, "refresh-a")), { mode: 0o600 });
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, poll: false, clock: () => now0 });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  const id = svc.snapshot().accounts[0]!.id;
  const reading = { at: now0 - 1_000, state: "ok" as const, reason: null, source: "api" as const, windows: [], until: null };
  writeFileSync(join(walkieHome, "accounts.json"), JSON.stringify({ version: 1, records: [{ id, provider: "codex", label: "x", plan: null, dir: join(home, ".codex"), is_default: true,
    last_seen: now0, reading, fingerprint: svc.snapshot().accounts[0]!.fingerprint, fingerprint_scheme: "signin" }] }));
  const again = new AccountsService(walkieHome, log, () => undefined, { home, poll: false, clock: () => now0 });
  // A REAL re-login (new refresh token) whose id_token has no auth_time any more: soft by the lead's ruling.
  writeFileSync(authPath, JSON.stringify(codexAuth(null, "refresh-new-login")), { mode: 0o600 });
  again.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  expect(again.snapshot().accounts[0]?.usage?.at).toBe(reading.at); // kept, not "reading now"
});

test("item 6 (pinned, accepted limit): a direct re-login does not supersede a vault copy built from a different claim set", () => {
  const { root, walkieHome } = temp("walk-201-r8-pin-super-");
  const home = makeFakeHome(join(root, "user"));
  const dir = join(home, ".codex"); chmodSync(join(dir, "auth.json"), 0o600);
  const vaultHome = join(walkieHome, "vault", "codex", "fixture"); mkdirSync(vaultHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(vaultHome, "auth.json"), JSON.stringify(codexAuth(null, "refresh-vault-copy")), { mode: 0o600 }); // no claim: token scheme
  writeFileSync(join(dir, "auth.json"), JSON.stringify(codexAuth({ auth_time: 1_760_000_900 }, "refresh-direct-new")), { mode: 0o600 }); // a new sign-in: sign-in scheme
  const entry = { id: identifyCodex({ provider: "codex", dir, isDefault: true })!.id, provider: "codex" as const, home: vaultHome };
  expect(codexFingerprint(dir, walkieHome)).not.toBe(codexFingerprint(vaultHome, walkieHome));
  expect(codexVaultSuperseded(entry, { provider: "codex", dir, isDefault: true }, walkieHome)).toBe(false); // until both share a scheme
  writeFileSync(join(vaultHome, "auth.json"), JSON.stringify(codexAuth({ auth_time: 1_760_000_000 }, "refresh-vault-copy")), { mode: 0o600 });
  expect(codexVaultSuperseded(entry, { provider: "codex", dir, isDefault: true }, walkieHome)).toBe(true);
});

test("item 9a: the same auth_time with a different sid is the same generation (no replacement); fails on 8c063653d", () => {
  const { root, walkieHome } = temp("walk-201-r8-sid-");
  const home = makeFakeHome(join(root, "user"));
  const authPath = join(home, ".codex", "auth.json"); chmodSync(authPath, 0o600);
  writeFileSync(authPath, JSON.stringify(codexAuth({ auth_time: 1_760_000_000, sid: "sid-one" }, "refresh-a")), { mode: 0o600 });
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, poll: false, clock: () => now0 });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  const before = svc.snapshot().accounts[0]!;
  writeFileSync(authPath, JSON.stringify(codexAuth({ auth_time: 1_760_000_000, sid: "sid-two" }, "refresh-b")), { mode: 0o600 });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  const after = svc.snapshot().accounts[0]!;
  expect(after.fingerprint).toBe(before.fingerprint);
  expect(after.usage?.at).toBe(before.usage?.at);
});
