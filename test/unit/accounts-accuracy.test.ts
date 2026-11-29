import { expect, test } from "bun:test";
import { parseClaudeUsage } from "../../src/accounts/adapters/claude.ts";
import { fetchCodexUsage, parseCodexUsage } from "../../src/accounts/adapters/codex.ts";
import { nextResetPollAt } from "../../src/accounts/poll.ts";
import { getUsageJson, USAGE_URLS, UsageHttpError } from "../../src/accounts/http.ts";
import { knownLeftPct, resetWhen, usageLine, windowReason, windowResetWhen } from "../../src/protocol/accounts-format.ts";
import { mergeFleetAccounts } from "../../src/protocol/fleet.ts";
import { renderAccounts } from "../../src/cli/commands/accounts.ts";
import type { AccountUsage, AccountView, ResetClock } from "../../src/protocol/accounts.ts";

const NOW = Date.UTC(2026, 9, 17, 21, 0);
const H = 3_600_000;
const window = { kind: "session" as const, used_pct: 38, resets_at: NOW + 2 * H + 14 * 60_000, window_s: 18_000, scope: null };
const usage: AccountUsage = { at: NOW - 60_000, state: "ok", reason: null, source: "api", windows: [window], until: null };
const clock: ResetClock[] = [{ kind: "session", scope: null, window_s: 18_000, resets_at: window.resets_at, observed_at: usage.at, exhausted: false, source: "api" }];

test("left and reset wording uses local absolute time and never carries an old percentage beyond reset", () => {
  expect(knownLeftPct(usage, window, NOW)).toBe(62);
  expect(resetWhen(window.resets_at!, NOW, "UTC")).toBe("resets in 2h 14m · 11:14 PM");
  expect(knownLeftPct(usage, window, window.resets_at! + 1)).toBeNull();
  expect(resetWhen(window.resets_at!, window.resets_at! + 1, "UTC")).toContain("should be full again · reset 11:14 PM · not re-read yet");
});

test("each window uses its own reason after age and reset checks", () => {
  const weekly = { ...window, kind: "weekly" as const, used_pct: 95, resets_at: NOW + 4 * H };
  const exhausted = { ...usage, at: NOW - 13 * H, state: "exhausted" as const, reason: "limit_reached" as const, windows: [window, weekly] };
  const a = { usage: exhausted, provider: "claude" as const };
  expect(windowReason(a, weekly, weekly.resets_at, NOW)).toContain("not read since");
  expect(windowReason(a, weekly, weekly.resets_at, NOW)).not.toContain("limit reached");
  const passed = { ...window, resets_at: NOW - 2 * 60_000 };
  expect(windowReason({ usage: { ...usage, at: NOW - 10 * 60_000 }, provider: "claude" }, passed, passed.resets_at, NOW)).toBe("reset passed; waiting for a new reading");
  expect(windowResetWhen(usage, NOW - 2 * H, NOW, "UTC")).toContain("reset 7:00 PM");
  expect(windowResetWhen(usage, NOW - 2 * H, NOW, "UTC")).not.toContain("not re-read yet");
});

test("a Claude 429 retains the measured percentage past an hour until that window resets", () => {
  const old = { ...usage, at: NOW - 2 * H, check_reason: "rate_limited" as const };
  expect(knownLeftPct(old, window, NOW)).toBe(62);
  expect(knownLeftPct({ ...old, windows: [{ ...window, resets_at: null }] }, { ...window, resets_at: null }, NOW)).toBeNull();
  expect(windowReason({ provider: "claude", usage: old }, window, window.resets_at, NOW)).toContain("Claude limited usage checks");
  expect(knownLeftPct(old, window, window.resets_at! + 1)).toBeNull();
});

test("a newer remembered reset never extends an older reading's percentage", () => {
  const oldWindow = { ...window, used_pct: 47, resets_at: NOW - 81 * 60_000 };
  const old = { ...usage, at: NOW - 2 * H, windows: [oldWindow], check_reason: "rate_limited" as const };
  const newerClock = [{ ...clock[0]!, observed_at: NOW - 30 * 60_000, resets_at: NOW + 3 * H }];
  expect(knownLeftPct(old, { ...oldWindow, resets_at: newerClock[0]!.resets_at }, NOW)).toBeNull();
  expect(windowReason({ provider: "claude", usage: old }, oldWindow, newerClock[0]!.resets_at, NOW)).toBe("reset passed; waiting for a new reading");
  const view: AccountView = { key: "alex:a1c0ffee0000000000000001", id: "a1c0ffee0000000000000001", provider: "claude", label: "al***@ex***.com", plan: null,
    owners: ["alex"], claimed_by: [], machines: [], usage: old, usage_host: "mac", last_seen: NOW, clock: newerClock };
  const line = renderAccounts([view], NOW, "UTC").split("\n").find((row) => row.includes("reset passed; waiting for a new reading"));
  expect(line).toBeDefined();
  expect(line).not.toContain("resets in");
});

test("a meterless pooled line says unknown without stale, and a failed first check is not called a reading", () => {
  const meterless: AccountUsage = { at: NOW - H, state: "unknown", reason: "no_usage_api", source: "none", windows: [], until: null };
  expect(usageLine({ provider: "claude", usage: meterless, clock: [] }, NOW)).not.toContain("stale ·");
  const failed: AccountUsage = { ...meterless, at: NOW - 20 * 60_000, reason: "http_error", error_page: true };
  expect(windowReason({ provider: "codex", usage: failed }, undefined, null, NOW)).toContain("last check as of");
});

test("a known reset brings the next read to one minute after it; a past reset cannot cause a tight poll loop", () => {
  expect(nextResetPollAt(clock, usage, NOW)).toBe(window.resets_at! + 60_000);
  expect(nextResetPollAt(clock, usage, window.resets_at! + 2 * 60_000)).toBeNull();
});

test("Claude's top-level metered windows fill holes left by limit entries without percentages", () => {
  const reading = parseClaudeUsage({
    five_hour: { utilization: 38, resets_at: new Date(NOW + H).toISOString() },
    seven_day: { utilization: 75, resets_at: new Date(NOW + 2 * H).toISOString() },
    limits: [{ kind: "session", percent: null, resets_at: new Date(NOW + H).toISOString() }, { kind: "weekly_all", group: "weekly", percent: 75, resets_at: new Date(NOW + 2 * H).toISOString() }],
  }, NOW);
  expect(reading.windows.map((w) => [w.kind, w.used_pct])).toEqual([["session", 38], ["weekly", 75]]);
});

test("Codex preserves both 5-hour and weekly windows when reported", () => {
  const reading = parseCodexUsage({ rate_limit: {
    primary_window: { used_percent: 31, limit_window_seconds: 18_000, reset_after_seconds: 3600 },
    secondary_window: { used_percent: 42, limit_window_seconds: 604_800, reset_after_seconds: 604_800 },
  } }, NOW);
  expect(reading.windows.map((w) => [w.kind, w.used_pct])).toEqual([["session", 31], ["weekly", 42]]);
});

test("Codex usage email upgrades an anonymous label only after masking", async () => {
  let label: string | undefined;
  await fetchCodexUsage(async () => Response.json({ email: "alex@example.com", rate_limit: {} }), { value: "fixture-token", expiresAt: null, accountId: "fixture" }, NOW, (s) => { label = s; });
  expect(label).toBe("al***@ex***.com");
});

test("an error page logs only bounded status and content type, never a body sample", async () => {
  const err = await getUsageJson(async () => new Response(`<html>Bearer fixture-token ${"a".repeat(150)}</html>`, { status: 200, headers: { "Content-Type": "text/html" } }), USAGE_URLS.codex, {}, "fixture-token").catch((e: unknown) => e as UsageHttpError) as UsageHttpError;
  expect(err.message).toBe("usage response is not JSON");
  expect(err.diagnostic).toBe("HTTP 200; content-type text/html");
  expect(err.diagnostic).not.toContain("fixture-token");
  expect(err.diagnostic!.length).toBeLessThan(180);
});

test("an email crossing the error-page sample boundary does not leak its local part", async () => {
  const body = `${"x".repeat(110)} alice@example.test`;
  const err = await getUsageJson(async () => new Response(body, { status: 200, headers: { "Content-Type": "text/html" } }), USAGE_URLS.codex, {}, "fixture-token").catch((e: unknown) => e as UsageHttpError) as UsageHttpError;
  expect(err.diagnostic).not.toContain("alice@");
  expect(err.diagnostic).toBe("HTTP 200; content-type text/html");
});

test("the fleet display groups one identity, upgrades its masked label, and chooses the newest valid reading", () => {
  const relogin: AccountUsage = { at: NOW, state: "relogin", reason: "login_expired", source: "none", windows: [], until: null };
  const base: AccountView = {
    key: "alex:a1c0ffee0000000000000001", id: "a1c0ffee0000000000000001", provider: "codex", label: "ChatGPT account", plan: "Pro",
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "one", handle: "alex", online: true, self: true, agents: [], usage: relogin }],
    usage: relogin, usage_host: "one", last_seen: NOW,
  };
  const other: AccountView = { ...base, key: "morgan:a1c0ffee0000000000000001", label: "ae***@gm***.com", owners: ["morgan"],
    machines: [{ node_id: "two", hostname: "two", handle: "morgan", online: true, self: false, agents: [], usage }], usage, usage_host: "two" };
  const [merged] = mergeFleetAccounts([base, other], NOW);
  expect(merged?.label).toBe("ae***@gm***.com");
  expect(merged?.machines).toHaveLength(2);
  expect(merged?.owners).toEqual(["alex", "morgan"]);
  expect(merged?.usage_host).toBe("two");
  expect(merged?.usage).toBe(usage);
  expect(merged?.machines[0]?.usage?.state).toBe("relogin");
  expect(merged?.claimed_by).toEqual([]);
  const stale = { ...other, usage: { ...usage, at: NOW - 20 * 60_000 } };
  expect(mergeFleetAccounts([base, stale], NOW)[0]?.usage_host).toBe("one");
});

test("fleet merge keeps the newest clock per window and filters owners from claims", () => {
  const base: AccountView = {
    key: "alex:a1c0ffee0000000000000001", id: "a1c0ffee0000000000000001", provider: "claude", label: "Claude account", plan: null,
    owners: ["alex"], claimed_by: ["morgan"], machines: [{ node_id: "one", hostname: "same", handle: "alex", online: true, self: true, agents: [], usage }],
    usage, usage_host: "same", usage_node_id: "one", last_seen: NOW, clock,
  };
  const newer = { ...clock[0]!, observed_at: NOW, resets_at: NOW + 4 * H };
  const other: AccountView = { ...base, key: "morgan:" + base.id, owners: ["morgan"], claimed_by: ["alex"], clock: [newer],
    machines: [{ ...base.machines[0]!, node_id: "two", handle: "morgan" }] };
  const [merged] = mergeFleetAccounts([base, other], NOW);
  expect(merged?.clock).toEqual([newer]);
  expect(merged?.claimed_by).toEqual([]);
  expect(merged?.usage_node_id).toBe("one");
});

test("display ranking keeps a windowless exhausted limit and ignores an old offline re-login", () => {
  const base: AccountView = {
    key: "alex:a1c0ffee0000000000000001", id: "a1c0ffee0000000000000001", provider: "grok", label: "Grok account", plan: null,
    owners: ["alex"], claimed_by: [], machines: [{ node_id: "one", hostname: "same", handle: "alex", online: true, self: true, agents: [], usage }],
    usage, usage_host: "same", last_seen: NOW,
  };
  const oldLogin: AccountUsage = { at: NOW - 72 * H, state: "relogin", reason: "login_expired", source: "none", until: null, windows: [] };
  expect(mergeFleetAccounts([base, { ...base, key: "other:" + base.id, usage: oldLogin, machines: [{ ...base.machines[0]!, node_id: "two", usage: oldLogin, online: false, offline_since: NOW - H }] }], NOW)[0]?.usage?.state).toBe("ok");
  const exhausted: AccountUsage = { at: NOW - 10 * 60_000, state: "exhausted", reason: "limit_reached", source: "log", until: NOW + H, windows: [] };
  const unknown: AccountUsage = { at: NOW - 60_000, state: "unknown", reason: "http_error", source: "none", until: null, windows: [] };
  expect(mergeFleetAccounts([{ ...base, usage: exhausted }, { ...base, key: "other:" + base.id, usage: unknown }], NOW)[0]?.usage?.state).toBe("exhausted");
});

test("CLI reports age, offline source, and a different machine's re-login", () => {
  const stale = { ...usage, at: NOW - 13 * H };
  const relogin: AccountUsage = { at: NOW - 2 * 60_000, state: "relogin", reason: "login_expired", source: "none", windows: [], until: null };
  const a: AccountView = {
    key: "alex:a1c0ffee0000000000000001", id: "a1c0ffee0000000000000001", provider: "claude", label: "al***@ex***.com", plan: null,
    owners: ["alex"], claimed_by: [], machines: [
      { node_id: "one", hostname: "mac", handle: "alex", online: false, offline_since: NOW - H, self: false, agents: [], usage: stale },
      { node_id: "two", hostname: "studio", handle: "alex", online: true, self: false, agents: [], usage: relogin },
    ], usage: stale, usage_host: "mac", last_seen: NOW,
  };
  const out = renderAccounts([a], NOW, "UTC");
  expect(out).toContain("stale · read 13h 00m ago from mac, offline since");
  expect(out).toContain("needs re-login on studio");
  expect(out).toContain("not read since");
});
