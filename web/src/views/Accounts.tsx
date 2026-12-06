// Accounts page (ACCOUNTS-1 phase 1, ACCOUNTS-2): every provider account the team's agents run on, pooled across
// machines, with what is left of each usage window, limit resets (ACCOUNTS-RESET-1), which accounts are switchable (in
// a vault), the sessions running on each, and sessions still outside the switcher. Nothing here can move or change a
// login.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, friendlyError } from "../api/client.ts";
import { AccountTile, effectiveAccountState, inUse, type BadgeState } from "../components/Accounts.tsx";
import { AccountRefreshError } from "../components/AccountRefreshError.tsx";
import { PoolBanner, PoolPanel } from "../components/AccountsPool.tsx";
import { GoogleComputePanel } from "../components/GoogleComputePanel.tsx";
import { KaggleQuotaPanel } from "../components/KaggleQuotaPanel.tsx";
import { RememberedDetails } from "../components/RememberedDetails.tsx";
import { ErrorBoundary } from "../components/ErrorBoundary.tsx";
import { PageHeader } from "../components/Shell.tsx";
import { EmptyState } from "../components/primitives.tsx";
import { checkText, clockAvailability, resetText, unswitchedSessions, usageUntil } from "../../../src/protocol/accounts-format.ts";
import { mergeFleetAccounts } from "../../../src/protocol/fleet.ts";
import { refreshOnOpenIds, refreshTiming } from "../lib/account-refresh.ts";
import { useNow } from "../lib/time.ts";
import { useStore } from "../state/store.tsx";

type Filter = "all" | "in-use" | "attention" | BadgeState;
const FILTERS: Array<{ id: "all" | "in-use" | "attention"; label: string }> = [
  { id: "all", label: "All" },
  { id: "in-use", label: "In use" },
  { id: "attention", label: "Needs attention" },
];

function matchesFilter(a: ReturnType<typeof useStore>["accounts"][number], filter: Filter, now: number): boolean {
  const state = effectiveAccountState(a, now);
  return filter === "all" || (filter === "in-use" ? inUse(a)
    : filter === "attention" ? state === "exhausted" || state === "relogin" || state === "stale" : state === filter);
}

export function accountSummary(accounts: Readonly<ReturnType<typeof useStore>["accounts"]>, now: number) {
  const count = (state: BadgeState) => accounts.filter((account) => effectiveAccountState(account, now) === state).length;
  const reset = accounts.filter((account) => effectiveAccountState(account, now) === "exhausted")
    .map((account) => {
      const availability = clockAvailability(account.clock, account.usage, now);
      return availability.kind === "exhausted" ? availability.until : usageUntil(account.usage);
    })
    .filter((value): value is number => value !== null && value > now).sort((a, b) => a - b)[0];
  return { room: count("ok"), exhausted: count("exhausted"), relogin: count("relogin"), stale: count("stale"), unknown: count("unknown"), likely: count("likely"), reset };
}

export function orderedAccounts(accounts: Readonly<ReturnType<typeof useStore>["accounts"]>, now: number) {
  const priority = (state: string) => state === "relogin" ? 0 : state === "exhausted" ? 1 : state === "stale" ? 2 : 3;
  return [...accounts].sort((a, b) => priority(effectiveAccountState(a, now)) - priority(effectiveAccountState(b, now)));
}

export function Accounts() {
  const { accounts, agents, nodes, accountsPool } = useStore();
  const unswitched = useMemo(() => unswitchedSessions(agents, accounts), [agents, accounts]);
  const now = useNow();
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const displayAccounts = useMemo(() => mergeFleetAccounts(accounts, now), [accounts, now]);
  const [filter, setFilter] = useState<Filter>("all");
  const requested = useRef(new Set<string>());
  const retryAfter = useRef(new Map<string, number>());
  const retryCount = useRef(new Map<string, number>());
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  /** The accounts a reading is still owed to, as of the latest render (a failure for any other account is moot). */
  const owedRef = useRef(new Set<string>());
  /** Round 8: requests the daemon accepted whose fresh reading has not arrived yet, and whether one more try was used. */
  const awaiting = useRef(new Map<string, { retried: boolean }>());
  const [refreshErrors, setRefreshErrors] = useState<Record<string, string>>({});
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => () => { for (const timer of timers.current) clearTimeout(timer); timers.current.clear(); }, []);
  useEffect(() => {
    // Rounds 6–7 (Codex f): an error is about a reading still owed. Once the daemon's own update makes the account
    // fresh (or the account is gone), nothing is owed and the banner goes at once, even while a retry is in flight; that
    // retry's late answer is then ignored (below).
    const owed = new Set(refreshOnOpenIds(accounts, now, new Set()));
    owedRef.current = owed;
    // A fresh reading (the account no longer owed one) settles everything the page remembered about it.
    for (const id of [...awaiting.current.keys()]) if (!owed.has(id)) { awaiting.current.delete(id); requested.current.delete(id); }
    setRefreshErrors((errors) => {
      const kept = Object.entries(errors).filter(([id]) => owed.has(id));
      return kept.length === Object.keys(errors).length ? errors : Object.fromEntries(kept);
    });
    for (const id of refreshOnOpenIds(accounts, now, requested.current)) {
      const due = retryAfter.current.get(id) ?? 0;
      if (due > Date.now()) continue;
      requested.current.add(id);
      void api.refreshAccount(id).then(() => {
        retryAfter.current.delete(id);
        retryCount.current.delete(id);
        // Round 8 (Codex): the daemon ACCEPTED the request; that is not a fresh reading. The latch stays until one
        // arrives (the effect above clears it). After a bounded wait with none, say so and allow one more request;
        // after that, say so and stop asking on this mount. A request-error banner is over; a waiting notice stays.
        const pending = awaiting.current.get(id);
        if (!pending) setRefreshErrors((errors) => {
          if (!(id in errors)) return errors;
          const { [id]: _cleared, ...rest } = errors;
          return rest;
        });
        const retried = pending?.retried ?? false;
        awaiting.current.set(id, { retried });
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          const pending = awaiting.current.get(id);
          if (!pending || !owedRef.current.has(id)) return;
          const a = accountsRef.current.find((x) => x.id === id);
          const local = a?.machines.find((m) => m.self);
          const why = local?.usage ? checkText(local.usage, a?.provider ?? "claude") : "no reading yet";
          if (!pending.retried) {
            awaiting.current.set(id, { retried: true });
            requested.current.delete(id);
            setRefreshErrors((errors) => ({ ...errors, [id]: `no fresh reading arrived (${why}); asking once more` }));
            setRetryTick((tick) => tick + 1);
          } else {
            setRefreshErrors((errors) => ({ ...errors, [id]: `still no fresh reading (${why}); the daemon keeps its own schedule` }));
          }
        }, refreshTiming.waitMs);
        timers.current.add(timer);
      }).catch((err) => {
        requested.current.delete(id);
        if (!owedRef.current.has(id)) { retryAfter.current.delete(id); retryCount.current.delete(id); return; } // fresh or gone meanwhile: nothing owed
        const attempts = (retryCount.current.get(id) ?? 0) + 1;
        retryCount.current.set(id, attempts);
        const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6));
        retryAfter.current.set(id, Date.now() + delay);
        setRefreshErrors((errors) => owedRef.current.has(id) ? { ...errors, [id]: friendlyError(err) } : errors);
        const timer = setTimeout(() => { timers.current.delete(timer); setRetryTick((tick) => tick + 1); }, delay);
        timers.current.add(timer);
      });
    }
  }, [accounts, now, retryTick]);
  const summary = accountSummary(displayAccounts, now);
  const shown = useMemo(() => orderedAccounts(displayAccounts.filter((a) => matchesFilter(a, filter, now)), now), [displayAccounts, filter, now]);

  return (
    <div className="page accounts-page">
      <PageHeader
        title="Accounts"
        meta={<><button type="button" onClick={() => setFilter("all")}>{displayAccounts.length} login{displayAccounts.length === 1 ? "" : "s"}</button>
          {summary.room > 0 && <> · <button type="button" onClick={() => setFilter("ok")}>{summary.room} have room</button></>}
          {summary.exhausted > 0 && <> · <button type="button" onClick={() => setFilter("exhausted")}>{summary.exhausted} at {summary.exhausted === 1 ? "its" : "their"} limit{summary.reset ? ` (usable again ${resetText(summary.reset, now).replace("resets ", "")})` : ""}</button></>}
          {summary.relogin > 0 && <> · <button type="button" onClick={() => setFilter("relogin")}>{summary.relogin} needs signing in again</button></>}
          {summary.stale > 0 && <> · <button type="button" onClick={() => setFilter("stale")}>{summary.stale} stale</button></>}
          {summary.unknown > 0 && <> · <button type="button" onClick={() => setFilter("unknown")}>{summary.unknown} unknown</button></>}
          {summary.likely > 0 && <> · <button type="button" onClick={() => setFilter("likely")}>{summary.likely} likely available</button></>}
        </>}
      />
      <RememberedDetails id="accounts-sharing" summary="How accounts are shared">
      <ErrorBoundary scope="item" name="Accounts banner" resetKeys={[accountsPool]}><PoolBanner pool={accountsPool} /></ErrorBoundary>
      <p className="acct-intro muted">
        Each machine reads the usage of the logins it holds and shares the numbers with the team; Sqwakie never refreshes a
        token. The one action here is using a limit reset, after you confirm, on a login this machine holds. Accounts
        marked Switchable are in their owner's vault: sessions started with <code>walkie claude</code> /
        <code>walkie codex</code> (or the shims) switch when an account hits its limit and resume on one with room.
      </p>
      {Object.entries(refreshErrors).map(([id, message]) => <AccountRefreshError key={id} message={message} />)}
      {unswitched.length > 0 && (
        <div className="acct-note" role="status">
          <strong>{unswitched.length} session{unswitched.length === 1 ? "" : "s"} outside the switcher:</strong>{" "}
          {unswitched.slice(0, 6).map((u) => `${u.handle}/${u.hostname} · ${u.agent}`).join(", ")}
          {unswitched.length > 6 ? ` and ${unswitched.length - 6} more` : ""}. Restart them to enable switching.
        </div>
      )}
      {displayAccounts.length > 0 && <PoolPanel accounts={accounts} nodes={nodes} pool={accountsPool} now={now} />}
      </RememberedDetails>
      <ErrorBoundary scope="item" name="Google compute panel"><GoogleComputePanel /></ErrorBoundary>
      <ErrorBoundary scope="item" name="Kaggle quota panel" resetKeys={[displayAccounts, now]}><KaggleQuotaPanel accounts={displayAccounts} now={now} /></ErrorBoundary>
      {displayAccounts.length > 0 && (
        <div className="segmented acct-filter" role="radiogroup" aria-label="Show">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" role="radio" aria-checked={filter === f.id} className={filter === f.id ? "seg is-on" : "seg"}
              onClick={() => setFilter(f.id)}>
              {f.label}<span className="seg-n tnum">{displayAccounts.filter((a) => matchesFilter(a, f.id, now)).length}</span>
            </button>
          ))}
        </div>
      )}
      {displayAccounts.length === 0 ? (
        <EmptyState title="No accounts recorded yet">
          <p>An account appears as soon as a Claude Code, Codex, Kimi, Grok, Google, Kaggle or Modal session/login runs on a teammate's machine. Its usage is read on that machine and shared here.</p>
        </EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState title="Nothing matches">
          <button type="button" className="btn btn-sm" onClick={() => setFilter("all")}>Show all</button>
        </EmptyState>
      ) : (
        <div className="acct-grid">
          {shown.map((a) => <AccountTile key={a.key} account={a} now={now} />)}
        </div>
      )}
    </div>
  );
}
