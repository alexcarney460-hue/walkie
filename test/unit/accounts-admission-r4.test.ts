// Synthetic admission regressions (walk201 r4): no real provider, login, daemon or network.
// A vault row from before credential generations keeps gen "" (vault.ts:119). r3 made "" a generation for marks and the
// lender; r4 does the same on the wrapped-session path: a session's own usage reading for a "" row is stored with gen ""
// and read back wherever "" is the expected generation (roomLeft, the snapshot, clock learning, the selector), exactly as
// a gen-bearing row's is. 6fa9c61e read every reading unfiltered; the generation filter (5d14e1fc) skipped "" rows.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import { clearSessionReading, readMarks, readSessionReadings, writeSessionReading } from "../../src/accounts/leases.ts";
import { select } from "../../src/accounts/select.ts";
import type { VaultEntry } from "../../src/accounts/vault/vault.ts";
import type { AccountUsage } from "../../src/protocol/accounts.ts";
import { candidatesFrom } from "../../src/switch/accounts.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const HEX = "c".repeat(16);
const legacyId = "1".repeat(24);
const hexId = "2".repeat(24);
const plainId = "3".repeat(24);
const HOUR = 3_600_000;
function dir() {
  const root = mkdtempSync(join(tmpdir(), "walk201-admit-r4-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const usage = (at: number, used = 20): AccountUsage => ({ at, state: used >= 100 ? "exhausted" : "ok", reason: used >= 100 ? "limit_reached" : null,
  source: "session", until: used >= 100 ? at + HOUR : null,
  windows: [{ kind: "session", scope: null, window_s: 18000, used_pct: used, resets_at: at + HOUR }] });
function entry(id: string, at: number, gen: string, provider: "codex" | "claude" = "codex"): VaultEntry {
  return { id, provider, label: "fixture", plan: null, policy: "own", share_with: [], created_at: at - 1000, expires_at: null,
    home: provider === "codex" ? "/nonexistent/synthetic-codex-home" : null, linked: false, gen, home_at: at - 1000, personal: false };
}

test("leases: a session reading written for gen '' is read back when '' is expected; '', a hex generation and none stay apart", () => {
  const wh = dir(); const at = Date.now();
  writeSessionReading(wh, legacyId, usage(at), at, "");
  writeSessionReading(wh, hexId, usage(at), at, HEX);
  writeSessionReading(wh, plainId, usage(at), at);
  const same = readSessionReadings(wh, at + 1, { [legacyId]: "", [hexId]: HEX, [plainId]: undefined });
  expect(same[legacyId]?.at).toBe(at);
  expect(same[hexId]?.at).toBe(at);
  expect(same[plainId]?.at).toBe(at);
  // Another generation, in both directions, never reads it (no over-reach for "" either way).
  const crossed = readSessionReadings(wh, at + 1, { [legacyId]: HEX, [hexId]: "", [plainId]: "" });
  expect(crossed).toEqual({});
  const unversioned = readSessionReadings(wh, at + 1, { [legacyId]: undefined });
  expect(unversioned[legacyId]).toBeUndefined();
  // Stored as `<id>:` with gen "", never under the bare id a credential without a generation uses.
  const file = JSON.parse(readFileSync(join(wh, "session-readings.json"), "utf8")) as { readings: Record<string, { gen?: string }> };
  expect(file.readings[`${legacyId}:`]).toMatchObject({ gen: "" });
  expect(file.readings[legacyId]).toBeUndefined();
});

test("leases: a '' reading and a reading without a generation for the same id do not overwrite each other", () => {
  const wh = dir(); const at = Date.now();
  writeSessionReading(wh, legacyId, usage(at, 30), at);
  writeSessionReading(wh, legacyId, usage(at + 5, 60), at + 5, "");
  expect(readSessionReadings(wh, at + 10, { [legacyId]: undefined })[legacyId]?.windows[0]?.used_pct).toBe(30);
  expect(readSessionReadings(wh, at + 10, { [legacyId]: "" })[legacyId]?.windows[0]?.used_pct).toBe(60);
});

test("leases: clearSessionReading removes a '' reading with the account's others; an older bare reading is not read as ''", () => {
  const wh = dir(); const at = Date.now();
  writeSessionReading(wh, legacyId, usage(at), at, "");
  writeSessionReading(wh, legacyId, usage(at), at, HEX);
  writeSessionReading(wh, hexId, usage(at), at, HEX);
  clearSessionReading(wh, legacyId, at);
  const file = JSON.parse(readFileSync(join(wh, "session-readings.json"), "utf8")) as { readings: Record<string, unknown> };
  expect(Object.keys(file.readings)).toEqual([`${hexId}:${HEX}`]);
  // A reading a release before WALK-201 stored (plain usage, bare id) names no generation: not read as "" (nor as a hex
  // one), and every reader drops it after READING_KEEP_MS; the wrapper's next reading for the row is stored as "".
  writeFileSync(join(wh, "session-readings.json"), JSON.stringify({ v: 1, readings: { [legacyId]: usage(at) } }));
  expect(readSessionReadings(wh, at + 1, { [legacyId]: "" })[legacyId]).toBeUndefined();
  expect(readSessionReadings(wh, at + 1)[legacyId]?.at).toBe(at);
});

test("service: roomLeft counts a wrapped session's reading for a '' vault row as for a gen-bearing one (sq-qa r3 probe: null -> 80)", () => {
  const out: Record<string, [number | null, number | null]> = {};
  for (const gen of ["", HEX]) {
    const root = dir(); const wh = join(root, "walkie"); mkdirSync(wh); const at = Date.now(); const id = "b".repeat(24);
    const e = entry(id, at, gen);
    const svc = new AccountsService(wh, quiet, () => {}, { home: join(root, "user"), clock: () => at,
      fetch: async () => new Response("{}", { status: 500 }), poolOn: () => false,
      vault: { list: () => [e], claudeToken: async () => "unused", codexExpiry: () => at + HOUR },
      codexAppServer: async () => ({ request: async () => ({}), notify() {}, close() {} }) });
    cleanups.push(() => svc.stop()); svc.syncVault();
    const before = svc.roomLeft(id, at);
    writeSessionReading(wh, id, usage(at), at, gen); // as the wrapper writes it for this entry (this.gen = the entry's gen)
    out[gen === "" ? "legacy" : "hex"] = [before, svc.roomLeft(id, at)];
  }
  expect(out).toEqual({ legacy: [null, 80], hex: [null, 80] });
});

test("selector: a session's exhausted reading for a '' row reaches the candidate and holds it out", () => {
  const wh = dir(); const now = Date.now();
  const entries = [entry(legacyId, now, "", "claude"), entry(hexId, now, HEX, "claude")];
  writeSessionReading(wh, legacyId, usage(now - 1000, 100), now - 1000, "");
  writeSessionReading(wh, hexId, usage(now - 1000, 100), now - 1000, HEX);
  // As defaultSource's gather builds it (switch/accounts.ts: expected = each entry's gen).
  const sessions = readSessionReadings(wh, now, Object.fromEntries(entries.map((e) => [e.id, e.gen])));
  const cands = candidatesFrom({ provider: "claude", entries, pooled: null, saved: new Map(), marks: readMarks(wh, now), localLeases: new Map(), sessions });
  expect(cands.map((c) => [c.id, c.usage?.state ?? null])).toEqual([[legacyId, "exhausted"], [hexId, "exhausted"]]);
  const sel = select(cands, { provider: "claude", now });
  expect(sel.pick).toBeNull();
  expect(sel.exhausted).toBe(true);
  expect(sel.excluded.map((x) => [x.id, x.why])).toEqual([[legacyId, "limit reached"], [hexId, "limit reached"]]);
});
