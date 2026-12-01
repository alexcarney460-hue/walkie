import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountId } from "../../src/accounts/mask.ts";
import { selectOwnFirst } from "../../src/accounts/select.ts";
import {
  decodeGoKeyringSecret,
  googleAgyExpiry,
  googleAgyLeaseCopy,
  isGoogleAgyAccessOnly,
  readLocalAgyToken,
} from "../../src/accounts/vault/google-access.ts";
import { finalGoogleHome, pendingGoogleHome, writeGoogleAgyVaultFiles, writeGoogleVaultFiles } from "../../src/accounts/vault/google-home.ts";
import { removeGoogleLeaseHome, sweepGoogleLeaseHomes, writeGoogleLeaseHome } from "../../src/accounts/vault/google-lease-home.ts";
import { Vault } from "../../src/accounts/vault/vault.ts";
import { vaultOf } from "../../src/accounts/service.ts";
import { addGoogle, AGENT_TTY } from "../../src/cli/commands/vault.ts";
import { parseArgs } from "../../src/cli/args.ts";
import { CLI_BOOLEANS } from "../../src/cli/booleans.ts";
import { makeCtx } from "../../src/cli/context.ts";
import { GrantBook, grantLease, NonceBook, probeLease, requestLease, type VaultPeerDeps } from "../../src/daemon/vault-lease.ts";
import type { Core } from "../../src/daemon/core.ts";
import type { MemberRec, NodeRec } from "../../src/daemon/roster.ts";
import { splitAccountsSnapshotForPeer, type AccountsSnapshot, type AccountView } from "../../src/protocol/accounts.ts";
import { candidatesFrom } from "../../src/switch/accounts.ts";

const tempDirs: string[] = [];
function makeTmp(prefix = "walkie-agy-vault-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const FAKE_ACCESS = ["ya", "29.fake-antigravity-access-fixture"].join("");
const FAKE_REFRESH = ["1//", "fake-antigravity-refresh-fixture"].join("");
const FAKE_EXPIRED = ["ya", "29.fake-expired-fixture"].join("");
const FAKE_FRESH = ["ya", "29.fake-renewed-fixture"].join("");

function makeAgyTokenJson(overrides: Partial<{ access: string; refresh: string; expiry: string; email: string }> = {}): string {
  return JSON.stringify({
    token: {
      access_token: overrides.access ?? FAKE_ACCESS,
      token_type: "Bearer",
      refresh_token: overrides.refresh ?? FAKE_REFRESH,
      expiry: overrides.expiry ?? new Date(Date.now() + 45 * 60_000).toISOString(),
      expires_in: 2700,
    },
    auth_method: "consumer",
    id_token_email: overrides.email ?? "owner@example.test",
  });
}

describe("Google Antigravity access-only credential helpers", () => {
  test("googleAgyLeaseCopy strips refresh_token and email, rejects near-expiry tokens", () => {
    const now = Date.now();
    const raw = makeAgyTokenJson({ expiry: new Date(now + 40 * 60_000).toISOString() });
    const copy = googleAgyLeaseCopy(raw, now);
    expect(copy).not.toBeNull();
    expect(isGoogleAgyAccessOnly(copy!.json)).toBe(true);
    expect(copy!.json).not.toContain("refresh-fixture");
    expect(copy!.json).not.toContain("owner@example.test");
    const parsed = JSON.parse(copy!.json);
    expect(parsed.token.refresh_token).toBe("");
    expect(parsed.id_token_email).toBe("");
    expect(parsed.token.access_token).toBe(FAKE_ACCESS);
    expect(googleAgyExpiry(raw)).toBeGreaterThan(now);

    // Near-expiry (< 10 min) is refused
    const soon = makeAgyTokenJson({ expiry: new Date(now + 5 * 60_000).toISOString() });
    expect(googleAgyLeaseCopy(soon, now)).toBeNull();

    // Borrower guard rejects tokens carrying refresh_token or email
    expect(isGoogleAgyAccessOnly(raw)).toBe(false);
    expect(isGoogleAgyAccessOnly(JSON.stringify({ token: { access_token: FAKE_ACCESS, refresh_token: "" }, id_token_email: "leak@example.test" }))).toBe(false);
  });

  test("decodeGoKeyringSecret decodes go-keyring-base64 payloads and readLocalAgyToken reads file or keychain", () => {
    const raw = makeAgyTokenJson();
    const encoded = `go-keyring-base64:${Buffer.from(raw, "utf8").toString("base64")}`;
    expect(decodeGoKeyringSecret(encoded)).toBe(raw);

    const home = makeTmp("agy-home-");
    const fromKc = readLocalAgyToken(home, { allowKeychain: true, keychain: () => decodeGoKeyringSecret(encoded) });
    expect(fromKc?.source).toBe("keychain");
    expect(fromKc?.stored.id_token_email).toBe("owner@example.test");

    const fileDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(fileDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(fileDir, "antigravity-oauth-token"), raw, { mode: 0o600 });
    const fromFile = readLocalAgyToken(home, { allowKeychain: false });
    expect(fromFile?.source).toBe("file");
    expect(fromFile?.stored.token.access_token).toContain("fake-antigravity");
  });
});

describe("Google Antigravity leased app_data_dir lifecycle", () => {
  test("creates 0700 lease dir, symlinks shared state without auth files, cleans up without following symlinks, sweeps dead pids", () => {
    const home = makeTmp("agy-lease-home-");
    const baseApp = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(baseApp, "conversations"), { recursive: true, mode: 0o700 });
    writeFileSync(join(baseApp, "settings.json"), '{"model":"Gemini 4 Neon (XHigh)"}\n', { mode: 0o600 });
    writeFileSync(join(baseApp, "conversations", "keep.txt"), "precious", { mode: 0o600 });
    // Decoy auth files in base dir MUST NOT be linked into the lease dir
    writeFileSync(join(baseApp, "antigravity-oauth-token"), makeAgyTokenJson(), { mode: 0o600 });
    writeFileSync(join(baseApp, "antigravity-keyring-unavailable"), "1", { mode: 0o600 });

    const copy = googleAgyLeaseCopy(makeAgyTokenJson())!;
    expect(() => writeGoogleLeaseHome("0123456789abcdef", makeAgyTokenJson(), { home })).toThrow(/not access-only/);

    const lease = writeGoogleLeaseHome("0123456789abcdef", copy.json, { home, pid: 99999999 });
    expect(lease.appDataDir).toBe("walkie-agy-lease-0123456789abcdef");
    expect(lstatSync(lease.dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(lease.dir, "antigravity-oauth-token")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(lease.dir, "settings.json")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(lease.dir, "conversations")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(lease.dir, "antigravity-keyring-unavailable"))).toBe(false);
    expect(readFileSync(join(lease.dir, "antigravity-oauth-token"), "utf8")).not.toContain("refresh-token-SECRET");

    // Sweep removes dead-PID lease dir while preserving real base files!
    const swept = sweepGoogleLeaseHomes(home);
    expect(swept).toBe(1);
    expect(existsSync(lease.dir)).toBe(false);
    expect(readFileSync(join(baseApp, "conversations", "keep.txt"), "utf8")).toBe("precious");
    expect(existsSync(join(baseApp, "settings.json"))).toBe(true);

    // Explicit remove also leaves real base files intact
    const lease2 = writeGoogleLeaseHome("fedcba9876543210", copy.json, { home, pid: process.pid });
    expect(sweepGoogleLeaseHomes(home)).toBe(0); // alive PID is kept
    removeGoogleLeaseHome(lease2.dir, home);
    expect(existsSync(lease2.dir)).toBe(false);
    expect(readFileSync(join(baseApp, "conversations", "keep.txt"), "utf8")).toBe("precious");
  });
});

describe("Google Antigravity vault policy, add --agy, peer leasing, and company pool", () => {
  test("vault allows own/shared policy for Antigravity-backed Google entries while blocking Colab-only ones", async () => {
    const root = makeTmp("agy-vault-");
    const walkieHome = join(root, ".walkie");
    const home = join(root, "home");
    mkdirSync(walkieHome, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), makeAgyTokenJson(), { mode: 0o600 });

    const vault = Vault.open(walkieHome);
    try {
      // Colab-only entry still refuses non-local policy
      const colabId = accountId("google", "sub-colab-only");
      const p1 = pendingGoogleHome(walkieHome);
      writeGoogleVaultFiles(walkieHome, p1, { token: FAKE_ACCESS, refresh_token: FAKE_REFRESH }, {
        sub: "sub-colab-only", label: "co***@ex***.test", plan: null, added_at: Date.now(),
      });
      vault.addGoogle({ id: colabId, label: "co***@ex***.test", plan: null, home: finalGoogleHome(p1, walkieHome, colabId) });
      expect(vault.hasGoogleAgy(colabId)).toBe(false);
      expect(() => vault.setPolicy(colabId, "own")).toThrow(/stay on the machine/);
      expect(vaultOf(vault.get(colabId)!, true, false).company).toBeUndefined();

      // Add Antigravity entry via addGoogle(..., { forceAgy: true })
      const fakeFetch = (async (url: string) => {
        if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
          return new Response(JSON.stringify({ id: "sub-agy-1", email: "owner@example.test" }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const ctx = makeCtx(parseArgs(["google", "--agy", "--plan", "AI Ultra", "--yes"], CLI_BOOLEANS));
      const entry = await addGoogle(ctx, vault, AGENT_TTY, walkieHome, fakeFetch, home, { forceAgy: true });
      expect(entry.provider).toBe("google");
      expect(entry.id).toBe(accountId("google", "sub-agy-1"));
      expect(entry.label).toBe("ow***@ex***.test");
      expect(entry.plan).toBe("AI Ultra");
      expect(vault.hasGoogleAgy(entry.id)).toBe(true);

      // Antigravity-backed Google entry allows own & shared policies and advertises company pool
      const ownEntry = vault.setPolicy(entry.id, "own");
      expect(ownEntry.policy).toBe("own");
      expect(vaultOf(ownEntry, true, true).company).toBe(true);
    } finally {
      vault.close();
    }
  });

  test("X25519 peer grantLease / requestLease / probeLease leases access-only Google Antigravity token and renews on demand", async () => {
    const root = makeTmp("agy-peer-lease-");
    const walkieHome = join(root, ".walkie");
    mkdirSync(walkieHome, { recursive: true, mode: 0o700 });
    const vault = Vault.open(walkieHome);
    const id = accountId("google", "sub-peer-1");
    const pending = pendingGoogleHome(walkieHome);
    // Start with an EXPIRED access token to test on-demand renewal inside grantLease!
    writeGoogleAgyVaultFiles(walkieHome, pending, makeAgyTokenJson({
      access: FAKE_EXPIRED,
      expiry: new Date(Date.now() - 60_000).toISOString(),
    }), { sub: "sub-peer-1", label: "ow***@ex***.test", plan: "AI Ultra", added_at: Date.now() });
    const finalDir = finalGoogleHome(pending, walkieHome, id);
    vault.addGoogle({ id, label: "ow***@ex***.test", plan: "AI Ultra", home: finalDir });
    vault.setPolicy(id, "own");

    const ownerMember: MemberRec = { login: "owner@example.test", handle: "owner", display_name: "Owner", role: "owner" };
    const mateMember: MemberRec = { login: "mate@example.test", handle: "mate", display_name: "Mate", role: "member" };
    const ownerNode: NodeRec = { node_id: "node-owner-1111", hostname: "owner-box", ip: "100.64.0.1", port: 7458, login: ownerMember.login, pubkey: "a".repeat(64), revoked: false };
    const peerNode: NodeRec = { node_id: "node-peer-2222", hostname: "peer-box", ip: "100.64.0.2", port: 7458, login: ownerMember.login, pubkey: "b".repeat(64), revoked: false };
    const mateNode: NodeRec = { node_id: "node-mate-3333", hostname: "mate-box", ip: "100.64.0.3", port: 7458, login: mateMember.login, pubkey: "c".repeat(64), revoked: false };
    const nodes = new Map([[ownerNode.node_id, ownerNode], [peerNode.node_id, peerNode], [mateNode.node_id, mateNode]]);
    const members = new Map([[ownerMember.login, ownerMember], [mateMember.login, mateMember]]);
    const log = { info: () => undefined, warn: () => undefined, debug: () => undefined, error: () => undefined };

    const ownerCore = {
      nodeId: ownerNode.node_id,
      paths: { home: walkieHome },
      roster: { nodes, members },
      me: () => ownerMember,
      log,
      accounts: null,
      store: { getMeta: () => null },
    } as unknown as Core;
    const peerCore = {
      nodeId: peerNode.node_id,
      paths: { home: walkieHome },
      roster: { nodes, members },
      me: () => ownerMember,
      log,
      store: { getMeta: () => null },
    } as unknown as Core;
    const mateCore = {
      nodeId: mateNode.node_id,
      paths: { home: walkieHome },
      roster: { nodes, members },
      me: () => mateMember,
      log,
      store: { getMeta: () => null },
    } as unknown as Core;

    let renewedCount = 0;
    const deps: VaultPeerDeps = {
      vault,
      sharing: false,
      nonces: new NonceBook(),
      grants: new GrantBook(),
      teamPolicy: () => "company",
      roomLeft: () => null, // Google Antigravity has no percentage usage meter
      renewGoogle: async (acctId) => {
        renewedCount++;
        if (acctId !== id) return false;
        writeGoogleAgyVaultFiles(walkieHome, finalDir, makeAgyTokenJson({
          access: FAKE_FRESH,
          expiry: new Date(Date.now() + 55 * 60_000).toISOString(),
        }));
        return true;
      },
    };

    try {
      // Owner's second machine leases it -> triggers on-demand renewal and receives sealed access-only token
      const leased = await requestLease(
        peerCore,
        (_addr, body) => grantLease(ownerCore, deps, peerNode.node_id, ownerMember, body),
        { account: id, node: ownerNode.node_id, provider: "google" },
      );
      expect(renewedCount).toBe(1);
      expect(leased.google_auth).toBeDefined();
      expect(isGoogleAgyAccessOnly(leased.google_auth!)).toBe(true);
      expect(leased.google_auth).toContain(FAKE_FRESH);
      expect(leased.google_auth).not.toContain("refresh-fixture");
      expect(leased.google_auth).not.toContain("owner@example.test");

      // Teammate borrows via Company Pool even though Google has no percentage meter
      const mateLeased = await requestLease(
        mateCore,
        (_addr, body) => grantLease(ownerCore, deps, mateNode.node_id, mateMember, body),
        { account: id, node: ownerNode.node_id, provider: "google" },
      );
      expect(renewedCount).toBe(1); // fresh token reused without extra renewal
      expect(isGoogleAgyAccessOnly(mateLeased.google_auth!)).toBe(true);

      // Probe succeeds once warmed
      await expect(probeLease(ownerCore, deps, peerNode.node_id, ownerMember, { account: id, provider: "google" })).rejects.toThrow();
      await Bun.sleep(50);
      const probed = await probeLease(ownerCore, deps, peerNode.node_id, ownerMember, { account: id, provider: "google" });
      expect(probed).toEqual({ ready: true });
    } finally {
      vault.close();
    }
  });

  test("candidatesFrom + selectOwnFirst selects peer Google account and splitAccountsSnapshotForPeer isolates Google leases", () => {
    const now = Date.now();
    const id = accountId("google", "sub-select-1");
    const pooledAccount: AccountView = {
      key: `owner:${id}`,
      id,
      provider: "google",
      label: "ow***@ex***.test",
      plan: "AI Ultra",
      owners: ["owner"],
      claimed_by: [],
      machines: [{
        node_id: "node-owner-1111",
        hostname: "owner-box",
        handle: "owner",
        online: true,
        self: false,
        agents: [],
        usage: { at: now, state: "unknown", reason: "no_usage_api", source: "none", windows: [], until: null },
        vault: { policy: "own", gen: "abcd1234", company: true, home_at: now - 10_000 },
      }],
      usage: { at: now, state: "unknown", reason: "no_usage_api", source: "none", windows: [], until: null },
      usage_host: "owner-box",
      usage_node_id: "node-owner-1111",
      last_seen: now,
      vault: { policy: "own", gen: "abcd1234", company: true, home_at: now - 10_000 },
      leases: [],
    };

    // Owner's own other machine picks it
    const ownCands = candidatesFrom({
      provider: "google",
      entries: [],
      pooled: { accounts: [pooledAccount], me: "owner", team: "company", role: "owner" },
      saved: new Map(),
      marks: {},
      localLeases: new Map(),
    });
    const ownSel = selectOwnFirst(ownCands, { provider: "google", now });
    expect(ownSel.pick?.id).toBe(id);
    expect(ownSel.pick?.source).toBe("peer");

    // Teammate picks it via Company Pool
    const mateCands = candidatesFrom({
      provider: "google",
      entries: [],
      pooled: { accounts: [pooledAccount], me: "mate", team: "company", role: "member" },
      saved: new Map(),
      marks: {},
      localLeases: new Map(),
    });
    const mateSel = selectOwnFirst(mateCands, { provider: "google", now });
    expect(mateSel.pick?.id).toBe(id);
    expect(mateSel.pick?.pooled).toBe(true);

    // Wire backward compatibility: Google leases go into google_accounts.leases, never legacy accounts.leases
    const snap: AccountsSnapshot = {
      at: now,
      accounts: [],
      leases: [
        { account: accountId("codex", "u1"), provider: "codex", since: now },
        { account: id, provider: "google", since: now },
      ],
    };
    const split = splitAccountsSnapshotForPeer(snap);
    expect(split.accounts?.leases?.map((l) => l.provider)).toEqual(["codex"]);
    expect(split.google_accounts?.leases?.map((l) => l.provider)).toEqual(["google"]);
  });
});
