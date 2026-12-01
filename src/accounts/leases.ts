// Local account state shared by the wrappers, the CLI and the daemon on one machine (ACCOUNTS-2). No secrets.
//   leases: ~/.walkie/leases/<id>.json — which wrapped session (wrapper pid, agent, session id) runs on which account
//           right now. A lease whose wrapper pid is gone is dropped on the next read. The daemon shares them with the
//           team (bounded, validated) on the `vv` answer; the selector counts them so terminals spread out.
//   marks:  ~/.walkie/account-marks.json — what a session learned about an account the meter cannot see (a limit hit
//           "until 4:10am", a refused token), kept until the time it names (at most 8 days).
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { privateDir } from "./vault/vault.ts";
import { AccountUsage } from "../protocol/accounts.ts";

export const MAX_LOCAL_LEASES = 64;
const MARK_MAX_MS = 8 * 86_400_000;

export const Lease = z.object({
  id: z.string().regex(/^[0-9a-f]{16}$/),
  provider: z.enum(["claude", "codex", "kimi", "google"]),
  account: z.string().regex(/^[0-9a-f]{24}$/),
  /** The wrapper (or `walkie accounts exec`) process holding it. */
  pid: z.number().int().positive(),
  agent: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/).optional(),
  session: z.string().regex(/^[A-Za-z0-9-]{8,80}$/).optional(),
  since: z.number().int().nonnegative(),
  /** A token handed out by another machine's vault: that machine's node id (phase 3). */
  from_node: z.string().max(80).optional(),
  /** The account owner's handle when it is not this machine's owner (a teammate's shared account). */
  owner: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/).optional(),
  /** The owner-issued grant of a hand-out (reported with the lease so the owner can verify it). */
  grant: z.string().regex(/^[0-9a-f]{16}$/).optional(),
});
export type Lease = z.infer<typeof Lease>;

function leaseDir(walkieHome: string): string {
  return join(walkieHome, "leases");
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function writeLease(walkieHome: string, l: Omit<Lease, "id" | "since"> & { since?: number }): Lease {
  privateDir(walkieHome);
  privateDir(leaseDir(walkieHome), true);
  const lease = Lease.parse({ ...l, id: randomBytes(8).toString("hex"), since: l.since ?? Date.now() });
  writeJson(join(leaseDir(walkieHome), `${lease.id}.json`), lease);
  return lease;
}

export function updateLease(walkieHome: string, lease: Lease, patch: Partial<Pick<Lease, "session" | "agent">>): Lease {
  const next = Lease.parse({ ...lease, ...patch });
  const path = join(leaseDir(walkieHome), `${lease.id}.json`);
  if (existsSync(path)) writeJson(path, next);
  return next;
}

export function releaseLease(walkieHome: string, lease: Pick<Lease, "id">): void {
  try { rmSync(join(leaseDir(walkieHome), `${lease.id}.json`), { force: true }); } catch { /* gone */ }
}

/** Live leases on this machine; files of dead holders are removed. */
export function activeLeases(walkieHome: string, alive: (pid: number) => boolean = pidAlive): Lease[] {
  const dir = leaseDir(walkieHome);
  if (!existsSync(dir)) return [];
  const out: Lease[] = [];
  for (const name of readdirSync(dir).slice(0, 512)) {
    if (!/^[0-9a-f]{16}\.json$/.test(name)) continue;
    const path = join(dir, name);
    try {
      const l = Lease.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (!l.success || !alive(l.data.pid)) { rmSync(path, { force: true }); continue; }
      out.push(l.data);
    } catch { /* being written */ }
  }
  return out.sort((a, b) => a.since - b.since).slice(0, MAX_LOCAL_LEASES);
}

// ---- marks --------------------------------------------------------------------------

export const Mark = z.object({
  state: z.enum(["exhausted", "relogin"]),
  /** When it lifts (exhausted: the reset the provider named); null = until a later valid reading or credential change. */
  until: z.number().int().nullable(),
  at: z.number().int(),
  /** Which window hit its limit ("five_hour", "seven_day", …) or why the token was refused. */
  reason: z.string().max(40),
  /** The credential generation it is about (round 1, Codex 9): a replaced credential's marks no longer apply. */
  gen: z.string().max(64).optional(),
  /** A limit of one model only ("You've reached your Fable limit", round 5): the account stays usable for others. */
  model: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/).optional(),
  /**
   * relogin: how many refusals were seen (round 5): one refusal moves the session but excludes nothing; a second one
   * (within the mark's life) confirms it. A mark without the field (older) counts as confirmed.
   */
  strikes: z.number().int().min(1).max(10).optional(),
  /** RESET-CLOCK-1: `until` is the switcher's placeholder (the provider named no reset time), not a reported time. */
  guessed: z.boolean().optional(),
});
export type Mark = z.infer<typeof Mark>;
/** Marks are keyed by account id (an own account) or `owner:id` (a teammate's account used by borrowing, round 5). */
export const MARK_KEY_RE = /^(?:[a-z0-9][a-z0-9._-]{0,47}:)?[0-9a-f]{24}$/;
const Marks = z.object({ v: z.literal(1), marks: z.record(z.string().regex(MARK_KEY_RE), Mark) });

/** The marks key of an account: its id when it is the caller's own, `owner:id` for a borrowed one. */
export function markKey(a: { id: string; own: boolean; owner: string | null }): string {
  return a.own || !a.owner ? a.id : `${a.owner}:${a.id}`;
}

/** How long a reading must postdate a limit mark before it can lift it (round 5, Opus 5: hysteresis). */
export const MARK_HYSTERESIS_MS = 10 * 60_000;
/**
 * WALK-201 rounds 6–7: ONE strike rule for every path (meter, watcher, wrapper / session log). A first unconfirmed
 * refusal (strikes:1, whatever its reason code) is a strike only for this long; a second refusal inside the window
 * confirms "needs re-login", one after it starts over at one strike, so refusals days apart never add up. An expired
 * strike is left out of every read and dropped from account-marks.json by the next mark write.
 */
export const GENERIC_STRIKE_MS = 30 * 60_000;

/** A first (unconfirmed) strike past GENERIC_STRIKE_MS; a confirmed mark (strikes ≥ 2) keeps its generation. */
export function firstStrikeExpired(m: Mark, now: number): boolean {
  return m.state === "relogin" && (m.strikes ?? 2) < 2 && now - m.at >= GENERIC_STRIKE_MS;
}

/**
 * The mark one refusal leaves, given the mark already on the account (`prev`, as readMarks returns it: an expired first
 * strike is already gone) and the credential generation it is about. Shared by the meter poll, the wrapper and the
 * session-log path (round 7) so none can drift:
 *   · a named (provider-authored) refusal is durable: `named_refusal`, confirmed, whatever was there;
 *   · a `named_refusal` already on this generation is never touched by any later refusal (null: leave it alone),
 *     whatever the elapsed time; only a credential change or vault removal lifts it;
 *   · a confirmed refusal (the watcher matched the named shape, a session's own "login expired") confirms at once;
 *   · otherwise: no applicable mark → one strike; an unconfirmed strike inside its window → confirmed (two strikes);
 *     an already confirmed mark → one more strike (kept confirmed, its reason kept).
 */
export function refusalMark(prev: Mark | undefined, gen: string | undefined,
  r: { at: number; reason: "named_refusal" | "generic_401" | "token_refused"; confirmed: boolean }): Mark | null {
  const applies = markApplies(prev, gen) && prev.state === "relogin";
  if (applies && prev.reason === "named_refusal") return null;
  // walk201 r3: "" is a real generation (a vault row from before generations, vault.ts:119), kept like any other.
  const base = { state: "relogin" as const, until: null, at: r.at, ...(gen !== undefined ? { gen } : {}) };
  if (r.reason === "named_refusal") return { ...base, reason: "named_refusal", strikes: 2 };
  if (r.confirmed) return { ...base, reason: r.reason, strikes: 2 };
  if (!applies) return { ...base, reason: r.reason, strikes: 1 };
  if ((prev.strikes ?? 2) >= 2) return { ...base, reason: prev.reason, strikes: Math.min(10, (prev.strikes ?? 2) + 1) };
  return { ...base, reason: r.reason, strikes: 2 };
}

function marksPath(walkieHome: string): string {
  return join(walkieHome, "account-marks.json");
}

export function readMarks(walkieHome: string, now = Date.now()): Record<string, Mark> {
  const path = marksPath(walkieHome);
  if (!existsSync(path)) return {};
  try {
    const p = Marks.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!p.success) return {};
    // A versioned re-login mark lasts until its credential changes. An UNVERSIONED named refusal (written while the
    // login file was unreadable) cannot be tied to a credential, so it is bounded by MARK_MAX_MS (round 7) and the
    // service drops it once the login reads with a digest newer than the mark.
    return Object.fromEntries(Object.entries(p.data.marks).filter(([, m]) =>
      !firstStrikeExpired(m, now)
      && ((m.state === "relogin" && m.gen !== undefined)
      || ((m.until ?? m.at + MARK_MAX_MS) > now && now - m.at < MARK_MAX_MS))));
  } catch {
    return {};
  }
}

/** Whether a mark is about this credential (a mark from before generations applies until it lapses). */
export function markApplies(m: Mark | undefined, gen: string | undefined): m is Mark {
  // Round 2 (Codex 8): the generations must match exactly (both absent only for credentials without one).
  return !!m && (m.gen ?? null) === (gen ?? null);
}

/** Whether a mark keeps its account out: a relogin mark needs a confirmed refusal (two strikes, round 5, Opus 6). */
export function markExcludes(m: Mark, model: string | null | undefined): boolean {
  if (m.state === "relogin") return (m.strikes ?? 2) >= 2;
  // A model-scoped limit keeps the account out only for that model (or when the model is not known).
  if (m.model && model && !model.toLowerCase().includes(m.model.toLowerCase())) return false;
  return true;
}

/**
 * Whether a reading lifts a limit mark (round 5, Opus 5): only a reading taken at least MARK_HYSTERESIS_MS after the
 * mark, known (not "unknown"), not exhausted, whose relevant windows (the model's own for a model-scoped mark, else all)
 * are all below 100 %. A refused-token mark is never lifted by a reading.
 */
export function markLifted(m: Mark, u: AccountUsage | null | undefined): boolean {
  if (m.state !== "exhausted" || !u || u.state === "unknown" || u.state === "exhausted" || u.state === "relogin") return false;
  if (u.at < m.at + MARK_HYSTERESIS_MS) return false;
  const model = m.model?.toLowerCase();
  const ws = model ? u.windows.filter((w) => w.kind === "weekly_model" && (w.scope ?? "").toLowerCase().includes(model)) : u.windows;
  if (!ws.length && model) return u.windows.length > 0 && u.windows.every((w) => w.used_pct < 100);
  return ws.length > 0 && ws.every((w) => w.used_pct < 100);
}

export function writeMark(walkieHome: string, account: string, mark: Mark | null, now = Date.now()): void {
  privateDir(walkieHome);
  const cur = readMarks(walkieHome, now);
  const next = { ...cur };
  if (mark) next[account] = Mark.parse(mark); else delete next[account];
  writeJson(marksPath(walkieHome), { v: 1, marks: next });
}

// ---- session readings -------------------------------------------------------------------

/**
 * ~/.walkie/session-readings.json — the usage a wrapped session itself reported for its account (Codex writes its
 * rate limits into the session after every turn). A vault Codex home shares sessions/ with the user's own login, so
 * the poller cannot read these passively; the wrapper records them here for the selector and the daemon.
 */
const SessionValue = z.union([AccountUsage, z.object({ usage: AccountUsage, gen: z.string().max(64).optional() })]);
// walk201 r4: `<id>:` (an empty generation) is the key of a vault row from before generations, apart from a bare `<id>`.
const SessionReadings = z.object({ v: z.literal(1), readings: z.record(z.string().regex(/^[0-9a-f]{24}(?::[A-Za-z0-9_-]{0,64})?$/), SessionValue) });
const READING_KEEP_MS = 8 * 86_400_000;

function readingsPath(walkieHome: string): string {
  return join(walkieHome, "session-readings.json");
}

function storedSessionReadings(walkieHome: string): Record<string, z.infer<typeof SessionValue>> {
  const path = readingsPath(walkieHome);
  if (!existsSync(path)) return {};
  try {
    const p = SessionReadings.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return p.success ? p.data.readings : {};
  } catch {
    return {};
  }
}

export function readSessionReadings(walkieHome: string, now = Date.now(), expected?: Record<string, string | undefined>): Record<string, AccountUsage> {
  const chosen = new Map<string, AccountUsage>();
  for (const [key, value] of Object.entries(storedSessionReadings(walkieHome))) {
    const id = key.slice(0, 24);
    const usage = "usage" in value ? value.usage : value;
    const gen = "usage" in value ? value.gen : key.length > 24 ? key.slice(25) : undefined;
    if (now - usage.at >= READING_KEEP_MS || (expected && Object.hasOwn(expected, id) && gen !== expected[id])) continue;
    if (usage.at > (chosen.get(id)?.at ?? -Infinity)) chosen.set(id, usage);
  }
  return Object.fromEntries(chosen);
}

export function writeSessionReading(walkieHome: string, account: string, reading: AccountUsage, now = Date.now(), gen?: string): void {
  const r = AccountUsage.safeParse(reading);
  if (!r.success) return;
  privateDir(walkieHome);
  // walk201 r5: a write drops readings READING_KEEP_MS old under every key form (the read rule), as 6fa9c61e did.
  const cur = Object.fromEntries(Object.entries(storedSessionReadings(walkieHome)).filter(([, v]) => now - ("usage" in v ? v.usage.at : v.at) < READING_KEEP_MS));
  // walk201 r4: "" is a real generation (vault.ts:119) on this path too, kept like any other (as refusalMark keeps it).
  const key = gen !== undefined ? `${account}:${gen}` : account;
  const existing = cur[key];
  const existingAt = existing ? "usage" in existing ? existing.usage.at : existing.at : -Infinity;
  if (existingAt >= r.data.at) return;
  writeJson(readingsPath(walkieHome), { v: 1, readings: { ...cur, [key]: { usage: r.data, ...(gen !== undefined ? { gen } : {}) } } });
}

/** A replaced credential must not inherit a wrapped session's reading for the old generation. */
export function clearSessionReading(walkieHome: string, account: string, now = Date.now()): void {
  const cur = storedSessionReadings(walkieHome);
  const rest = Object.fromEntries(Object.entries(cur).filter(([key]) => key !== account && !key.startsWith(`${account}:`)));
  if (Object.keys(rest).length === Object.keys(cur).length) return;
  writeJson(readingsPath(walkieHome), { v: 1, readings: rest });
}
