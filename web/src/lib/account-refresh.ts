import type { AccountView } from "../api/types.ts";
import { meterlessWaiting, STALE_MS } from "../../../src/protocol/accounts-format.ts";

/**
 * Round 8: after a refresh request is accepted, how long the page waits for a FRESH daemon reading before it says so
 * and allows one more request. A test may shorten it.
 */
export const refreshTiming = { waitMs: 20_000 };

/** Select local accounts due for a read once per page mount; the daemon still enforces every hold. */
export function refreshOnOpenIds(accounts: readonly Pick<AccountView, "id" | "machines">[], now: number, requested: ReadonlySet<string>): string[] {
  const due = new Set<string>();
  for (const a of accounts) {
    const local = a.machines.find((m) => m.self);
    if (!local || requested.has(a.id) || (local.usage && (now - local.usage.at <= STALE_MS || meterlessWaiting(local.usage, now)))) continue;
    due.add(a.id);
  }
  return [...due];
}
