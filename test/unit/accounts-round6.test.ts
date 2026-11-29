// WALK-201 round 6: a login's generation survives a routine token refresh; named marks survive generic 401s; a first
// generic strike expires; the Claude watcher reads the message content; a Keychain re-login is seen at once; an import
// row's cleanup error is a warning, not a lost row. Each test fails on 4a2b2931a and passes on the round 6 tip.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import { codexFingerprint, codexVaultSuperseded, importTracked } from "../../src/accounts/vault/import.ts";
import { claudeFingerprint } from "../../src/accounts/adapters/claude.ts";
import { identifyCodex } from "../../src/accounts/adapters/codex.ts";
import { readMarks, readSessionReadings, writeMark, writeSessionReading } from "../../src/accounts/leases.ts";
import { select } from "../../src/accounts/select.ts";
import { Vault } from "../../src/accounts/vault/vault.ts";
import { ClaudeWatcher } from "../../src/switch/watch.ts";
import { USAGE_URLS } from "../../src/accounts/http.ts";
import { codexAccessToken, fakeFetch, fixture, makeFakeHome } from "../helpers/accounts.ts";
import type { Logger } from "../../src/daemon/logger.ts";

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const b64 = (body: object) => Buffer.from(JSON.stringify(body)).toString("base64url");
const claimsOf = (idToken: string) => JSON.parse(Buffer.from(idToken.split(".")[1] as string, "base64url").toString("utf8")) as Record<string, unknown>;

/** The fixture Codex login as a real sign-in: its id_token carries `auth_time` (round 7: the generation; `sid` is carried but unused). */
function signedInCodexAuth(signIn: { auth_time: number; sid: string }, tokens: { refresh: string; accessExpMs: number }) {
  const auth = fixture("codex-auth.json") as { tokens: Record<string, string> };
  const idToken = `x.${b64({ ...claimsOf(auth.tokens.id_token as string), ...signIn })}.x`;
  return { ...auth, tokens: { ...auth.tokens, id_token: idToken, access_token: codexAccessToken(tokens.accessExpMs), refresh_token: tokens.refresh } };
}

function temp(prefix: string): { root: string; walkieHome: string } {
  const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root);
  const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
  return { root, walkieHome };
}

const ok = { at: 0, state: "ok" as const, reason: null, source: "session" as const, windows: [], until: null };

test("a Codex token refresh with the same sign-in keeps the generation; a new sign-in changes it", () => {
  const { root, walkieHome } = temp("walk-201-r6-gen-");
  const home = makeFakeHome(join(root, "user"));
  const dir = join(home, ".codex");
  const authPath = join(dir, "auth.json"); chmodSync(authPath, 0o600);
  const first = { auth_time: 1_760_000_000, sid: "sid-fixture-one" };
  writeFileSync(authPath, JSON.stringify(signedInCodexAuth(first, { refresh: "refresh-fixture-a", accessExpMs: Date.now() + 86_400_000 })), { mode: 0o600 });
  const signIn = codexFingerprint(dir, walkieHome);
  expect(signIn).toMatch(/^[0-9a-f]{64}$/);
  // A routine refresh: new access token, new refresh token, same id_token sign-in.
  writeFileSync(authPath, JSON.stringify(signedInCodexAuth(first, { refresh: "refresh-fixture-b", accessExpMs: Date.now() + 2 * 86_400_000 })), { mode: 0o600 });
  expect(codexFingerprint(dir, walkieHome)).toBe(signIn);
  // The vault copy taken before the refresh is still the same credential, not a superseded one.
  const vaultHome = join(walkieHome, "vault", "codex", "fixture"); mkdirSync(vaultHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(vaultHome, "auth.json"), JSON.stringify(signedInCodexAuth(first, { refresh: "refresh-fixture-a", accessExpMs: Date.now() + 86_400_000 })), { mode: 0o600 });
  const entry = { id: identifyCodex({ provider: "codex", dir, isDefault: true })!.id, provider: "codex" as const, home: vaultHome };
  expect(codexVaultSuperseded(entry, { provider: "codex", dir, isDefault: true }, walkieHome)).toBe(false);
  // A new sign-in (new auth_time and sid) is a new generation, and does supersede the vault copy.
  writeFileSync(authPath, JSON.stringify(signedInCodexAuth({ auth_time: 1_760_000_900, sid: "sid-fixture-two" }, { refresh: "refresh-fixture-c", accessExpMs: Date.now() + 86_400_000 })), { mode: 0o600 });
  expect(codexFingerprint(dir, walkieHome)).not.toBe(signIn);
  expect(codexVaultSuperseded(entry, { provider: "codex", dir, isDefault: true }, walkieHome)).toBe(true);
  // Without sign-in claims (the plain fixture) the digest still follows the refresh token.
  writeFileSync(authPath, JSON.stringify(fixture("codex-auth.json")), { mode: 0o600 });
  const plain = codexFingerprint(dir, walkieHome);
  const auth = JSON.parse(readFileSync(authPath, "utf8")) as { tokens: Record<string, string> };
  writeFileSync(authPath, JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: "other-refresh-fixture" } }), { mode: 0o600 });
  expect(codexFingerprint(dir, walkieHome)).not.toBe(plain);
  expect(readFileSync(authPath, "utf8")).not.toContain(signIn as string);
});

test("a Codex token refresh is not a replacement: reading, mark, hold and session reading all stay", async () => {
  const { root, walkieHome } = temp("walk-201-r6-refresh-");
  const home = makeFakeHome(join(root, "user"));
  const authPath = join(home, ".codex", "auth.json"); chmodSync(authPath, 0o600);
  const signIn = { auth_time: 1_760_000_000, sid: "sid-fixture-one" };
  writeFileSync(authPath, JSON.stringify(signedInCodexAuth(signIn, { refresh: "refresh-fixture-a", accessExpMs: Date.now() + 86_400_000 })), { mode: 0o600 });
  const f = fakeFetch();
  let clock = Date.now();
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  const before = svc.snapshot().accounts[0]!;
  expect(before.usage?.state).toBe("ok");
  f.respond.set(USAGE_URLS.codex, () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } }));
  clock += 6 * 60_000;
  await svc.tick(); // a hold from the provider
  expect(f.calls).toHaveLength(2);
  const gen = before.fingerprint as string;
  expect(gen).toMatch(/^[0-9a-f]{64}$/);
  writeMark(walkieHome, before.id, { state: "exhausted", until: clock + 3_600_000, at: clock, reason: "five_hour", gen }, clock);
  writeSessionReading(walkieHome, before.id, { ...ok, at: clock }, clock, gen);
  // Codex refreshes its tokens: new access and refresh token, same sign-in.
  writeFileSync(authPath, JSON.stringify(signedInCodexAuth(signIn, { refresh: "refresh-fixture-b", accessExpMs: Date.now() + 2 * 86_400_000 })), { mode: 0o600 });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  const after = svc.snapshot().accounts[0]!;
  expect(after.fingerprint).toBe(gen);
  expect(after.usage?.reason).not.toBe("reading_now");
  expect(after.usage?.state).toBe("exhausted"); // the limit mark still applies: same generation
  expect(readMarks(walkieHome, clock)[before.id]).toMatchObject({ reason: "five_hour", gen });
  expect(readSessionReadings(walkieHome, clock, { [before.id]: gen })[before.id]).toBeDefined();
  await svc.tick();
  expect(f.calls).toHaveLength(2); // the hold still applies: no poll
  // A new sign-in IS a replacement.
  writeFileSync(authPath, JSON.stringify(signedInCodexAuth({ auth_time: 1_760_000_900, sid: "sid-fixture-two" }, { refresh: "refresh-fixture-c", accessExpMs: Date.now() + 86_400_000 })), { mode: 0o600 });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  const replaced = svc.snapshot().accounts[0]!;
  expect(replaced.fingerprint).not.toBe(gen);
  expect(replaced.usage?.reason).toBe("reading_now");
  expect(readMarks(walkieHome, clock)[before.id]).toBeUndefined();
  expect(readSessionReadings(walkieHome, clock)[before.id]).toBeUndefined();
  f.respond.delete(USAGE_URLS.codex);
  await svc.tick();
  expect(f.calls).toHaveLength(3); // the old hold went with the old credential
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
});

test("a Claude refresh-token change keeps the reading and session reading, clears the re-login mark and hold, and polls at once", async () => {
  const { root, walkieHome } = temp("walk-201-r6-claude-");
  const home = makeFakeHome(join(root, "user"));
  const credPath = join(home, ".claude", ".credentials.json"); chmodSync(credPath, 0o600);
  const f = fakeFetch();
  let clock = Date.now();
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await svc.tick();
  const before = svc.snapshot().accounts[0]!;
  expect(before.usage?.state).toBe("ok");
  f.respond.set(USAGE_URLS.claude, () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } }));
  clock += 6 * 60_000;
  await svc.tick();
  expect(f.calls).toHaveLength(2);
  const login = { provider: "claude" as const, dir: join(home, ".claude"), isDefault: true };
  const gen = claudeFingerprint(login, before.id) as string;
  writeMark(walkieHome, before.id, { state: "relogin", until: null, at: clock, reason: "token_refused", strikes: 2, gen }, clock);
  writeSessionReading(walkieHome, before.id, { ...ok, at: clock }, clock);
  const raw = JSON.parse(readFileSync(credPath, "utf8")) as { claudeAiOauth: Record<string, unknown> };
  writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { ...raw.claudeAiOauth, refreshToken: "rotated-claude-refresh-fixture" } }), { mode: 0o600 });
  clock += 10_000;
  await svc.tick(); // the tick itself sees the new credential before deciding what to poll
  const after = svc.snapshot().accounts[0]!;
  expect(f.calls).toHaveLength(3); // the hold went with the credential, so it was polled at once
  expect(after.usage?.state).toBe("ok");
  expect(after.usage?.reason).not.toBe("reading_now");
  expect(readMarks(walkieHome, clock)[before.id]).toBeUndefined();
  expect(readSessionReadings(walkieHome, clock)[before.id]).toBeDefined();
  expect(readFileSync(join(walkieHome, "accounts.json"), "utf8")).not.toContain("rotated-claude-refresh-fixture");
});

test("a named refusal survives a later generic 401 and a later success, and the account stays out of picks", async () => {
  const { root, walkieHome } = temp("walk-201-r6-named-");
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".codex", "auth.json"), 0o600);
  const f = fakeFetch();
  let clock = Date.now();
  f.respond.set(USAGE_URLS.codex, () => new Response('{"error":"refresh_token_invalidated"}', { status: 401 }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  const id = svc.snapshot().accounts[0]!.id;
  expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "named_refusal", strikes: 2 });
  f.respond.set(USAGE_URLS.codex, () => new Response("{}", { status: 401 }));
  clock += 16 * 60_000;
  await svc.tick();
  expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "named_refusal", strikes: 2 });
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
  f.respond.delete(USAGE_URLS.codex);
  clock += 16 * 60_000;
  await svc.tick();
  const mark = readMarks(walkieHome, clock)[id];
  expect(mark).toMatchObject({ reason: "named_refusal", strikes: 2 });
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
  const picked = select([{ id, provider: "codex", label: "fixture", owner: null, own: true, source: "local", usage: null, leases: 0, mark, gen: mark?.gen }],
    { provider: "codex", now: clock });
  expect(picked.pick).toBeNull();
  expect(picked.excluded[0]?.why).toBe("needs re-login");
});

test("a first generic 401 strike expires after 30 minutes; one inside that window confirms", async () => {
  const { root, walkieHome } = temp("walk-201-r6-strike-");
  const home = makeFakeHome(join(root, "user"));
  chmodSync(join(home, ".codex", "auth.json"), 0o600);
  const f = fakeFetch();
  let clock = Date.now();
  f.respond.set(USAGE_URLS.codex, () => new Response("{}", { status: 401 }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock });
  svc.observe([{ agent: "codex-fixture", runtime: "codex" }]);
  await svc.tick();
  const id = svc.snapshot().accounts[0]!.id;
  expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "generic_401", strikes: 1 });
  clock += 31 * 60_000;
  expect(readMarks(walkieHome, clock)[id]).toBeUndefined(); // expired, before any write
  await svc.tick();
  expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "generic_401", strikes: 1 });
  expect(svc.snapshot().accounts[0]?.usage?.state).not.toBe("relogin");
  clock += 60_000;
  await svc.tick();
  expect(readMarks(walkieHome, clock)[id]).toMatchObject({ reason: "generic_401", strikes: 2 });
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("relogin");
});

test("a Claude 401 naming authentication_failed only in its message content is a confirmed refusal", () => {
  const { root } = temp("walk-201-r6-watch-");
  const now = Date.UTC(2026, 9, 19, 17, 45);
  const events = join(root, "events.jsonl");
  const transcript = join(root, "transcript.jsonl");
  const sid = "3f9a2b7c-1111-4222-8333-944455556666";
  writeFileSync(events, "");
  writeFileSync(transcript, "");
  const watcher = new ClaudeWatcher({ eventsFile: events, configDir: root, cwd: root, session: null, since: now });
  writeFileSync(events, JSON.stringify({ ev: "SessionStart", sid, tp: transcript, ts: now }) + "\n", { flag: "a" });
  writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date(now + 1).toISOString(), isApiErrorMessage: true, apiErrorStatus: 401,
    error: "api_error", message: { role: "assistant", content: [{ type: "text", text: "API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_failed\",\"message\":\"OAuth token invalid\"}}" }] } }) + "\n", { flag: "a" });
  expect(watcher.poll(now + 10).refused).toEqual({ at: now + 1, confirmed: true });
});

test("a Keychain-backed Claude re-login 10 s after the last check clears its hold and mark on the very next tick", async () => {
  const { root, walkieHome } = temp("walk-201-r6-keychain-");
  const home = makeFakeHome(join(root, "user"));
  rmSync(join(home, ".claude", ".credentials.json"));
  const f = fakeFetch();
  let clock = Date.now();
  let refresh = "keychain-original-fixture";
  let reads = 0;
  f.respond.set(USAGE_URLS.claude, () => new Response("{}", { status: 429, headers: { "Retry-After": "3600" } }));
  const svc = new AccountsService(walkieHome, log, () => undefined, { home, fetch: f.fetch, clock: () => clock,
    keychain: async () => { reads++; return JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-FAKEKEYCHAIN0123456789", refreshToken: refresh, expiresAt: Date.now() + 3_600_000 } }); } });
  svc.observe([{ agent: "claude-fixture", runtime: "claude-code" }]);
  await svc.tick();
  const id = svc.snapshot().accounts[0]!.id;
  expect(f.calls).toHaveLength(1);
  const readsAfterFirst = reads;
  const gen = svc.snapshot().accounts[0]!.fingerprint ?? (JSON.parse(readFileSync(join(walkieHome, "accounts.json"), "utf8")) as { records: { fingerprint?: string }[] }).records[0]?.fingerprint;
  writeMark(walkieHome, id, { state: "relogin", until: null, at: clock, reason: "token_refused", strikes: 2, ...(gen ? { gen } : {}) }, clock);
  refresh = "keychain-relogin-fixture";
  f.respond.delete(USAGE_URLS.claude);
  clock += 10_000;
  await svc.tick();
  expect(reads).toBeGreaterThan(readsAfterFirst); // the Keychain itself was re-read 10 s after the last check (held login)
  expect(f.calls).toHaveLength(2);
  expect(svc.snapshot().accounts[0]?.usage?.state).toBe("ok");
  expect(readMarks(walkieHome, clock)[id]).toBeUndefined();
});

test("an import row whose post-commit cleanup throws is reported imported with a warning, and later rows still import", async () => {
  const { root, walkieHome } = temp("walk-201-r6-import-");
  const home = join(root, "user"); mkdirSync(home);
  const rows = [1, 2, 3].map((n) => {
    const dir = join(home, `codex-${n}`); mkdirSync(dir);
    const auth = { auth_mode: "chatgpt", tokens: { account_id: `acct-${n}`, id_token: `x.${b64({ sub: `person-${n}` })}.x`,
      access_token: `x.${b64({ exp: 2_000_000_000 })}.x`, refresh_token: `fixture-refresh-${n}` } };
    writeFileSync(join(dir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
    const ident = identifyCodex({ provider: "codex", dir, isDefault: false })!;
    return { id: ident.id, provider: "codex" as const, label: ident.label, plan: ident.plan, dir, is_default: false };
  });
  const marksPath = join(walkieHome, "account-marks.json");
  const vault = Vault.open(walkieHome, { home });
  try {
    let approvals = 0;
    const result = await importTracked({ rows, vault, walkieHome, home, remote: [], approve: async () => {
      // Row 2's mark cleanup fails (the marks file cannot be written); row 3's works again.
      approvals++;
      if (approvals === 2) { rmSync(marksPath, { force: true }); mkdirSync(marksPath); }
      if (approvals === 3) rmSync(marksPath, { recursive: true, force: true });
      return true;
    } });
    expect(result.imported.map((e) => e.id)).toEqual(rows.map((r) => r.id));
    expect(result.skipped).toEqual([]);
    expect(result.warnings.map((w) => w.id)).toEqual([rows[1]!.id]);
    expect(vault.get(rows[1]!.id)).toBeDefined();
    expect(vault.get(rows[2]!.id)).toBeDefined();
  } finally { vault.close(); }
  // The vault copies carry the credentials; nothing secret was returned (the labels are masked identities).
  expect(JSON.stringify(rows.map((r) => r.label))).not.toContain("fixture-refresh");
  copyFileSync(join(rows[0]!.dir, "auth.json"), join(root, "keep.json")); // the direct login is untouched by import
});
