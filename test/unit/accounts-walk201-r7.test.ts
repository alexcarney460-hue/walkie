// WALK-201 round 7, behavioural tests through the service, the importer and the marks store. Every import here exists
// on 8c063653d, so each test fails there for the behaviour it names and passes on the round 7 tip.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import { codexFingerprint, codexVaultSuperseded, importTracked } from "../../src/accounts/vault/import.ts";
import { claudeFingerprint, identifyClaude } from "../../src/accounts/adapters/claude.ts";
import { identifyCodex } from "../../src/accounts/adapters/codex.ts";
import { readMarks, readSessionReadings, writeMark, writeSessionReading } from "../../src/accounts/leases.ts";
import { select } from "../../src/accounts/select.ts";
import { USAGE_URLS } from "../../src/accounts/http.ts";
import { codexAccessToken, fakeFetch, fixture, makeFakeHome } from "../helpers/accounts.ts";
import type { Vault, VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { Logger } from "../../src/daemon/logger.ts";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const roots: string[] = [];
const restore: Array<() => void> = [];
afterEach(() => { for (const f of restore.splice(0)) { try { f(); } catch { /* best effort */ } } for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const b64 = (body: object) => Buffer.from(JSON.stringify(body)).toString("base64url");
const claimsOf = (idToken: string) => JSON.parse(Buffer.from(idToken.split(".")[1] as string, "base64url").toString("utf8")) as Record<string, unknown>;
/** The fixture Codex login with (or, `auth_time: null`, without) its sign-in claim. */
function codexAuth(authTime: number | null, refresh: string) {
  const auth = fixture("codex-auth.json") as { tokens: Record<string, string> };
  const claims = claimsOf(auth.tokens.id_token as string);
  const idToken = `x.${b64(authTime === null ? claims : { ...claims, auth_time: authTime })}.x`;
  return { ...auth, tokens: { ...auth.tokens, id_token: idToken, access_token: codexAccessToken(Date.now() + 86_400_000), refresh_token: refresh } };
}
function temp(prefix: string): { root: string; walkieHome: string } {
  const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  return { root, walkieHome };
}
const okReading = { at: 0, state: "ok" as const, reason: null, source: "session" as const, windows: [], until: null };

test("item 1 (meter path): a named mark survives a generic 401 25 h later and stays excluded", async () => {
  const { root, walkieHome } = temp("walk-201-r7-named25h-");
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".codex", "auth.json"), 0o600);
  const f = fakeFetch();
  let clock = Date.now();
  f.respond.set(USAGE_URLS.codex, () => new Response('{"error":"refresh_token_invalidated"}', { status: 401 }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  const id = svc.snapshot().accounts[0]!.id;
  const named = readMarks(walkieHome, clock)[id];
  expect(named).toMatchObject({ reason: "named_refusal", strikes: 2 });
  f.respond.set(USAGE_URLS.codex, () => new Response("{}", { status: 401 }));
  clock += 25 * 3_600_000;
  await svc.tick();
  const mark = readMarks(walkieHome, clock)[id];
  expect(mark).toMatchObject({ reason: "named_refusal", strikes: 2, at: named?.at });
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
  expect(select([{ id, provider: "codex", label: "f", owner: null, own: true, source: "local", usage: null, leases: 0, mark, gen: mark?.gen }], { provider: "codex", now: clock }).pick).toBeNull();
});

test("item 2 (session path): a wrapper's first token_refused strike is gone after 31 minutes; a second within 30 confirms", () => {
  const { walkieHome } = temp("walk-201-r7-strike-");
  const id = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const t0 = Date.UTC(2026, 9, 19, 17, 45);
  writeMark(walkieHome, id, { state: "relogin", until: null, at: t0, reason: "token_refused", strikes: 1, gen: "g1" }, t0);
  expect(readMarks(walkieHome, t0 + 29 * 60_000)[id]).toMatchObject({ strikes: 1 });
  expect(readMarks(walkieHome, t0 + 31 * 60_000)[id]).toBeUndefined();
  // Housekeeping: the next mark write rebuilds the file without the expired strike.
  writeMark(walkieHome, "bbbbbbbbbbbbbbbbbbbbbbbb", { state: "exhausted", until: t0 + 4 * 3_600_000, at: t0 + 31 * 60_000, reason: "five_hour" }, t0 + 31 * 60_000);
  expect(readFileSync(join(walkieHome, "account-marks.json"), "utf8")).not.toContain(id);
});

test("item 3: a row whose staging copy can be neither removed nor discarded keeps its own result, and the next row imports", async () => {
  const { root, walkieHome } = temp("walk-201-r7-cleanup-");
  const home = join(root, "user"); mkdirSync(home);
  const rows = [1, 2, 3].map((n) => {
    const dir = join(home, `codex-${n}`); mkdirSync(dir);
    const auth = { auth_mode: "chatgpt", tokens: { account_id: `acct-${n}`, id_token: `x.${b64({ sub: `person-${n}` })}.x`,
      access_token: `x.${b64({ exp: 2_000_000_000 })}.x`, refresh_token: `fixture-refresh-${n}` } };
    writeFileSync(join(dir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
    const ident = identifyCodex({ provider: "codex", dir, isDefault: false })!;
    return { id: ident.id, provider: "codex" as const, label: ident.label, plan: ident.plan, dir, is_default: false };
  });
  // Row 2 already has a vault home (an older credential), so its import is a replacement.
  const vaultRoot = join(walkieHome, "vault", "codex"); mkdirSync(vaultRoot, { recursive: true, mode: 0o700 });
  chmodSync(join(walkieHome, "vault"), 0o700);
  const oldHome = join(vaultRoot, rows[1]!.id); mkdirSync(oldHome, { mode: 0o700 });
  writeFileSync(join(oldHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-2", id_token: `x.${b64({ sub: "person-2" })}.x`,
    access_token: `x.${b64({ exp: 2_000_000_000 })}.x`, refresh_token: "fixture-refresh-2-old" } }), { mode: 0o600 });
  const added: string[] = [];
  let junk: string | null = null;
  const vault = {
    get: (id: string) => id === rows[1]!.id ? { id, provider: "codex", gen: "oldgen", home: oldHome } : null,
    addCodex: (arg: { id: string; home: string }) => { added.push(arg.id); return { id: arg.id, provider: "codex", gen: "newgen", home: arg.home } as unknown as VaultEntry; },
    replaceCodex: (arg: { home: string }) => {
      // Codex "wrote" an unreadable directory into the staged home: removal refuses it and the discard cannot delete it.
      junk = join(arg.home, "junk"); mkdirSync(junk); writeFileSync(join(junk, "f"), "x"); chmodSync(junk, 0o000);
      throw new Error("fixture replacement failed");
    },
  } as unknown as Vault;
  restore.push(() => { for (const name of readdirSync(vaultRoot)) { try { chmodSync(join(vaultRoot, name, "junk"), 0o700); } catch { /* none */ } } });
  const result = await importTracked({ rows, vault, walkieHome, home, remote: [], approve: async () => true });
  expect(added).toEqual([rows[0]!.id, rows[2]!.id]);
  expect(result.imported.map((e) => e.id)).toEqual([rows[0]!.id, rows[2]!.id]);
  expect(result.skipped).toHaveLength(1);
  expect(result.skipped[0]).toMatchObject({ id: rows[1]!.id });
  const pending = join(vaultRoot, readdirSync(vaultRoot).find((n) => n.startsWith("pending-"))!);
  expect(result.skipped[0]?.reason).toBe(`replacement failed; staging copy left at ${pending} (Error)`);
  expect(readdirSync(vaultRoot).filter((n) => n.startsWith("pending-"))).toHaveLength(1); // left in place, reported
  expect(readFileSync(join(oldHome, "auth.json"), "utf8")).toContain("fixture-refresh-2-old"); // the old home was rolled back
});

test("item 4: gaining or losing the sign-in claim is a soft change (reading kept, marks and holds cleared); a new sign-in is hard", async () => {
  const { root, walkieHome } = temp("walk-201-r7-scheme-");
  const home = makeFakeHome(join(root, "user"));
  const authPath = join(home, ".codex", "auth.json"); chmodSync(authPath, 0o600);
  writeFileSync(authPath, JSON.stringify(codexAuth(1_760_000_000, "refresh-a")), { mode: 0o600 });
  const f = fakeFetch();
  let clock = Date.now();
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  const before = svc.snapshot().accounts[0]!;
  expect(before.usage?.state).toBe("ok");
  const hold = () => { f.respond.set(USAGE_URLS.codex, () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } })); };
  const soft = async (auth: object, label: string) => {
    hold(); clock += 6 * 60_000; await svc.tick(); // a hold from the old credential
    const calls = f.calls.length;
    const gen = svc.snapshot().accounts[0]!.fingerprint as string;
    writeMark(walkieHome, before.id, { state: "relogin", until: null, at: clock, reason: "generic_401", strikes: 1, gen }, clock);
    writeMark(walkieHome, "bbbbbbbbbbbbbbbbbbbbbbbb", { state: "exhausted", until: clock + 3_600_000, at: clock, reason: "five_hour" }, clock);
    const session = { ...okReading, at: clock };
    writeSessionReading(walkieHome, before.id, session, clock, gen);
    writeFileSync(authPath, JSON.stringify(auth), { mode: 0o600 });
    svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
    const after = svc.snapshot().accounts[0]!;
    expect(after.fingerprint, label).not.toBe(gen);
    expect(after.usage?.reason, label).not.toBe("reading_now");
    // R10 item 5: the latest admitted session reading survives through the production snapshot, not storage alone.
    expect(after.usage, label).toEqual(session);
    expect(readMarks(walkieHome, clock)[before.id], label).toBeUndefined();
    expect(readSessionReadings(walkieHome, clock)[before.id], label).toBeDefined();
    f.respond.delete(USAGE_URLS.codex);
    await svc.tick();
    expect(f.calls.length, label).toBe(calls + 1); // the hold went with the old digest: polled at once
    expect(svc.snapshot().accounts[0]?.usage?.state, label).toBe("ok");
  };
  await soft(codexAuth(null, "refresh-b"), "claims dropped");
  expect((JSON.parse(readFileSync(join(walkieHome, "accounts.json"), "utf8")) as { records: { fingerprint_scheme?: string }[] }).records[0]?.fingerprint_scheme).toBe("token");
  await soft(codexAuth(1_760_000_000, "refresh-c"), "claims restored");
  expect((JSON.parse(readFileSync(join(walkieHome, "accounts.json"), "utf8")) as { records: { fingerprint_scheme?: string }[] }).records[0]?.fingerprint_scheme).toBe("signin");
  // A new sign-in (another auth_time within the sign-in scheme) is a hard replacement.
  hold(); clock += 6 * 60_000; await svc.tick();
  writeSessionReading(walkieHome, before.id, { ...okReading, at: clock }, clock, svc.snapshot().accounts[0]!.fingerprint);
  writeFileSync(authPath, JSON.stringify(codexAuth(1_760_000_900, "refresh-d")), { mode: 0o600 });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  expect(svc.snapshot().accounts[0]?.usage?.reason).toBe("reading_now");
  expect(readSessionReadings(walkieHome, clock)[before.id]).toBeUndefined();
  // Vault supersession compares digests of one scheme only.
  const vaultHome = join(walkieHome, "vault", "codex", "fixture"); mkdirSync(vaultHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(vaultHome, "auth.json"), JSON.stringify(codexAuth(null, "refresh-d")), { mode: 0o600 });
  const entry = { id: before.id, provider: "codex" as const, home: vaultHome };
  expect(codexFingerprint(vaultHome, walkieHome)).not.toBe(codexFingerprint(join(home, ".codex"), walkieHome));
  expect(codexVaultSuperseded(entry, { provider: "codex", dir: join(home, ".codex"), isDefault: true }, walkieHome)).toBe(false);
});

test("item 6: a Claude account that is a direct login and a vault entry keeps one (vault) record across discovery passes, without churn", () => {
  const { root, walkieHome } = temp("walk-201-r7-claude-vault-");
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".claude", ".credentials.json"), 0o600);
  const ident = identifyClaude({ provider: "claude", dir: join(home, ".claude"), isDefault: true }, home)!;
  const now = Date.now();
  const entry: VaultEntry = { id: ident.id, provider: "claude", label: ident.label, plan: ident.plan, policy: "local", share_with: [],
    created_at: now - 86_400_000, expires_at: now + 100 * 86_400_000, home: null, linked: true, gen: "a1b2c3d4e5f6", home_at: now - 86_400_000, personal: false };
  let publishes = 0;
  const svc = new AccountsService(walkieHome, log, () => { publishes++; }, { home, clock: () => now, poll: false, vault: { list: () => [entry], claudeToken: async () => "fixture" } });
  svc.syncVault();
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  svc.syncVault();
  const settled = publishes;
  const saved = readFileSync(join(walkieHome, "accounts.json"), "utf8");
  for (let pass = 0; pass < 3; pass++) {
    svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
    svc.syncVault();
    const rows = svc.snapshot().accounts.filter((a) => a.id === ident.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.vault?.gen).toBe("a1b2c3d4e5f6");
  }
  expect(publishes).toBe(settled);
  expect(readFileSync(join(walkieHome, "accounts.json"), "utf8")).toBe(saved);
});

test("item 7: an unversioned named refusal is dropped once the login reads with a newer digest, and lasts at most eight days", async () => {
  const { root, walkieHome } = temp("walk-201-r7-unversioned-");
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".claude", ".credentials.json"), 0o600);
  const ident = identifyClaude({ provider: "claude", dir: join(home, ".claude"), isDefault: true }, home)!;
  const t0 = Date.now();
  writeMark(walkieHome, ident.id, { state: "relogin", until: null, at: t0 - 60_000, reason: "named_refusal", strikes: 2 }, t0 - 60_000);
  expect(readMarks(walkieHome, t0)[ident.id]).toBeDefined();
  expect(readMarks(walkieHome, t0 + 9 * 86_400_000)[ident.id]).toBeUndefined();
  const f = fakeFetch();
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => t0 });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]); // the login reads: a digest newer than the mark
  expect(claudeFingerprint({ provider: "claude", dir: join(home, ".claude"), isDefault: true }, ident.id)).toBeTruthy();
  await svc.tick();
  expect(readMarks(walkieHome, t0)[ident.id]).toBeUndefined();
  expect(readFileSync(join(walkieHome, "account-marks.json"), "utf8")).not.toContain(ident.id);
});

test("R3/Keychain: a named refusal on a Keychain-only Claude login is lifted by a re-login seen on the next tick", async () => {
  const { root, walkieHome } = temp("walk-201-r7-keychain-named-");
  const home = makeFakeHome(join(root, "user"));
  rmSync(join(home, ".claude", ".credentials.json"));
  const f = fakeFetch();
  let clock = Date.now();
  let refresh = "keychain-original-fixture";
  let reads = 0;
  f.respond.set(USAGE_URLS.claude, () => new Response('{"error":{"type":"authentication_failed"}}', { status: 401 }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock,
    keychain: async () => { reads++; return JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKEKEYCHAIN0123456789", refreshToken: refresh, expiresAt: Date.now() + 3_600_000 } }); } });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await svc.tick();
  const id = svc.snapshot().accounts[0]!.id;
  expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "named_refusal", strikes: 2 });
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
  const readsAfterFirst = reads;
  refresh = "keychain-relogin-fixture";
  f.respond.delete(USAGE_URLS.claude);
  clock += 10_000;
  await svc.tick();
  expect(reads).toBeGreaterThan(readsAfterFirst); // the Keychain itself was re-read within 10 s (the login is marked)
  expect(readMarks(walkieHome, clock)[id]).toBeUndefined();
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
});

test("R3/import: named marks on rows 1 and 3 are cleared by their import; the vault entries exist", async () => {
  const { root, walkieHome } = temp("walk-201-r7-import-marks-");
  const home = join(root, "user"); mkdirSync(home);
  const rows = [1, 2, 3].map((n) => {
    const dir = join(home, `codex-${n}`); mkdirSync(dir);
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: `acct-${n}`, id_token: `x.${b64({ sub: `person-${n}` })}.x`,
      access_token: `x.${b64({ exp: 2_000_000_000 })}.x`, refresh_token: `fixture-refresh-${n}` } }), { mode: 0o600 });
    const ident = identifyCodex({ provider: "codex", dir, isDefault: false })!;
    return { id: ident.id, provider: "codex" as const, label: ident.label, plan: ident.plan, dir, is_default: false };
  });
  const now = Date.now();
  for (const row of [rows[0]!, rows[2]!]) writeMark(walkieHome, row.id, { state: "relogin", until: null, at: now, reason: "named_refusal", strikes: 2, gen: codexFingerprint(row.dir)! }, now);
  const { Vault } = await import("../../src/accounts/vault/vault.ts");
  const vault = Vault.open(walkieHome, { home });
  try {
    const result = await importTracked({ rows, vault, walkieHome, home, remote: [], approve: async () => true });
    expect(result.imported.map((e) => e.id)).toEqual(rows.map((r) => r.id));
    expect(result.warnings).toEqual([]);
    for (const row of rows) { expect(vault.get(row.id)).toBeDefined(); expect(readMarks(walkieHome, now)[row.id]).toBeUndefined(); }
  } finally { vault.close(); }
});
