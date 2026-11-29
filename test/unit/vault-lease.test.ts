// ACCOUNTS-2 phase 3: handing a Claude setup-token from the owner's vault to another machine. Policy (own / shared +
// the owner's vault_sharing / local), replay and clock checks, the per-node rate limit, Codex never, and the reply
// sealed so only the requesting daemon's ephemeral key opens it. Logs name the account and node, never the token.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { z } from "zod";
import type { Core } from "../../src/daemon/core.ts";
import type { Logger } from "../../src/daemon/logger.ts";
import type { MemberRec } from "../../src/daemon/roster.ts";
import type { HttpError } from "../../src/daemon/http.ts";
import { grantLease, NonceBook, probeLease, requestLease, type PeerLeaseReq } from "../../src/daemon/vault-lease.ts";
import type { VaultSource } from "../../src/accounts/service.ts";
import type { VaultEntry } from "../../src/accounts/vault/vault.ts";
import { ephemeralKey } from "../../src/accounts/vault/seal.ts";
import { rememberPeerCapabilities } from "../../src/daemon/peer-capabilities.ts";
import { PeerCallError } from "../../src/daemon/peer-client.ts";
import { makeCore } from "../helpers/core.ts";
import { createTeam, now, tnode } from "../helpers/events.ts";

const TOKEN = ("sk" + "-ant-oat01-FAKEHANDOUTTOKEN0123456789abcdefghijk");
const A = "a".repeat(24);
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) (cleanups.pop() as () => void)(); });

const logs: string[] = [];
const spy: Logger = { debug: () => undefined, info: (m, f) => logs.push(JSON.stringify({ m, ...f })), warn: (m, f) => logs.push(JSON.stringify({ m, ...f })), error: (m, f) => logs.push(JSON.stringify({ m, ...f })) };

function vault(entries: Partial<VaultEntry>[]): VaultSource {
  const list = entries.map((e) => ({ id: A, provider: "claude", label: "Claude account", plan: null, policy: "own", share_with: [], created_at: 1, expires_at: null, home: null, linked: false, gen: "g1", ...e }) as VaultEntry);
  return { list: () => list, claudeToken: async () => TOKEN };
}

function owner(): { core: Core; alex: MemberRec; kira: MemberRec; create: import("../../src/protocol/schemas.ts").Event } {
  const alex = tnode("alex");
  const { team, create } = createTeam(alex);
  const core = makeCore(alex, team, cleanups);
  core.ingest(create, "local");
  (core as unknown as { log: Logger }).log = spy;
  return { core, create, alex: { login: alex.login, handle: "alex", role: "owner" }, kira: { login: "kira@example.com", handle: "kira", role: "member" } };
}

function req(over: Partial<PeerLeaseReq> = {}): PeerLeaseReq & { key: ReturnType<typeof ephemeralKey> } {
  const key = ephemeralKey();
  return { account: A, epk: key.publicKey, nonce: crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), ""), ts: now(), key, ...over };
}
const body = (r: ReturnType<typeof req>) => { const { key: _k, ...b } = r; return b; };

describe("grantLease (the owner's machine)", () => {
  test("a Kimi vault login refuses a remote lease with the rotating-token reason", async () => {
    const { core, alex } = owner();
    const d = { vault: vault([{ provider: "kimi", label: "Kimi account", home: "/tmp/fake-kimi-home", policy: "local" }]), sharing: true, nonces: new NonceBook() };
    await expect(grantLease(core, d, "node-2", alex, body(req()), now()))
      .rejects.toMatchObject({ code: "not_allowed", message: expect.stringMatching(/rotates its token.*cannot be leased/) });
  });

  test("own hand-outs exceed both former caps without consuming teammate budget", async () => {
    const { core, alex } = owner();
    const d = { vault: vault([{ policy: "own" }]), sharing: false, nonces: new NonceBook() };
    const clock = now();
    for (let i = 0; i < 300; i++) {
      const launcher = i % 2 ? "alex" : undefined;
      expect((await grantLease(core, d, "alex-host", alex, body(req({ launcher, ts: clock })), clock)).owner).toBe("alex");
    }
    for (let i = 0; i < 10; i++) await grantLease(core, d, "alex-host", alex, body(req({ launcher: "kira", ts: clock })), clock);
    await expect(grantLease(core, d, "alex-host", alex, body(req({ launcher: "kira", ts: clock })), clock)).rejects.toMatchObject({ code: "rate_limited" });
    expect((await grantLease(core, d, "alex-host", alex, body(req({ ts: clock })), clock)).owner).toBe("alex");
  });

  test("owner probe can be ready when a teammate seat's base budget is exhausted", async () => {
    const { core, alex } = owner();
    const d = { vault: vault([{ policy: "own" }]), sharing: false, nonces: new NonceBook() };
    const clock = now();
    await expect(probeLease(core, d, "alex-host", alex, { account: A, provider: "claude" }, clock)).rejects.toMatchObject({ code: "unavailable" });
    for (let i = 0; i < 10; i++) await grantLease(core, d, "alex-host", alex, body(req({ launcher: "kira", ts: clock })), clock);
    await expect(grantLease(core, d, "alex-host", alex, body(req({ launcher: "kira", ts: clock })), clock)).rejects.toMatchObject({ code: "rate_limited" });
    expect(await probeLease(core, d, "alex-host", alex, { account: A, provider: "claude" }, clock)).toEqual({ ready: true });
  }, 10_000);

  test("over an hour, the owner's busy fleet does not lift teammate-launched seats on the same machine above ten an hour", async () => {
    const { core, alex } = owner();
    writeFileSync(core.paths.config, JSON.stringify({ vault_own_lease_limit: 256 }));
    const d = { vault: vault([{ policy: "own" }]), sharing: false, nonces: new NonceBook() };
    const t0 = now();
    let ownerOk = 0, mateOk = 0;
    const ok = (p: Promise<unknown>) => p.then(() => true, () => false);
    for (let s = 0; s < 3600; s += 15) {
      const at = t0 + s * 1000;
      if (s % 30 === 0) { if (await ok(grantLease(core, d, "alex-host", alex, body(req({ launcher: "alex", ts: at })), at))) ownerOk++; }
      else if (s % 60 === 15) { if (await ok(grantLease(core, d, "alex-host", alex, body(req({ launcher: "kira", ts: at })), at))) mateOk++; }
    }
    expect(ownerOk).toBe(120);
    expect(mateOk).toBeLessThanOrEqual(20); // a burst of 10 plus 10 refilled in the hour
  });

  test("own-fleet hand-outs do not evict a teammate's current usage grant", async () => {
    const { core, alex, kira } = owner();
    writeFileSync(core.paths.config, JSON.stringify({ vault_own_lease_limit: 256 }));
    const d = { vault: vault([{ policy: "shared", share_with: ["kira"] }]), sharing: true,
      roomLeft: () => 90, nonces: new NonceBook(), grants: core.vaultGrants };
    const clock = now();
    const teammate = await grantLease(core, d, "kira-node", kira, body(req({ ts: clock })), clock);
    for (let i = 1; i <= 1025; i++) {
      const at = clock + i * 30_000;
      await grantLease(core, d, `alex-node-${i % 11}`, alex, body(req({ ts: at })), at);
    }
    expect(core.vaultGrants.valid(teammate.grant, A, "kira-node", clock + 1025 * 30_000)).toBe(true);
  });
  test("own-fleet configuration never increases a different person's hand-out budget", async () => {
    const { core, kira } = owner();
    writeFileSync(core.paths.config, JSON.stringify({ vault_own_lease_limit: 80 }));
    const d = { vault: vault([{ policy: "shared", share_with: ["kira"] }]), sharing: true, roomLeft: () => 90, nonces: new NonceBook() };
    const clock = now();
    for (let i = 0; i < 10; i++) await grantLease(core, d, "node-other", kira, body(req()), clock);
    await expect(grantLease(core, d, "node-other", kira, body(req()), clock)).rejects.toMatchObject({ code: "rate_limited" });
  });

  test("repeated readiness probes check policy and health without spending hand-outs", async () => {
    const { core, kira } = owner();
    const d = { vault: vault([{ policy: "shared", share_with: ["kira"] }]), sharing: true,
      roomLeft: () => 11, nonces: new NonceBook() };
    await expect(probeLease(core, d, "node-kira", kira, { account: A, provider: "claude" }, now()))
      .rejects.toMatchObject({ code: "unavailable" });
    for (let i = 0; i < 12; i++) expect(await probeLease(core, d, "node-kira", kira, { account: A, provider: "claude" }, now())).toEqual({ ready: true });
    expect((await grantLease(core, d, "node-kira", kira, body(req()), now())).owner).toBe("alex");
    await expect(probeLease(core, { ...d, roomLeft: () => 10 }, "node-kira", kira, { account: A, provider: "claude" }, now()))
      .rejects.toMatchObject({ code: "unavailable", message: "lease unavailable" });
  }, 15_000);
  test("probe exposes one unavailable response for owner-side account failures", async () => {
    const cases = [
      { reason: "not_found", entry: [], sharing: true, room: 11 },
      { reason: "not_allowed", entry: [{ policy: "shared", share_with: ["kira"] }], sharing: false, room: 11 },
      { reason: "reserved", entry: [{ policy: "shared", share_with: ["kira"] }], sharing: true, room: 10 },
      { reason: "expired", entry: [{ policy: "shared", share_with: ["kira"], expires_at: now() + 1000 }], sharing: true, room: 11 },
      { reason: "claude_token_unreadable", entry: [{ policy: "shared", share_with: ["kira"] }], sharing: true, room: 11, unreadable: true },
    ] satisfies Array<{ reason: string; entry: Partial<VaultEntry>[]; sharing: boolean; room: number; unreadable?: boolean }>;
    const replies: string[] = [];
    for (const item of cases) {
      const { core, kira } = owner();
      const source = vault([...item.entry]);
      const d = { vault: "unreadable" in item ? { ...source, claudeToken: async () => { throw new Error("private credential failure"); } } : source,
        sharing: item.sharing, roomLeft: () => item.room, nonces: new NonceBook() };
      try { await probeLease(core, d, "node-kira", kira, { account: A, provider: "claude" }, now()); }
      catch (error) { replies.push(JSON.stringify({ code: (error as HttpError).code, message: (error as Error).message, status: (error as HttpError).status })); }
      if (item.unreadable) await expect(probeLease(core, d, "node-kira", kira, { account: A, provider: "claude" }, now()))
        .rejects.toMatchObject({ code: "unavailable" });
      expect(logs.some((line) => line.includes(`"reason":"${item.reason}"`))).toBe(true);
    }
    expect(new Set(replies).size).toBe(1);
    expect(replies.length).toBe(cases.length);
    expect(replies[0]).toContain("unavailable");
  }, 8_000);
  test("absent and unreadable accounts have bounded refusal timing across repeated probes", async () => {
    const { core, alex } = owner();
    const absent = { vault: vault([]), sharing: false, nonces: new NonceBook() };
    const source = vault([{ policy: "own" }]);
    const unreadable = { vault: { ...source, claudeToken: async () => { await Bun.sleep(90); throw new Error("unreadable"); } },
      sharing: false, nonces: new NonceBook() };
    const durations: { absent: number[]; unreadable: number[] } = { absent: [], unreadable: [] };
    for (let i = 0; i < 5; i++) {
      for (const [name, deps] of [["absent", absent], ["unreadable", unreadable]] as const) {
        const start = performance.now();
        await expect(probeLease(core, deps, "node-alex-2", alex, { account: A, provider: "claude" }, now()))
          .rejects.toMatchObject({ code: "unavailable" });
        durations[name].push(performance.now() - start);
      }
    }
    const average = (samples: number[]) => samples.reduce((sum, value) => sum + value, 0) / samples.length;
    expect(durations.absent.every((duration) => duration >= 220)).toBe(true);
    expect(Math.abs(average(durations.absent) - average(durations.unreadable))).toBeLessThan(60);
  }, 10_000);
  test("cold probes share a deadline; a 2 s Keychain read later warms a healthy cache", async () => {
    const { core, alex } = owner();
    const present = vault([{ policy: "own" }]);
    let reads = 0;
    const cases = [
      { name: "absent", deps: { vault: vault([]), sharing: false, nonces: new NonceBook() } },
      { name: "slow", deps: { vault: { ...present, claudeToken: async () => { reads++; await Bun.sleep(2_000); return TOKEN; } }, sharing: false, nonces: new NonceBook() } },
    ];
    const durations: number[] = [];
    for (const item of cases) {
      const started = performance.now();
      await expect(probeLease(core, item.deps, `node-${item.name}`, alex, { account: A, provider: "claude" }, now()))
        .rejects.toMatchObject({ code: "unavailable" });
      durations.push(performance.now() - started);
    }
    expect(Math.min(...durations)).toBeGreaterThanOrEqual(650);
    expect(Math.max(...durations)).toBeLessThan(950);
    expect(Math.max(...durations) - Math.min(...durations)).toBeLessThan(100);
    await Bun.sleep(1_400);
    const warmStart = performance.now();
    expect(await probeLease(core, cases[1]!.deps, "node-slow", alex, { account: A, provider: "claude" }, now())).toEqual({ ready: true });
    expect(performance.now() - warmStart).toBeLessThan(950);
    expect(reads).toBe(1);
  }, 6_000);
  test("concurrent cold probes start at most one Keychain read", async () => {
    const { core, alex } = owner();
    let inFlight = 0;
    let peak = 0;
    let reads = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const d = { vault: { ...vault([{ policy: "own" }]), claudeToken: async () => {
      reads++;
      peak = Math.max(peak, ++inFlight);
      await held;
      inFlight--;
      return TOKEN;
    } }, sharing: false, nonces: new NonceBook() };
    try {
      const probes = Array.from({ length: 4 }, (_, i) => probeLease(core, d, `node-${i}`, alex, { account: A, provider: "claude" }, now()));
      const results = await Promise.allSettled(probes);
      expect(results.every((result) => result.status === "rejected" && (result.reason as HttpError).code === "unavailable")).toBe(true);
      expect(reads).toBe(1);
      expect(peak).toBe(1);
    } finally { release(); }
    await Bun.sleep(0);
    expect(await probeLease(core, d, "node-0", alex, { account: A, provider: "claude" }, now())).toEqual({ ready: true });
  }, 5_000);
  test("a warm probe queues a single background refresh before the 60 s cache expires", async () => {
    const { core, alex } = owner();
    let reads = 0;
    const source = vault([{ policy: "own" }]);
    const d = { vault: { ...source, claudeToken: async () => { reads++; return TOKEN; } }, sharing: false, nonces: new NonceBook() };
    await expect(probeLease(core, d, "node-first", alex, { account: A, provider: "claude" }, Date.now()))
      .rejects.toMatchObject({ code: "unavailable" });
    expect(reads).toBe(1);
    expect(await probeLease(core, d, "node-next", alex, { account: A, provider: "claude" }, Date.now() + 55_000)).toEqual({ ready: true });
    await Bun.sleep(0);
    expect(reads).toBe(2);
    expect(await probeLease(core, d, "node-last", alex, { account: A, provider: "claude" }, Date.now())).toEqual({ ready: true });
    expect(reads).toBe(2);
  }, 5_000);
  test("expired Claude subscription entries cannot be lent", async () => {
    const { core, alex } = owner();
    const d = { vault: vault([{ expires_at: now() - 1 }]), sharing: true, nonces: new NonceBook() };
    await expect(grantLease(core, d, "node-alex-2", alex, body(req()), now())).rejects.toMatchObject({ code: "expired" });
  });
  test("own-machines: the owner's other machine gets it; a teammate does not", async () => {
    const { core, alex, kira } = owner();
    const d = { vault: vault([{ policy: "own" }]), sharing: false, nonces: new NonceBook() };
    const r = req();
    const res = await grantLease(core, d, "node-alex-2", alex, body(r), now());
    expect(res.owner).toBe("alex");
    expect(JSON.stringify(res)).not.toContain("FAKEHANDOUT");
    await expect(grantLease(core, d, "node-kira", kira, body(req()), now())).rejects.toMatchObject({ code: "not_allowed" });
    expect(logs.join("\n")).not.toContain("FAKEHANDOUT");
    expect(logs.some((l) => l.includes("vault_lease_granted") && l.includes("node-alex-2"))).toBe(true);
  });

  test("shared: only listed teammates, and only while the owner has vault_sharing on; local: nobody", async () => {
    const { core, kira } = owner();
    const off = { vault: vault([{ policy: "shared", share_with: ["kira"] }]), sharing: false, nonces: new NonceBook() };
    await expect(grantLease(core, off, "node-kira", kira, body(req()), now())).rejects.toMatchObject({ code: "not_allowed" });
    const on = { ...off, sharing: true, roomLeft: () => 11 };
    expect((await grantLease(core, on, "node-kira", kira, body(req()), now())).owner).toBe("alex");
    const arvid: MemberRec = { login: "arvid@example.com", handle: "arvid", role: "member" };
    await expect(grantLease(core, on, "node-arvid", arvid, body(req()), now())).rejects.toMatchObject({ code: "not_allowed" });
    const local = { vault: vault([{ policy: "local" }]), sharing: true, nonces: new NonceBook() };
    await expect(grantLease(core, local, "node-kira", kira, body(req()), now())).rejects.toMatchObject({ code: "not_allowed" });
  });

  test("cross-person shared and company leases preserve the owner's 10% reserve", async () => {
    const { core, kira } = owner();
    for (const policy of ["shared", "own"] as const) {
      const allowed = { vault: vault([{ policy, share_with: ["kira"], personal: false }]), sharing: true,
        teamPolicy: () => policy === "own" ? "company" as const : "per-account" as const,
        roomLeft: () => 11, nonces: new NonceBook() };
      expect((await grantLease(core, allowed, "node-kira", kira, body(req({ agent: "seat-1" })), now())).owner).toBe("alex");
      for (const room of [10, 9]) {
        const d = { vault: vault([{ policy, share_with: ["kira"], personal: false }]), sharing: true,
          teamPolicy: () => policy === "own" ? "company" as const : "per-account" as const,
          roomLeft: () => room, nonces: new NonceBook() };
        await expect(grantLease(core, d, "node-kira", kira, body(req({ agent: "seat-1" })), now())).rejects.toMatchObject({ code: "reserved" });
      }
    }
  });

  test("replays, stale requests, Codex accounts and unknown accounts are refused", async () => {
    const { core, alex } = owner();
    const d = { vault: vault([{ policy: "own" }, { id: "b".repeat(24), provider: "codex", policy: "own" }]), sharing: false, nonces: new NonceBook() };
    const r = req();
    await grantLease(core, d, "node-2", alex, body(r), now());
    await expect(grantLease(core, d, "node-2", alex, body(r), now())).rejects.toMatchObject({ code: "replay" });
    await expect(grantLease(core, d, "node-2", alex, body(req({ ts: now() - 120_000 })), now())).rejects.toMatchObject({ code: "stale" });
    await expect(grantLease(core, d, "node-2", alex, body(req({ account: "b".repeat(24) })), now())).rejects.toMatchObject({ code: "not_found" });
    await expect(grantLease(core, d, "node-2", alex, body(req({ account: "c".repeat(24) })), now())).rejects.toMatchObject({ code: "not_found" });
    await expect(grantLease(core, d, "node-2", alex, { ...body(req()), extra: 1 }, now())).rejects.toMatchObject({ code: "invalid" });
    for (let i = 0; i < 11; i++) await grantLease(core, d, "node-2", alex, body(req()), now());
  });
});

describe("requestLease (the machine that needs the token)", () => {
  test("an API key from a claimed Claude account is refused instead of used as a fallback", async () => {
    const own = owner();
    const alex2 = tnode("alex", "alex@example.com", "alex-mini");
    const requester = makeCore(alex2, own.core.teamId as string, cleanups);
    requester.ingest(own.create, "remote");
    const fake = { ...vault([{ policy: "own" }]), claudeToken: async () => "sk-ant-api03-FAKEKEY" };
    const d = { vault: fake, sharing: false, nonces: new NonceBook() };
    const call = async (_addr: { ip: string; port: number }, b: PeerLeaseReq) => grantLease(own.core, d, requester.nodeId, own.alex, b, now());
    await expect(requestLease(requester, call, { account: A, node: own.core.nodeId }, now())).rejects.toMatchObject({ code: "unavailable" });
  });
  test("opens the sealed reply with its own ephemeral key; a reply for another context is rejected", async () => {
    const own = owner();
    const alex2 = tnode("alex", "alex@example.com", "alex-mini");
    const requester = makeCore(alex2, own.core.teamId as string, cleanups);
    // The requester knows the owner's node from the team's creation event.
    requester.ingest(own.create, "remote");
    const ownerNode = own.core.nodeId;
    expect(requester.roster.nodes.has(ownerNode)).toBe(true);
    const d = { vault: vault([{ policy: "own" }]), sharing: false, nonces: new NonceBook() };
    rememberPeerCapabilities(requester.store, ownerNode, { version: "0.2.0-pre.12", caps: ["lease_launcher_v1"] });
    let forwardedLauncher: string | undefined;
    const call = async (_addr: { ip: string; port: number }, b: PeerLeaseReq) => {
      forwardedLauncher = b.launcher;
      return grantLease(own.core, d, requester.nodeId, own.alex, b, now());
    };
    const got = await requestLease(requester, call, { account: A, node: ownerNode, agent: "cc-abc123", launcher: "alex" }, now());
    expect(got).toMatchObject({ token: TOKEN, owner: "alex", grant: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(forwardedLauncher).toBe("alex");
    // A reply sealed for another requester node does not open here.
    const wrong = async (_a: { ip: string; port: number }, b: PeerLeaseReq) => grantLease(own.core, { ...d, nonces: new NonceBook() }, "someone-else", own.alex, b, now());
    await expect(requestLease(requester, wrong, { account: A, node: ownerNode }, now())).rejects.toMatchObject({ code: "bad_lease" });
    await expect(requestLease(requester, call, { account: A, node: requester.nodeId }, now())).rejects.toMatchObject({ code: "invalid" });
  });
  // The lease request schema of the released pre.10.1 and pre.11 vault holders: strict, without `launcher`; they parse
  // it before spending a hand-out or the nonce, and refuse anything else with 400 invalid.
  const OlderHolderLeaseReq = z.object({
    account: z.string().regex(/^[0-9a-f]{24}$/), agent: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/).optional(),
    epk: z.string().regex(/^[A-Za-z0-9_-]{43}$/), nonce: z.string().regex(/^[0-9a-f]{32}$/), ts: z.number().int().nonnegative(),
  }).strict();
  function holderPair() {
    const own = owner();
    const requester = makeCore(tnode("alex", "alex@example.com", "alex-mini"), own.core.teamId as string, cleanups);
    requester.ingest(own.create, "remote");
    const d = { vault: vault([{ policy: "own" }]), sharing: false, nonces: new NonceBook() };
    const bodies: PeerLeaseReq[] = [];
    const olderHolder = async (_addr: { ip: string; port: number }, b: PeerLeaseReq) => {
      bodies.push(b);
      if (!OlderHolderLeaseReq.safeParse(b).success) throw new PeerCallError(400, "invalid", "bad lease request");
      return grantLease(own.core, d, requester.nodeId, own.alex, b, now());
    };
    return { own, requester, d, bodies, olderHolder };
  }

  test("a seat lease from an upgraded host works against a pre.11 or pre.10.1 holder (no launcher capability)", async () => {
    const { own, requester, bodies, olderHolder } = holderPair();
    const got = await requestLease(requester, olderHolder, { account: A, node: own.core.nodeId, agent: "seat-abc", launcher: "alex" }, now());
    expect(got).toMatchObject({ token: TOKEN, owner: "alex" });
    expect(bodies.length).toBe(1);
    expect("launcher" in bodies[0]!).toBe(false);
  });

  test("a holder with stale capabilities that refuses the launcher is asked once more without it", async () => {
    const { own, requester, bodies, olderHolder } = holderPair();
    rememberPeerCapabilities(requester.store, own.core.nodeId, { version: "0.2.0-pre.12", caps: ["lease_launcher_v1"] });
    const got = await requestLease(requester, olderHolder, { account: A, node: own.core.nodeId, agent: "seat-abc", launcher: "alex" }, now());
    expect(got).toMatchObject({ token: TOKEN, owner: "alex" });
    expect(bodies.map((b) => b.launcher)).toEqual(["alex", undefined]);
    expect(bodies[0]!.nonce).not.toBe(bodies[1]!.nonce);
    // Only a refusal of the request's shape is retried; a rate limit or policy refusal is final.
    const limited = async (_addr: { ip: string; port: number }, b: PeerLeaseReq): Promise<never> => {
      bodies.push(b); throw new PeerCallError(429, "rate_limited", "too many hand-outs from this machine; try later");
    };
    bodies.length = 0;
    await expect(requestLease(requester, limited, { account: A, node: own.core.nodeId, launcher: "alex" }, now())).rejects.toMatchObject({ status: 429 });
    expect(bodies.length).toBe(1);
  });

  test("an owner-launched lease to a holder without a verified launcher capability is logged once per holder", async () => {
    const { own, requester, olderHolder } = holderPair();
    const warnings: string[] = [];
    (requester as unknown as { log: Logger }).log = { debug: () => undefined, info: () => undefined,
      warn: (m, f) => warnings.push(JSON.stringify({ m, ...f })), error: () => undefined };
    for (let i = 0; i < 3; i++) await requestLease(requester, olderHolder, { account: A, node: own.core.nodeId, launcher: "alex" }, now());
    await requestLease(requester, olderHolder, { account: A, node: own.core.nodeId }, now());
    const unverified = warnings.filter((w) => w.includes("vault_lease_launcher_unverified"));
    expect(unverified.length).toBe(1);
    expect(unverified[0]).toContain(own.core.nodeId);
  });

  test("a launcher is never retried or sent when the request had none", async () => {
    const { own, requester, bodies, olderHolder } = holderPair();
    rememberPeerCapabilities(requester.store, own.core.nodeId, { version: "0.2.0-pre.12", caps: ["lease_launcher_v1"] });
    expect(await requestLease(requester, olderHolder, { account: A, node: own.core.nodeId }, now())).toMatchObject({ token: TOKEN });
    expect(bodies.length).toBe(1);
    expect("launcher" in bodies[0]!).toBe(false);
  });
});
