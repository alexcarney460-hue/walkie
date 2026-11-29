import { act } from "react";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AccountView } from "../src/api/types.ts";
import { installDom, type DomEnv } from "./mini-dom.ts";

let env: DomEnv;
let Accounts: typeof import("../src/views/Accounts.tsx").Accounts;
let StaticStore: typeof import("../src/state/store.tsx").StaticStore;
let initialState: typeof import("../src/state/reducer.ts").initialState;
let api: typeof import("../src/api/client.ts").api;

beforeAll(async () => {
  env = await installDom();
  [{ Accounts }, { StaticStore }, { initialState }, { api }] = await Promise.all([
    import("../src/views/Accounts.tsx"), import("../src/state/store.tsx"), import("../src/state/reducer.ts"), import("../src/api/client.ts"),
  ]);
});
afterAll(async () => { await env.restore(); });

test("a failed stale-local refresh retries and clears its error banner after success", async () => {
  const now = Date.now();
  const old = { at: now - 2 * 3_600_000, state: "unknown" as const, reason: "http_error" as const, source: "none" as const, windows: [], until: null };
  const account: AccountView = {
    key: "alex:a1c0ffee0000000000000001", id: "a1c0ffee0000000000000001", provider: "claude", label: "al***@ex***.com", plan: null,
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "mac", handle: "alex", online: true, self: true, agents: [], usage: old }],
    usage: old, usage_host: "mac", usage_node_id: "one", last_seen: now,
  };
  const original = api.refreshAccount;
  const calls: string[] = [];
  api.refreshAccount = async (id) => { calls.push(id); if (calls.length === 1) throw new Error("fixture refusal"); };
  try {
    const view = <StaticStore state={{ ...initialState, accounts: [account] }}><Accounts /></StaticStore>;
    const mounted = await env.mount(view);
    await act(async () => { await Promise.resolve(); });
    expect(calls).toEqual([account.id]);
    expect(mounted.text()).toContain("Could not request a fresh account reading: Something went wrong. Try again.");
    await mounted.render(view);
    expect(calls).toHaveLength(1);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_200)); });
    expect(calls).toHaveLength(2);
    expect(mounted.text()).not.toContain("Could not request a fresh account reading");
    await mounted.unmount();
  } finally { api.refreshAccount = original; }
});

test("success for account B leaves account A's refresh error visible", async () => {
  const now = Date.now();
  const old = { at: now - 2 * 3_600_000, state: "unknown" as const, reason: "http_error" as const,
    source: "none" as const, windows: [], until: null };
  const account = (id: string): AccountView => ({
    key: `alex:${id}`, id, provider: "claude", label: `${id.slice(0, 2)}***@example.test`, plan: null,
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "mac", handle: "alex", online: true, self: true, agents: [], usage: old }],
    usage: old, usage_host: "mac", usage_node_id: "one", last_seen: now,
  });
  const a = account("aaaaaaaaaaaaaaaaaaaaaaaa");
  const b = account("bbbbbbbbbbbbbbbbbbbbbbbb");
  const original = api.refreshAccount;
  let finishB!: () => void;
  const waitB = new Promise<void>((resolve) => { finishB = resolve; });
  api.refreshAccount = async (id) => { if (id === a.id) throw new Error("fixture refusal"); await waitB; };
  try {
    const mounted = await env.mount(<StaticStore state={{ ...initialState, accounts: [a, b] }}><Accounts /></StaticStore>);
    await act(async () => { await Promise.resolve(); });
    expect(mounted.text()).toContain("Could not request a fresh account reading");
    await act(async () => { finishB(); await waitB; });
    expect(mounted.text()).toContain("Could not request a fresh account reading");
    await mounted.unmount();
  } finally { api.refreshAccount = original; }
});

test("a refresh error disappears once the daemon's own update makes the account fresh", async () => {
  const now = Date.now();
  const old = { at: now - 2 * 3_600_000, state: "unknown" as const, reason: "http_error" as const, source: "none" as const, windows: [], until: null };
  const fresh = { at: now, state: "ok" as const, reason: null, source: "api" as const, windows: [], until: null };
  const account = (usage: typeof old | typeof fresh): AccountView => ({
    key: "alex:a1c0ffee0000000000000002", id: "a1c0ffee0000000000000002", provider: "claude", label: "al***@ex***.com", plan: null,
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "mac", handle: "alex", online: true, self: true, agents: [], usage }],
    usage, usage_host: "mac", usage_node_id: "one", last_seen: now,
  });
  const original = api.refreshAccount;
  const calls: string[] = [];
  api.refreshAccount = async (id) => { calls.push(id); throw new Error("fixture refusal"); };
  try {
    const mounted = await env.mount(<StaticStore state={{ ...initialState, accounts: [account(old)] }}><Accounts /></StaticStore>);
    await act(async () => { await Promise.resolve(); });
    expect(calls).toHaveLength(1);
    expect(mounted.text()).toContain("Could not request a fresh account reading");
    await mounted.render(<StaticStore state={{ ...initialState, accounts: [account(fresh)] }}><Accounts /></StaticStore>);
    await act(async () => { await Promise.resolve(); });
    expect(mounted.text()).not.toContain("Could not request a fresh account reading");
    expect(calls).toHaveLength(1);
    await mounted.unmount();
  } finally { api.refreshAccount = original; }
});

test("a refresh error goes as soon as the account is fresh, even with a retry in flight, and the late retry result is ignored", async () => {
  const now = Date.now();
  const old = { at: now - 2 * 3_600_000, state: "unknown" as const, reason: "http_error" as const, source: "none" as const, windows: [], until: null };
  const fresh = { at: now, state: "ok" as const, reason: null, source: "api" as const, windows: [], until: null };
  const account = (usage: typeof old | typeof fresh): AccountView => ({
    key: "alex:a1c0ffee0000000000000003", id: "a1c0ffee0000000000000003", provider: "claude", label: "al***@ex***.com", plan: null,
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "mac", handle: "alex", online: true, self: true, agents: [], usage }],
    usage, usage_host: "mac", usage_node_id: "one", last_seen: now,
  });
  const original = api.refreshAccount;
  const calls: string[] = [];
  let failRetry!: () => void;
  const retry = new Promise<void>((_resolve, reject) => { failRetry = () => reject(new Error("late fixture refusal")); });
  retry.catch(() => undefined);
  api.refreshAccount = async (id) => { calls.push(id); if (calls.length === 1) throw new Error("fixture refusal"); await retry; };
  try {
    const mounted = await env.mount(<StaticStore state={{ ...initialState, accounts: [account(old)] }}><Accounts /></StaticStore>);
    await act(async () => { await Promise.resolve(); });
    expect(mounted.text()).toContain("Could not request a fresh account reading");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_200)); }); // the retry is now in flight
    expect(calls).toHaveLength(2);
    expect(mounted.text()).toContain("Could not request a fresh account reading");
    await mounted.render(<StaticStore state={{ ...initialState, accounts: [account(fresh)] }}><Accounts /></StaticStore>);
    await act(async () => { await Promise.resolve(); });
    expect(mounted.text()).not.toContain("Could not request a fresh account reading"); // gone while the retry still runs
    await act(async () => { failRetry(); await retry.catch(() => undefined); await Promise.resolve(); });
    expect(mounted.text()).not.toContain("Could not request a fresh account reading"); // the late failure is ignored
    expect(calls).toHaveLength(2);
    await mounted.unmount();
  } finally { api.refreshAccount = original; }
});

test("an accepted refresh request is not a fresh reading: after a bounded wait the page says so, asks once more, then stops", async () => {
  const timing = (await import("../src/lib/account-refresh.ts")) as { refreshTiming?: { waitMs: number } };
  const restoreWait = timing.refreshTiming?.waitMs;
  if (timing.refreshTiming) timing.refreshTiming.waitMs = 300;
  const now = Date.now();
  const old = { at: now - 2 * 3_600_000, state: "unknown" as const, reason: "http_error" as const, source: "none" as const, windows: [], until: null };
  const account: AccountView = {
    key: "alex:a1c0ffee0000000000000004", id: "a1c0ffee0000000000000004", provider: "claude", label: "al***@ex***.com", plan: null,
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "mac", handle: "alex", online: true, self: true, agents: [], usage: old }],
    usage: old, usage_host: "mac", usage_node_id: "one", last_seen: now,
  };
  const original = api.refreshAccount;
  const calls: string[] = [];
  api.refreshAccount = async (id) => { calls.push(id); }; // the daemon accepts every request; its reading stays stale
  try {
    const mounted = await env.mount(<StaticStore state={{ ...initialState, accounts: [account] }}><Accounts /></StaticStore>);
    await act(async () => { await Promise.resolve(); });
    expect(calls).toHaveLength(1);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(mounted.text()).toContain("no fresh reading arrived");
    expect(calls).toHaveLength(2); // one more request, not a silent permanent latch
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(mounted.text()).toContain("still no fresh reading");
    expect(calls).toHaveLength(2); // and then it stops asking on this mount
    await mounted.unmount();
  } finally { api.refreshAccount = original; if (timing.refreshTiming && restoreWait !== undefined) timing.refreshTiming.waitMs = restoreWait; }
});

test("Accounts can filter logins in use and logins needing attention", async () => {
  const now = Date.now();
  const reading = { at: now, state: "ok" as const, reason: null, source: "api" as const, windows: [], until: null };
  const base: AccountView = {
    key: "alex:aaaaaaaaaaaaaaaaaaaaaaaa", id: "aaaaaaaaaaaaaaaaaaaaaaaa", provider: "claude", label: "aa***@ex***.com", plan: null,
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "mac", handle: "alex", online: true, self: true, agents: ["agent"], usage: reading }],
    usage: reading, usage_host: "mac", usage_node_id: "one", last_seen: now,
  };
  const attention: AccountView = { ...base, key: "alex:bbbbbbbbbbbbbbbbbbbbbbbb", id: "bbbbbbbbbbbbbbbbbbbbbbbb", label: "bb***@ex***.com",
    machines: [{ ...base.machines[0]!, agents: [], usage: { ...reading, state: "relogin", reason: "login_expired" } }],
    usage: { ...reading, state: "relogin", reason: "login_expired" } };
  const idle: AccountView = { ...base, key: "alex:cccccccccccccccccccccccc", id: "cccccccccccccccccccccccc", label: "cc***@ex***.com",
    machines: [{ ...base.machines[0]!, agents: [] }] };
  const mounted = await env.mount(<StaticStore state={{ ...initialState, accounts: [base, attention, idle] }}><Accounts /></StaticStore>);
  const labels = () => mounted.all(".acct-grid .acct-label").map((node) => node.textContent);
  const button = (name: string) => mounted.all("button").find((node) => node.textContent.includes(name))!;
  expect(mounted.text()).toContain("In use");
  expect(mounted.text()).toContain("Needs attention");
  await mounted.click(button("In use"));
  expect(labels().join(" ")).toContain("aa***@ex***.com");
  expect(labels().join(" ")).not.toContain("bb***@ex***.com");
  await mounted.click(button("Needs attention"));
  expect(labels().join(" ")).toContain("bb***@ex***.com");
  expect(labels().join(" ")).not.toContain("aa***@ex***.com");
  await mounted.unmount();
});
