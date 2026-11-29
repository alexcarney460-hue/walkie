import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexIdentityFrom } from "../../src/accounts/adapters/codex.ts";
import { codexLeaseCopy } from "../../src/accounts/vault/codex-access.ts";
import { AccountsService, TOKEN_LOGIN_TTL_MS } from "../../src/accounts/service.ts";
import { createLogger } from "../../src/daemon/logger.ts";
import { Store } from "../../src/daemon/store.ts";
import { MAX_ACCOUNTS_PER_NODE, MAX_PEER_ACCOUNTS_PER_NODE, splitAccountsSnapshotForPeer, type AccountsSnapshot } from "../../src/protocol/accounts.ts";
import type { Event } from "../../src/protocol/schemas.ts";

function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.sig`;
}

describe("Sqwakie forensic hardening", () => {
  test("codexIdentityFrom ignores borrowed .lease access-only copies (prevents ChatGPT account ghosts)", () => {
    const now = Date.now();
    const realAuth = {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        access_token: fakeJwt({ exp: Math.floor((now + 3 * 3600_000) / 1000) }),
        id_token: fakeJwt({ email: "casey@example.com", sub: "user-123", "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: "acct-99", chatgpt_user_id: "user-123" } }),
        refresh_token: "fixture-rt",
        account_id: "acct-99",
      },
    };
    const realIdent = codexIdentityFrom(realAuth);
    expect(realIdent).not.toBeNull();
    expect(realIdent?.label).toBe("ca***@ex***.com");

    const lease = codexLeaseCopy(JSON.stringify(realAuth), now);
    expect(lease).not.toBeNull();
    expect(codexIdentityFrom(JSON.parse(lease!.json))).toBeNull();
  });

  test("splitAccountsSnapshotForPeer caps legacy wire accounts to MAX_PEER_ACCOUNTS_PER_NODE (16) while local allows 64", () => {
    expect(MAX_ACCOUNTS_PER_NODE).toBe(64);
    expect(MAX_PEER_ACCOUNTS_PER_NODE).toBe(16);
    const snap: AccountsSnapshot = {
      at: 1_700_000_000_000,
      accounts: Array.from({ length: 24 }, (_, i) => ({
        id: i.toString(16).padStart(24, "0"),
        provider: i === 23 ? "google" : "codex",
        label: i === 23 ? "ga***@gm***.com" : "al***@gm***.com",
        plan: "Pro",
        agents: [],
        usage: null,
        last_seen: 1_700_000_000_000 - i * 1000,
      })),
    };
    const split = splitAccountsSnapshotForPeer(snap);
    expect(split.accounts?.accounts.length).toBe(16);
    expect(split.google_accounts?.accounts.length).toBe(1);
    expect(split.google_accounts?.accounts[0]?.provider).toBe("google");
  });

  test("0-agent token_login records expire after TOKEN_LOGIN_TTL_MS instead of 7 days", () => {
    const dir = mkdtempSync(join(tmpdir(), "walkie-hardening-"));
    try {
      let now = 1_700_000_000_000;
      const log = createLogger({ level: "error" });
      const svc = new AccountsService(dir, log, () => undefined, { home: dir, clock: () => now, poll: false });
      svc.observe([{ agent: "cc-1", runtime: "claude-code", token_login: true }]);
      expect(svc.snapshot().accounts.some((a) => a.label === "Token login")).toBe(true);
      // Session exits -> 0 agents
      svc.observe([]);
      expect(svc.snapshot().accounts.some((a) => a.label === "Token login")).toBe(true);
      // Advance past TOKEN_LOGIN_TTL_MS (5 min)
      now += TOKEN_LOGIN_TTL_MS + 1_000;
      svc.observe([]);
      expect(svc.snapshot().accounts.some((a) => a.label === "Token login")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Store caches countEvents() and asksWithReplies() and invalidates on inserts", () => {
    const dir = mkdtempSync(join(tmpdir(), "walkie-store-cache-"));
    try {
      const store = new Store(join(dir, "walkie.db"));
      expect(store.countEvents()).toBe(0);
      const baseAsks = store.asksWithReplies();
      expect(baseAsks.rows.length).toBe(0);
      const gen0 = store.asksGen;
      const seatsGen0 = store.seatsGen;

      const ev1: Event = {
        v: 1, team: "team000000000001", id: "node000000000001:1", origin: "node000000000001", seq: 1, ts: 1000,
        author: { handle: "casey", node: "node000000000001" }, kind: "ask", channel: "general",
        body: { to: "@casey", text: "hi", expires_at: 9999999999999 }, sig: "sig1",
      };
      store.insertEvent(ev1, "ok", null);
      expect(store.countEvents()).toBe(1);
      expect(store.asksGen).toBeGreaterThan(gen0);
      expect(store.seatsGen).toBe(seatsGen0);
      expect(store.asksWithReplies().rows.length).toBe(1);

      const ev2: Event = {
        v: 1, team: "team000000000001", id: "node000000000001:2", origin: "node000000000001", seq: 2, ts: 1001,
        author: { handle: "casey", node: "node000000000001" }, kind: "msg.post", channel: "seats-node000000000001",
        body: { text: "seat msg" }, sig: "sig2",
      };
      store.insertEvent(ev2, "ok", null);
      expect(store.countEvents()).toBe(2);
      expect(store.seatsGen).toBeGreaterThan(seatsGen0);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
