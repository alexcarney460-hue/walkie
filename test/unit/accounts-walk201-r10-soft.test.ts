import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import { claudeFingerprint } from "../../src/accounts/adapters/claude.ts";
import { codexFingerprint } from "../../src/accounts/vault/import.ts";
import { writeSessionReading } from "../../src/accounts/leases.ts";
import { candidatesFrom } from "../../src/switch/accounts.ts";
import { select } from "../../src/accounts/select.ts";
import type { VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { AccountView, AccountUsage } from "../../src/protocol/accounts.ts";
import { makeFakeHome } from "../helpers/accounts.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const log = { debug() {}, info() {}, warn() {}, error() {} };

for (const transition of ["claude-soft", "codex-drop-claims", "codex-gain-claims", "codex-hard"] as const) {
  for (const consumer of ["snapshot", "pick/exec"] as const) test(`R10 consumer retention: ${transition}, ${consumer}`, () => {
    const root = mkdtempSync(join(tmpdir(), "walk201-r10-soft-")); roots.push(root);
    const home = makeFakeHome(join(root, "user")); const walkieHome = join(root, "walkie"); mkdirSync(walkieHome);
    const provider = transition === "claude-soft" ? "claude" : "codex";
    const file = join(home, provider === "claude" ? ".claude/.credentials.json" : ".codex/auth.json"); chmodSync(file, 0o600);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const setClaims = (authTime: number | null) => {
      const claims = JSON.parse(Buffer.from(raw.tokens.id_token.split(".")[1], "base64url").toString());
      delete claims.auth_time;
      if (authTime !== null) claims.auth_time = authTime;
      raw.tokens.id_token = `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
      writeFileSync(file, JSON.stringify(raw));
    };
    if (provider === "codex") setClaims(transition === "codex-gain-claims" ? null : 1_760_000_000);
    let now = Date.now();
    const svc = new AccountsService(walkieHome, log, () => undefined, { home, poll: false, clock: () => now });
    const observe = () => svc.observe([{ agent: "fixture", runtime: provider === "claude" ? "claude-code" : "codex" }]);
    observe(); const id = svc.snapshot().accounts[0]!.id;
    const gen = () => provider === "claude" ? claudeFingerprint({ provider, dir: join(home, ".claude"), isDefault: true }, id)! : codexFingerprint(join(home, ".codex"))!;
    const old = gen();
    const usage: AccountUsage = { at: now + 1, state: "ok", reason: null, source: "session", until: null,
      windows: [{ kind: "session", scope: null, used_pct: 31, resets_at: now + 3_600_000, window_s: 18_000 }] };
    writeSessionReading(walkieHome, id, usage, now, old);
    // A newer but unrelated generation must never be promoted by the soft transition.
    writeSessionReading(walkieHome, id, { ...usage, at: now + 2, windows: [{ ...usage.windows[0]!, used_pct: 99 }] }, now, "unrelated");
    expect(svc.snapshot().accounts[0]?.usage?.windows[0]?.used_pct).toBe(31);
    now += 10;
    if (provider === "claude") { raw.claudeAiOauth.refreshToken = "synthetic-next-refresh"; writeFileSync(file, JSON.stringify(raw)); }
    else setClaims(transition === "codex-drop-claims" ? null : transition === "codex-hard" ? 1_760_000_100 : 1_760_000_000);
    observe(); expect(gen()).not.toBe(old);
    // A later write by a wrapper still using the old generation must stay fenced.
    writeSessionReading(walkieHome, id, { ...usage, at: now + 1, windows: [{ ...usage.windows[0]!, used_pct: 98 }] }, now, old);
    const snapshot = svc.snapshot().accounts[0]!;
    if (consumer === "snapshot" && transition === "codex-hard") {
      expect(snapshot.usage?.reason).toBe("reading_now"); expect(snapshot.usage?.windows).toEqual([]);
    } else if (consumer === "snapshot") expect(snapshot.usage).toEqual(usage);
    // Production candidate builder + selector used by pick and exec, consuming the daemon's account view.
    const entry: VaultEntry = { id, provider, label: "fixture", plan: null, policy: "local", share_with: [], created_at: now,
      expires_at: null, home: null, linked: true, gen: "vault-generation", home_at: now, personal: false };
    const view: AccountView = { key: `alex:${id}`, id, provider, label: "fixture", plan: null, owners: ["alex"], claimed_by: [],
      machines: [{ node_id: "node", hostname: "fixture", handle: "alex", online: true, self: true, agents: [], usage: snapshot.usage }],
      usage: snapshot.usage, usage_host: "fixture", last_seen: now };
    const candidates = candidatesFrom({ provider, entries: [entry], pooled: { accounts: [view], me: "alex" }, saved: new Map(), marks: {}, localLeases: new Map() });
    expect(select(candidates, { provider, now }).pick?.room).toBe(transition === "codex-hard" ? null : 69);
  });
}
