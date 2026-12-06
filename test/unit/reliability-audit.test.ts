import { afterEach, describe, expect, test } from "bun:test";
import type { Core } from "../../src/daemon/core.ts";
import { createRec, readRecs } from "../../src/daemon/orchestrator/recs.ts";
import type { PeerClient } from "../../src/daemon/peer-client.ts";
import { hostAvailability } from "../../src/daemon/seats/view.ts";
import { planService } from "../../src/daemon/service.ts";
import { Store } from "../../src/daemon/store.ts";
import { SyncManager } from "../../src/daemon/sync.ts";
import { stubHeader } from "../../src/protocol/header.ts";
import { verifyHeader } from "../../src/daemon/keys.ts";
import { REC_TTL_MS } from "../../src/protocol/talkie-recs.ts";
import { SEATS_AGENT, seatsChannel } from "../../src/protocol/seats.ts";
import type { Event, Stub } from "../../src/protocol/schemas.ts";
import { feed, makeCore } from "../helpers/core.ts";
import { createTeam, ev, memberEv, nodeEv, tnode } from "../helpers/events.ts";
import { recsWorld } from "../helpers/talkie-recs.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()?.(); });

describe("Sqwakie reliability & stall fixes", () => {
  test("talkie_rec query uses the partial index and caches across repeated reads until invalidation or expiry", async () => {
    const t = recsWorld(cleanups);
    const p = await t.project("Alpha", "ALP", { off: true });
    const c = t.card(p, "Ship fix");
    createRec(t.deps, t.moveRec(c), p.channel);

    const plan = t.core.store.db.query<{ detail: string }, []>(
      `EXPLAIN QUERY PLAN SELECT id, origin, seq, ts, received_at, author_handle, author_agent, json_extract(body, '$.talkie_rec') AS rec
       FROM events
       WHERE channel = 'p-test' AND ts > 0 AND kind = 'msg.post' AND redacted = 0 AND status = 'ok' AND json_extract(body, '$.talkie_rec.v') = 1
       ORDER BY ts DESC LIMIT 2000`,
    ).all().map((r) => r.detail).join("\n");
    expect(plan).toContain("USING INDEX events_talkie_rec");

    let sqlCalls = 0;
    const origQuery = t.core.store.db.query.bind(t.core.store.db);
    (t.core.store.db as any).query = (sql: string) => {
      const stmt = origQuery(sql);
      if (sql.includes("talkie_rec")) {
        return new Proxy(stmt, {
          get(target, prop) {
            const v = Reflect.get(target, prop, target);
            if (prop === "all" && typeof v === "function") {
              return (...args: unknown[]) => { sqlCalls++; return v.apply(target, args); };
            }
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      }
      return stmt;
    };

    expect(readRecs(t.deps)).toHaveLength(1);
    const afterFirst = sqlCalls;
    expect(afterFirst).toBeGreaterThan(0);

    // Polling repeatedly (even well past the old 2 s cache window) does zero SQL scans while unchanged.
    t.tick(10_000);
    expect(readRecs(t.deps)).toHaveLength(1);
    expect(sqlCalls).toBe(afterFirst);

    // Reaching expiry invalidates automatically.
    t.tick(REC_TTL_MS);
    expect(readRecs(t.deps)[0]?.status).toBe("expired");
    expect(sqlCalls).toBeGreaterThan(afterFirst);
  });

  test("hostAvailability caches remote host posts by seatsGen and updates immediately when a new post lands", () => {
    const auth = tnode("owner");
    const a = tnode("alex");
    const b = tnode("bea");
    const { team, create } = createTeam(auth);
    const A = makeCore(a, team, cleanups);
    const ch = seatsChannel(b.keys.nodeId);
    feed(A, [
      create,
      memberEv(team, auth, a, "owner"),
      memberEv(team, auth, b, "owner"),
      nodeEv(team, auth, a),
      nodeEv(team, auth, b),
      ev(team, auth, "channel.upsert", { name: ch, members: ["alex", "bea"], seats: true }),
    ]);

    const post1 = ev(team, b, "msg.post", {
      text: "host availability",
      seat: { v: 1, op: "host", state: "available", max: 4 },
    } as never, { channel: ch, agent: SEATS_AGENT });
    expect(A.ingest(post1, "remote").status).toBe("accepted");

    let queries = 0;
    const orig = A.store.queryEvents.bind(A.store);
    A.store.queryEvents = ((...args: Parameters<typeof orig>) => { queries++; return orig(...args); }) as typeof orig;

    expect(hostAvailability(A, b.keys.nodeId)).toMatchObject({ state: "available", max: 4 });
    expect(queries).toBe(1);
    // Repeated polls do not re-query SQLite.
    expect(hostAvailability(A, b.keys.nodeId)).toMatchObject({ state: "available", max: 4 });
    expect(hostAvailability(A, b.keys.nodeId)).toMatchObject({ state: "available", max: 4 });
    expect(queries).toBe(1);

    // New host post bumps seatsGen and invalidates immediately.
    const post2 = ev(team, b, "msg.post", {
      text: "host availability updated",
      seat: { v: 1, op: "host", state: "busy", max: 8 },
    } as never, { channel: ch, agent: SEATS_AGENT });
    expect(A.ingest(post2, "remote").status).toBe("accepted");
    expect(hostAvailability(A, b.keys.nodeId)).toMatchObject({ state: "busy", max: 8 });
    expect(queries).toBe(2);
  });

  test("catchUp refreshes peer liveness on every answered page during a long sync", async () => {
    let now = 10_000;
    const peerId = "bbbbbbbbbbbbbbbb";
    const originId = "aaaaaaaaaaaaaaaa";
    const nodes = new Map([
      ["self", { node_id: "self", login: "a", hostname: "self", pubkey: "k1", ip: "127.0.0.1", port: 1, revoked: false }],
      [peerId, { node_id: peerId, login: "b", hostname: "peer", pubkey: "k2", ip: "127.0.0.2", port: 1, revoked: false }],
    ]);
    let seq = 0;
    const core = {
      nodeId: "self",
      teamId: "team",
      roster: { nodes, members: new Map([["a", { login: "a", handle: "a", role: "owner" }]]) },
      store: {
        listMeta: () => [],
        vv: () => ({ [originId]: seq }),
        vvOf: () => seq,
        getRow: (id: string) => (Number(id.split(":")[1]) <= seq ? { id } : null),
        hasPending: () => false,
      },
      hub: { nodesChanged: () => {}, agentsChanged: () => {}, accountsChanged: () => {} },
      log: { warn: () => {} },
      ingest: (e: { seq: number }) => { seq = Math.max(seq, e.seq); return { status: "accepted" }; },
      fillableStubIds: () => [],
      isAuthority: () => true,
    } as unknown as Core;

    let pages = 0;
    const client = {
      pull: async (_addr: unknown, _origin: string, after: number) => {
        // Each page takes 20 s of wall time: 4 pages = 80 s > 45 s liveness window.
        now += 20_000;
        pages++;
        return { events: [{ id: `${originId}:${after + 1}`, origin: originId, seq: after + 1 }] };
      },
    } as unknown as PeerClient;

    const sync = new SyncManager(core, client, { livenessMs: 45_000, now: () => now });
    await sync.catchUp({ ip: "127.0.0.2", port: 1 }, originId, 4, peerId);
    expect(pages).toBe(4);
    expect(sync.isOnline(peerId, now)).toBe(true);
    expect(sync.peerState(peerId)?.lastSeen).toBe(now);
  });

  test("planService headless darwin mode targets user/<uid> with LimitLoadToSessionType=Background and ProcessType=Standard", () => {
    const plan = planService("/tmp/walkie-home", "darwin", { headless: true });
    expect(plan.platform).toBe("launchd");
    expect(plan.content).toContain("<key>ProcessType</key><string>Standard</string>");
    expect(plan.content).toContain("<key>LimitLoadToSessionType</key><string>Background</string>");
    expect(plan.load[0]?.[2]).toMatch(/^user\/\d+$/);
    expect(plan.unload[0]?.[2]).toMatch(/^user\/\d+\/dev\.walkie\.daemon$/);
    expect(plan.restart[3]).toMatch(/^user\/\d+\/dev\.walkie\.daemon$/);
  });

  test("compactSupersededStatuses turns old superseded statuses into valid signed stubs while keeping latest and surviving deleteSelfStubs", () => {
    const a = tnode("alex");
    const { team, create } = createTeam(a);
    let clock = 1_700_000_000_000;
    const A = makeCore(a, team, cleanups, { clock: () => clock });
    A.ingest(create, "local");

    const old1 = A.emit("agent.status", { agent: "cc-1", state: "working", runtime: "codex", title: "old work 1" }, { agent: "cc-1" });
    clock += 1_000;
    const old2 = A.emit("agent.status", { agent: "cc-1", state: "working", runtime: "codex", title: "old work 2" }, { agent: "cc-1" });
    clock += 1_000;
    const latest = A.emit("agent.status", { agent: "cc-1", state: "idle", runtime: "codex", title: "current" }, { agent: "cc-1" });

    // Advance 48 h so old1 and old2 are well past the 24 h cutoff; latest is also > 24 h old but is in agents_latest!
    const now = clock + 48 * 3_600_000;
    const compacted = A.store.compactSupersededStatuses(24 * 3_600_000, 100, now);
    expect(compacted).toBe(2);

    const row1 = A.store.getRow(old1.id)!;
    const row2 = A.store.getRow(old2.id)!;
    const row3 = A.store.getRow(latest.id)!;
    expect(row1.redacted).toBe(1);
    expect(row1.status).toBe("ok");
    expect(row1.reason).toBe("status_compacted");
    expect(row2.redacted).toBe(1);
    expect(row3.redacted).toBe(0);

    // Compacted stub carries a valid signed header.
    const stub1 = JSON.parse(row1.json) as Stub;
    expect(stub1.redacted).toBe(true);
    expect(stub1.kind).toBe("agent.status");
    expect(verifyHeader(stubHeader(stub1, team), stub1.hsig, a.keys.pubkey)).toBe(true);

    // Startup deleteSelfStubs preserves compacted self status stubs and vv stays continuous.
    expect(A.store.deleteSelfStubs(A.nodeId)).toBe(0);
    expect(A.store.vvOf(A.nodeId)).toBe(latest.seq);
    expect(A.store.getRow(old1.id)?.redacted).toBe(1);

    // Second pass is a no-op (latest stays full).
    expect(A.store.compactSupersededStatuses(24 * 3_600_000, 100, now)).toBe(0);
  });

  test("serveStatusInFull fast-paths superseded status_stubs without touching provenance or SQLite", () => {
    const a = tnode("alex");
    const { team, create } = createTeam(a);
    let clock = 1_700_000_000_000;
    const A = makeCore(a, team, cleanups, { clock: () => clock });
    A.ingest(create, "local");

    const s1 = A.emit("agent.status", { agent: "cc-fast", state: "working", runtime: "codex" }, { agent: "cc-fast" });
    clock += 1_000;
    const s2 = A.emit("agent.status", { agent: "cc-fast", state: "idle", runtime: "codex" }, { agent: "cc-fast" });

    // Warm in-memory agent table.
    expect(A.store.isLatestAgentEvent(s2.id)).toBe(true);
    expect(A.store.isLatestAgentEvent(s1.id)).toBe(false);

    let provCalls = 0;
    const origProv = A.store.statusProvenance.bind(A.store);
    A.store.statusProvenance = ((agent: string) => { provCalls++; return origProv(agent); }) as typeof origProv;

    expect(A.serveStatusInFull(s1 as Event)).toBe(false);
    expect(provCalls).toBe(0);
    expect(A.serveStatusInFull(s2 as Event)).toBe(true);
    expect(provCalls).toBe(1);
  });
});
