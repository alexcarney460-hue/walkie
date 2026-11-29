// Pending homes are shared between CLI adds, imports and daemon sweeps. Only positive abandonment permits cleanup.
import { closeSync, constants, fstatSync, ftruncateSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { processStart } from "./codex-lease-home.ts";

export const PENDING_OWNER_FILE = ".walkie-pending-owner";
// ps lstart pads a single-digit day with a second space ("Mon Oct  5 09:01:02 2026"). The stamp is stored and compared
// with single spaces, so neither side depends on how leniently Date.parse reads the padding (round 11, Kimi R10 LOW).
const Stamp = z.string().max(64).regex(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/)
  .refine((value) => Number.isFinite(Date.parse(value)));
const Start = z.string().max(64).transform((value) => value.trim().replace(/\s+/g, " ")).pipe(Stamp);
const Owner = z.object({ v: z.literal(1), state: z.enum(["active", "released"]), pid: z.number().int().positive(), start: Start.nullable() });

export function claimPendingHome(home: string): void {
  const start = Start.safeParse(processStart(process.pid));
  writeFileSync(join(home, PENDING_OWNER_FILE), JSON.stringify({ v: 1, state: "active", pid: process.pid, start: start.success ? start.data : null }), { mode: 0o600, flag: "wx" });
}

function ownerFrom(fd: number): z.infer<typeof Owner> | null {
  const st = fstatSync(fd);
  if (!st.isFile() || st.size > 1024 || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0) return null;
  const parsed = Owner.safeParse(JSON.parse(readFileSync(fd, "utf8")));
  return parsed.success ? parsed.data : null;
}

/** Called only by the producer after it has finished, including a failed double cleanup. */
export function releasePendingHome(home: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(join(home, PENDING_OWNER_FILE), constants.O_RDWR | constants.O_NOFOLLOW);
    const owner = ownerFrom(fd);
    if (!owner || owner.pid !== process.pid) return;
    // A descriptor protects the marker from symlink replacement; a partial write fails closed in the sweep.
    ftruncateSync(fd, 0);
    // ownerFrom advanced the file offset: write at zero explicitly.
    const bytes = Buffer.from(JSON.stringify({ ...owner, state: "released" }));
    writeSync(fd, bytes, 0, bytes.length, 0);
  } catch { /* missing or uncertain ownership is retained by the sweep */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function pendingOwnerAbandoned(home: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(join(home, PENDING_OWNER_FILE), constants.O_RDONLY | constants.O_NOFOLLOW);
    const owner = ownerFrom(fd);
    if (!owner) return false;
    if (owner.state === "released") return true;
    try { process.kill(owner.pid, 0); }
    catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH"; }
    if (!owner.start) return false;
    const start = Start.safeParse(processStart(owner.pid));
    // An unavailable lookup is uncertainty, never evidence that the recorded process ended.
    return start.success && start.data !== owner.start;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}
