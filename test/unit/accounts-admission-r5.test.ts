// Synthetic admission regressions (walk201 r5): no real provider, login, daemon or network.
// 6fa9c61e pruned session readings older than READING_KEEP_MS (8 days) on every write, so session-readings.json stayed
// bounded. Since 5d14e1fc a write spread the unfiltered file, so a stale key stayed until its account's readings were
// cleared, and each new generation (a direct login's digest change, softReplace) added one key for good. r5 restores
// prune-on-write for every key form (a bare id, `<id>:` and `<id>:<gen>`, old and new value forms); reads are unchanged.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionReadings, writeSessionReading } from "../../src/accounts/leases.ts";
import type { AccountUsage } from "../../src/protocol/accounts.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const KEEP = 8 * 86_400_000; // READING_KEEP_MS in src/accounts/leases.ts
const DAY = 86_400_000;
const HOUR = 3_600_000;
const HEX = "c".repeat(16);
const HEX2 = "d".repeat(16);
const [A, B, C, D, E] = ["1", "2", "3", "4", "5"].map((c) => c.repeat(24)) as [string, string, string, string, string];
function dir() {
  const root = mkdtempSync(join(tmpdir(), "walk201-admit-r5-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const usage = (at: number, used = 20): AccountUsage => ({ at, state: "ok", reason: null, source: "session", until: null,
  windows: [{ kind: "session", scope: null, window_s: 18000, used_pct: used, resets_at: at + HOUR }] });
const fileKeys = (wh: string) => Object.keys((JSON.parse(readFileSync(join(wh, "session-readings.json"), "utf8")) as { readings: object }).readings).sort();

test("leases: a later write drops readings older than 8 days under every key form; fresh keys of other generations stay", () => {
  const wh = dir(); const now = Date.now(); const stale = now - KEEP - 1000; const fresh = now - HOUR;
  writeFileSync(join(wh, "session-readings.json"), JSON.stringify({ v: 1, readings: {
    [A]: usage(stale), //                                    bare id, the pre-WALK-201 value form
    [B]: { usage: usage(stale) }, //                         bare id, the current value form
    [`${C}:`]: { usage: usage(stale), gen: "" }, //          a vault row from before generations
    [`${D}:${HEX}`]: { usage: usage(stale), gen: HEX }, //   a generation
    [`${A}:${HEX}`]: { usage: usage(fresh, 30), gen: HEX }, // fresh, same ids as stale keys, other forms
    [`${C}:${HEX2}`]: { usage: usage(fresh, 40), gen: HEX2 },
    [`${D}:`]: { usage: usage(fresh, 50), gen: "" },
    [E]: usage(fresh, 60), //                                bare id, old value form, fresh
  } }));
  const before = readSessionReadings(wh, now);
  writeSessionReading(wh, E, usage(now, 70), now, HEX);
  expect(fileKeys(wh)).toEqual([`${A}:${HEX}`, `${C}:${HEX2}`, `${D}:`, E, `${E}:${HEX}`].sort());
  // Readers see exactly what they saw before, plus the new reading: the pruned keys were already skipped on read.
  const after = readSessionReadings(wh, now);
  expect({ ...after, [E]: before[E] }).toEqual(before);
  expect(after[E]!.windows[0]!.used_pct).toBe(70);
});

test("leases: the write prunes on the read rule: exactly 8 days old goes, 1 ms younger stays", () => {
  const wh = dir(); const now = Date.now();
  writeSessionReading(wh, A, usage(now - KEEP), now - KEEP, HEX);
  writeSessionReading(wh, B, usage(now - KEEP + 1), now - KEEP + 1, HEX);
  writeSessionReading(wh, C, usage(now), now, HEX);
  expect(fileKeys(wh)).toEqual([`${B}:${HEX}`, `${C}:${HEX}`]);
  expect(Object.keys(readSessionReadings(wh, now)).sort()).toEqual([B, C]);
});

test("leases: one login whose generation changes every day keeps at most 8 days of keys, not one per change", () => {
  const wh = dir(); const t0 = Date.now() - 30 * DAY;
  for (let i = 0; i < 30; i++) writeSessionReading(wh, A, usage(t0 + i * DAY), t0 + i * DAY, `g${i}`);
  const now = t0 + 29 * DAY;
  expect(fileKeys(wh)).toEqual(Array.from({ length: 8 }, (_, k) => `${A}:g${22 + k}`).sort());
  expect(readSessionReadings(wh, now, { [A]: "g29" })[A]!.at).toBe(now);
});
