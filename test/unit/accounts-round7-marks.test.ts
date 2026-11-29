// WALK-201 round 7: the ONE strike rule shared by the meter, the watcher and the wrapper (leases.ts refusalMark).
// This file imports `refusalMark`, which does not exist on 8c063653d: there it fails at load (its behavioural RED is in
// accounts-walk201-r7.test.ts, through the service and readMarks).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERIC_STRIKE_MS, markExcludes, readMarks, refusalMark, writeMark } from "../../src/accounts/leases.ts";
import { select } from "../../src/accounts/select.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const id = "aaaaaaaaaaaaaaaaaaaaaaaa";
const t0 = Date.UTC(2026, 9, 19, 17, 45);
const gen = "g1";

test("a named mark on the current generation is never touched by a later refusal, 25 h later included", () => {
  const named = { state: "relogin" as const, until: null, at: t0, reason: "named_refusal", strikes: 2, gen };
  expect(refusalMark(named, gen, { at: t0 + 25 * 3_600_000, reason: "token_refused", confirmed: false })).toBeNull();
  expect(refusalMark(named, gen, { at: t0 + 25 * 3_600_000, reason: "generic_401", confirmed: false })).toBeNull();
  expect(refusalMark(named, gen, { at: t0 + 25 * 3_600_000, reason: "token_refused", confirmed: true })).toBeNull();
  // Another generation's named mark does not apply: the refusal is this credential's first strike.
  expect(refusalMark(named, "g2", { at: t0 + 1, reason: "token_refused", confirmed: false })).toMatchObject({ reason: "token_refused", strikes: 1, gen: "g2" });
  // The wrapper's path end to end: the mark stays named and excluded after 25 h and one more session refusal.
  const root = mkdtempSync(join(tmpdir(), "walk-201-r7-marks-")); roots.push(root);
  writeMark(root, id, named, t0);
  const later = t0 + 25 * 3_600_000;
  const prev = readMarks(root, later)[id];
  expect(prev).toMatchObject({ reason: "named_refusal", strikes: 2 });
  const next = refusalMark(prev, gen, { at: later, reason: "token_refused", confirmed: false });
  if (next) writeMark(root, id, next, later);
  const mark = readMarks(root, later)[id];
  expect(mark).toMatchObject({ reason: "named_refusal", strikes: 2, at: t0 });
  expect(select([{ id, provider: "codex", label: "fixture", owner: null, own: true, source: "local", usage: null, leases: 0, mark, gen }], { provider: "codex", now: later }).pick).toBeNull();
});

test("a first session strike expires after 30 minutes on the wrapper path; a second inside the window confirms", () => {
  const root = mkdtempSync(join(tmpdir(), "walk-201-r7-strike-")); roots.push(root);
  const first = refusalMark(undefined, gen, { at: t0, reason: "token_refused", confirmed: false })!;
  expect(first).toMatchObject({ reason: "token_refused", strikes: 1 });
  expect(markExcludes(first, null)).toBe(false);
  writeMark(root, id, first, t0);
  // 31 minutes later the strike is gone from every read, so the next refusal is one strike again.
  const late = t0 + GENERIC_STRIKE_MS + 60_000;
  expect(readMarks(root, late)[id]).toBeUndefined();
  const again = refusalMark(readMarks(root, late)[id], gen, { at: late, reason: "token_refused", confirmed: false })!;
  expect(again.strikes).toBe(1);
  expect(markExcludes(again, null)).toBe(false);
  // Inside the window a second refusal confirms, and a confirmed mark keeps counting without expiring.
  writeMark(root, id, first, t0);
  const soon = t0 + 60_000;
  const second = refusalMark(readMarks(root, soon)[id], gen, { at: soon, reason: "token_refused", confirmed: false })!;
  expect(second).toMatchObject({ reason: "token_refused", strikes: 2 });
  expect(markExcludes(second, null)).toBe(true);
  writeMark(root, id, second, soon);
  const much = soon + 3 * 86_400_000;
  expect(readMarks(root, much)[id]).toMatchObject({ strikes: 2 });
  expect(refusalMark(readMarks(root, much)[id], gen, { at: much, reason: "token_refused", confirmed: false })).toMatchObject({ reason: "token_refused", strikes: 3 });
  // A meter's generic 401 after a session's first strike is the second strike (the same rule on every path).
  writeMark(root, id, first, t0);
  expect(refusalMark(readMarks(root, soon)[id], gen, { at: soon, reason: "generic_401", confirmed: false })).toMatchObject({ reason: "generic_401", strikes: 2 });
  // A confirmed (named-shape) watcher refusal confirms at once; a named meter refusal is durable whatever was there.
  expect(refusalMark(undefined, gen, { at: t0, reason: "token_refused", confirmed: true })).toMatchObject({ strikes: 2 });
  expect(refusalMark(first, gen, { at: soon, reason: "named_refusal", confirmed: true })).toMatchObject({ reason: "named_refusal", strikes: 2 });
});
