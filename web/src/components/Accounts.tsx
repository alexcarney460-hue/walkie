import { useState } from "react";
// Provider accounts (ACCOUNTS-1): neutral monogram icons, green meters of usage LEFT that fall as usage depletes
// (green ≥ 30 % left, amber 10–30 %, red < 10 %), reset countdowns, and the unknown / stale / exhausted / re-login states.
// Used by the Accounts page, the strip on Mission Control and the chip on agent cards.
import type { CSSProperties } from "react";
import type { AccountView, AccountWindow, AgentView } from "../api/types.ts";
import type { ResetClock } from "../../../src/protocol/accounts.ts";
import {
  absTime, checkText, clockAvailability, clockFor, clockRows, cloudUsageLine, computeLine, displayState, fullTime, initials as handleInitials, knownLeftPct, mainWindows, meterLevel, meterlessWaiting,
  PROVIDER_MONOGRAM, PROVIDER_NAME, reloginStep, resetText, resetWhen, STALE_MS, usageLine, usageUntil, windowLabel, windowResetAt, windowResetWhen, windowReason, type Availability,
  type DisplayState,
} from "../../../src/protocol/accounts-format.ts";
import { hueFor } from "../lib/format.ts";
import { ResetsRow } from "./AccountResets.tsx";
import { RememberedDetails } from "./RememberedDetails.tsx";
import { ago, agoLong } from "../lib/time.ts";

/** What the tile's badge says: the reading's state, or what the remembered reset times say (RESET-CLOCK-1). */
export type BadgeState = DisplayState | "likely";

const STATE_TEXT: Record<BadgeState, string> = {
  ok: "Live", stale: "Stale", unknown: "Unknown", exhausted: "Exhausted", relogin: "Needs re-login", likely: "Likely available",
};

/**
 * RESET-CLOCK-1: a limit whose reset passed with no reading since reads "Likely available", and a limit remembered from
 * an older reading still reads "Exhausted" while its reset is ahead. A re-login need always wins.
 */
function badgeState(state: DisplayState, avail: Availability): BadgeState {
  if (state === "relogin") return state;
  if (avail.kind === "available_unconfirmed") return "likely";
  if (avail.kind === "exhausted" && (state === "unknown" || state === "stale")) return "exhausted";
  return state;
}

export function effectiveAccountState(account: AccountView, now: number): BadgeState {
  return badgeState(displayState(account.usage, now), clockAvailability(account.clock, account.usage, now));
}

/** A reset time that counts down live (the shared 1 s clock re-renders it) with the exact local time on hover. */
function ResetAt({ at, now, text }: { at: number; now: number; text?: string }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={`${fullTime(at)}${at > now ? "" : " (passed)"}`}>
      {text ?? resetWhen(at, now)}
    </time>
  );
}

/**
 * The account an agent uses, by machine and agent name. Keep machine-local login failures on its chip. A newer
 * measured reading from the same owner's machine can replace an older measurement or rate-limited reading.
 */
export function accountForAgent(accounts: readonly AccountView[], agent: Pick<AgentView, "node" | "agent">): AccountView | undefined {
  for (const a of accounts) {
    const m = a.machines.find((x) => x.node_id === agent.node && x.agents.includes(agent.agent));
    if (m) {
      const local = m.usage;
      const localMeasured = local && (local.state === "ok" || local.state === "exhausted")
        && (!local.check_reason || local.check_reason === "rate_limited");
      const newer = localMeasured && a.usage && (a.usage.state === "ok" || a.usage.state === "exhausted") && a.usage.at > local.at;
      return newer ? a : { ...a, usage: m.usage ?? null, usage_host: m.usage ? m.hostname : null, usage_node_id: m.usage ? m.node_id : null };
    }
  }
  // ACCOUNTS-2: a session the switcher launched (a lease), possibly on a teammate's shared account: the pooled reading.
  return accounts.find((a) => (a.leases ?? []).some((l) => l.node_id === agent.node && l.agent === agent.agent));
}

const POLICY_TEXT = { local: "this machine only", own: "the owner's machines", shared: "shared" } as const;

/** ACCOUNTS-2: the account is in a vault (sessions can switch to it) and who may use it. */
function VaultLine({ account: a }: { account: AccountView }) {
  if (!a.vault) return null;
  const isCloud = a.provider === "kaggle" || a.provider === "modal";
  const who = a.vault.policy === "shared" && a.vault.share_with?.length ? ` with ${a.vault.share_with.join(", ")}` : "";
  return (
    <p className="acct-vault">
      <span className="chip acct-vault-badge">{isCloud ? "Vaulted" : "Switchable"}</span>
      {/* COMPANY POOL: a pooled login travels as policy own + company. */}
      <span className="muted">{a.machines.some((m) => m.vault?.company) ? "company pool: every machine (leased)" : `${POLICY_TEXT[a.vault.policy]}${who}${a.machines.some((m) => m.vault?.personal) ? " · personal" : ""}`}</span>
    </p>
  );
}

/** ACCOUNTS-2: the wrapped sessions running on the account right now (team-wide). */
function LeaseList({ account: a, now }: { account: AccountView; now: number }) {
  const leases = a.leases ?? [];
  if (!leases.length) return null;
  return (
    <ul className="acct-leases" aria-label="Sessions on this account">
      {leases.slice(0, 8).map((l) => (
        <li key={`${l.node_id}:${l.agent ?? ""}:${l.since}`}>
          <span className="truncate">{l.handle}/{l.hostname}{l.agent ? ` · ${l.agent}` : ""}</span>
          <span className="muted tnum">{agoLong(l.since, now)}</span>
        </li>
      ))}
      {leases.length > 8 && <li className="muted">+{leases.length - 8} more</li>}
    </ul>
  );
}

export function inUse(a: AccountView): boolean {
  // A peer can send a malformed machine list; it counts as not in use instead of breaking the page.
  if (Array.isArray(a.machines) && a.machines.some((m) => Array.isArray(m?.agents) && m.agents.length > 0)) return true;
  const activeState = a.usage?.state === "ok" || a.usage?.state === "exhausted";
  if (activeState && (a.cloud_usage?.active_jobs ?? 0) > 0) return true;
  if (activeState && (a.compute?.active_vms ?? 0) > 0) return true;
  return false;
}

/** The tighter of the 5-hour, weekly and scoped credit windows (what runs out first). */
export function tightest(a: AccountView, now = Date.now()): AccountWindow | undefined {
  const ws = mainWindows(a.usage);
  return [ws.session, ws.weekly, ...ws.model, ...ws.other.filter((w) => !!w.scope)].filter((w): w is AccountWindow => !!w)
    .sort((x, y) => (knownLeftPct(a.usage, x, now) ?? Infinity) - (knownLeftPct(a.usage, y, now) ?? Infinity))[0];
}

/** Neutral monogram for the provider (no logos) with the owner's initials. */
export function AccountIcon({ account, size = 30 }: { account: AccountView; size?: number }) {
  const owner = account.owners[0] ?? "?";
  const style = { width: size, height: size, "--own-h": hueFor(owner) } as CSSProperties;
  return (
    <span className={`acct-icon acct-p-${account.provider}`} style={style} aria-hidden="true">
      <span className="acct-mono">{PROVIDER_MONOGRAM[account.provider]}</span>
      <span className="acct-owner">{handleInitials(owner)}</span>
    </span>
  );
}

function levelOf(state: DisplayState, w: AccountWindow | undefined, left: number | null): string {
  if (state === "unknown" || state === "relogin" || !w || left === null) return "lv-none";
  return `lv-${meterLevel(left)}${state === "stale" ? " is-stale" : ""}`;
}

/**
 * One window as a meter of what is LEFT (role=meter, aria values). `thin`: the model-scoped weekly bar. `remembered`:
 * the window's last reported reset (RESET-CLOCK-1), which keeps counting down when there is no current reading.
 */
export function UsageMeter({ account, window: w, label, now, thin, compact, remembered }: {
  account: AccountView; window: AccountWindow | undefined; label: string; now: number; thin?: boolean; compact?: boolean;
  remembered?: ResetClock;
}) {
  const state = displayState(account.usage, now);
  const resetAt = w ? windowResetAt(account.clock, w) : remembered?.resets_at ?? null;
  const left = w ? knownLeftPct(account.usage, w, now) : null;
  const known = left !== null;
  const reason = windowReason(account, w, resetAt, now);
  const foot = resetAt !== null
    ? <ResetAt at={resetAt} now={now} text={w ? windowResetWhen(account.usage, resetAt, now) : resetWhen(resetAt, now)} />
    : "reset time not reported";
  const valueText = known ? `${left}% left, ${windowResetWhen(account.usage, resetAt, now)}${state === "stale" ? " (stale)" : ""}` : reason;
  return (
    <div className={`acct-meter ${levelOf(state, w, left)}${thin ? " is-thin" : ""}${compact ? " is-compact" : ""}`}>
      {!compact && (
        <div className="acct-meter-head">
          <span className="acct-meter-label">{label}</span>
          <span className="acct-meter-val tnum">{known ? `${left}% left` : reason}</span>
        </div>
      )}
      <div
        className="acct-bar" role={known ? "meter" : undefined} aria-valuemin={known ? 0 : undefined} aria-valuemax={known ? 100 : undefined} aria-valuenow={left ?? undefined} aria-valuetext={known ? valueText : undefined}
        aria-label={known ? `${PROVIDER_NAME[account.provider]} ${account.label}: ${label} usage left` : undefined}
      >
        <span className="acct-fill" style={{ width: `${left ?? 0}%` }} />
      </div>
      {!compact && (!thin || (!known && resetAt !== null)) && <div className="acct-meter-foot tnum">{foot}</div>}
    </div>
  );
}

function StateBadge({ state }: { state: BadgeState }) {
  return <span className={`acct-state acct-state-${state}`}>{STATE_TEXT[state]}</span>;
}

/** A full tile: icon, label, plan, where it's logged in, meters and state. */
export function AccountTile({ account: a, now }: { account: AccountView; now: number }) {
  const state = displayState(a.usage, now);
  const avail = clockAvailability(a.clock, a.usage, now);
  const badge = effectiveAccountState(a, now);
  const ws = mainWindows(a.usage);
  const sessionLeft = ws.session ? knownLeftPct(a.usage, ws.session, now) : null;
  const weeklyLeft = ws.weekly ? knownLeftPct(a.usage, ws.weekly, now) : null;
  const readingMachine = a.machines.find((m) => (a.usage_node_id ? m.node_id === a.usage_node_id : m.hostname === a.usage_host && m.usage?.at === a.usage?.at));
  const reader = readingMachine && a.owners.length > 1 ? `${readingMachine.handle}/${readingMachine.hostname}` : a.usage_host ?? "?";
  const offline = readingMachine && !readingMachine.online ? `, offline since ${readingMachine.offline_since ? absTime(readingMachine.offline_since, now) : "last contact unknown"}` : "";
  const check = a.usage?.check_reason || a.usage?.error_page ? ` · ${checkText(a.usage, a.provider)}` : "";
  const remembered = (kind: ResetClock["kind"]) => clockFor(a.clock, { kind, scope: null });
  // RESET-CLOCK-1: model windows remembered from an older reading (no current one lists them).
  const modelRows = ws.model.length ? [] : clockRows(a.clock, now).filter((r) => r.kind === "weekly_model");
  const agents = a.machines.reduce((n, m) => n + m.agents.length, 0);
  const host = a.usage_host ?? a.machines[0]?.hostname ?? "the machine with this login";
  const cloudText = cloudUsageLine(a.cloud_usage);
  const fullWindowResets = (a.usage?.windows ?? [])
    .filter((w) => knownLeftPct(a.usage, w, now) === 0 && w.resets_at !== null && w.resets_at > now)
    .map((w) => w.resets_at as number);
  const exhaustedUntil = usageUntil(a.usage) ?? (fullWindowResets.length ? Math.max(...fullWindowResets) : null);
  return (
    <article className={`acct-tile is-${badge}${agents ? "" : " is-idle"}`} data-provider={a.provider} aria-label={`${PROVIDER_NAME[a.provider]} account ${a.label}: ${STATE_TEXT[badge]}`}>
      <RememberedDetails id={`account-${a.key}`} className="acct-tile-details" summary={<>
      <span className="acct-tile-head">
        <AccountIcon account={a} size={34} />
        <span className="acct-tile-id">
          <span className="acct-tile-name">
            <span className="acct-provider">{PROVIDER_NAME[a.provider]}</span>
            {a.plan && <span className="chip acct-plan">{a.plan}</span>}
          </span>
          <span className="acct-label truncate" title={a.label}>{a.label}</span>
        </span>
        {a.usage?.reason === "reading_now" ? <span className="acct-state acct-state-unknown">Reading now</span> : <StateBadge state={badge} />}
      </span>
      <span className="acct-compact-bars">
        {a.compute ? (
          <span className="tnum muted">{computeLine(a.compute)}</span>
        ) : cloudText ? (
          <span className="tnum muted">{cloudText}</span>
        ) : (
          <>
            <span className={`acct-meter is-compact ${levelOf(state, ws.session, sessionLeft)}`}>5-hour: {sessionLeft !== null ? `${sessionLeft}% left` : "—"}<span className="acct-bar" aria-hidden="true"><span className="acct-fill" style={{ width: `${sessionLeft ?? 0}%` }} /></span></span>
            <span className={`acct-meter is-compact ${levelOf(state, ws.weekly, weeklyLeft)}`}>Weekly: {weeklyLeft !== null ? `${weeklyLeft}% left` : "—"}<span className="acct-bar" aria-hidden="true"><span className="acct-fill" style={{ width: `${weeklyLeft ?? 0}%` }} /></span></span>
          </>
        )}
        <span>{a.machines.length} machine{a.machines.length === 1 ? "" : "s"}</span>
      </span>
      </>}>
      <ul className="acct-machines">
        {a.machines.map((m) => (
          <li key={m.node_id} className={m.online ? "" : "is-off"}>
            <span className={`dot ${m.online ? "dot-on" : "dot-off"}`} aria-hidden="true" />
            <span className="acct-machine-name truncate">{m.handle}/{m.hostname}</span>
            <span className="muted tnum">{m.online ? (m.agents.length ? `${m.agents.length} agent${m.agents.length === 1 ? "" : "s"}` : "idle") : `offline since ${m.offline_since ? absTime(m.offline_since, now) : "last contact unknown"}`}</span>
          </li>
        ))}
      </ul>
      {a.machines.filter((m) => m.vault_needs_import).map((m) => (
        <p key={`import-${m.node_id}`} className="acct-note acct-note-info" role="status">
          A newer login for this account is on {m.hostname}; run <code>walkie accounts import</code> to replace the vault copy.
        </p>
      ))}
      {a.machines.filter((m) => m.usage?.state === "relogin" && m !== readingMachine).map((m) => (
        <p key={m.node_id} className="acct-note acct-note-bad" role="status">Needs re-login on {m.hostname}.</p>
      ))}
      {state === "relogin" ? (
        <div className="acct-note acct-note-bad" role="status">
          <strong>Login expired.</strong> {reloginStep(a.provider, host)}.
        </div>
      ) : (
        <div className="acct-meters">
          {state === "exhausted" && (
            <div className="acct-note acct-note-bad" role="status">
              <strong>Limit reached.</strong>{" "}
              {exhaustedUntil !== null
                ? <>Usable again <ResetAt at={exhaustedUntil} now={now} text={resetText(exhaustedUntil, now).replace("resets ", "")} />.</>
                : "Reset time not reported."}
            </div>
          )}
          {state !== "exhausted" && avail.kind === "exhausted" && (
            <div className="acct-note acct-note-bad" role="status">
              <strong>Limit reached</strong> (last known).{" "}
              {avail.until !== null ? <>Usable again <ResetAt at={avail.until} now={now} text={resetText(avail.until, now).replace("resets ", "")} />.</> : "Reset time not reported."}
            </div>
          )}
          {avail.kind === "available_unconfirmed" && (
            <div className="acct-note acct-note-info" role="status">
              <strong>Should be available again</strong> (not yet confirmed). The limit reset at{" "}
              <ResetAt at={avail.since} now={now} text={absTime(avail.since, now)} />; no reading since.
            </div>
          )}
          {a.compute && (
            <div className="acct-note acct-note-info tnum" role="status">
              <strong>Colab compute:</strong> {computeLine(a.compute)}
            </div>
          )}
          {cloudText && (
            <div className="acct-note acct-note-info tnum" role="status">
              <strong>{a.provider === "kaggle" ? "Kaggle compute" : "Modal usage"}:</strong> {cloudText}
            </div>
          )}
          {((!a.compute && !a.cloud_usage) || ws.session || ws.weekly) && (
            <>
              {(ws.session || (!ws.weekly && !a.cloud_usage)) && <UsageMeter account={a} window={ws.session} label={ws.session ? windowLabel(ws.session) : "5-hour"} now={now} remembered={remembered("session")} />}
              {(ws.weekly || (!ws.session && !a.cloud_usage)) && <UsageMeter account={a} window={ws.weekly} label="Weekly" now={now} remembered={remembered("weekly")} />}
            </>
          )}
          {ws.model.map((w) => <UsageMeter key={w.scope ?? "model"} account={a} window={w} label={windowLabel(w)} now={now} thin />)}
          {ws.other.filter((w) => !!w.scope).map((w) => <UsageMeter key={`other-${w.scope}`} account={a} window={w} label={windowLabel(w)} now={now} />)}
          {modelRows.map((r) => (
            <UsageMeter key={r.scope ?? "model"} account={a} window={undefined} label={r.label} now={now} thin remembered={clockFor(a.clock, r)} />
          ))}
        </div>
      )}
      <ResetsRow account={a} now={now} />
      <VaultLine account={a} />
      <LeaseList account={a} now={now} />
      {a.owners.length > 1 ? <p className="acct-claim muted">Reported by multiple members; cross-member claim unverified for scheduling.</p> : a.claimed_by.length > 0 && (
        <p className="acct-claim muted">Also reported by {a.claimed_by.join(", ")}: unverified for scheduling.</p>
      )}
      <footer className="acct-tile-foot muted">
        {a.usage && now - a.usage.at > STALE_MS && !meterlessWaiting(a.usage, now) && (state === "unknown" || state === "relogin") && <strong>Stale · </strong>}
        {state === "unknown" && a.usage && a.usage.state !== "unknown"
          ? `No current reading: the last one is ${ago(a.usage.at, now)} old, from ${reader}${offline}${check}.`
          : state === "unknown"
          ? a.usage?.reason === "reading_now" ? "Reading now; no confirmed usage yet." : `Usage unknown: ${checkText(a.usage, a.provider)}. ${a.usage ? `Last read ${agoLong(a.usage.at, now)} from ${reader}${offline}.` : "Not read yet."}`
          : a.usage
            ? `${state === "stale" ? "Stale: last reading" : "Updated"} ${agoLong(a.usage.at, now)} from ${reader}${offline}${a.usage.source === "session" ? " (session file)" : a.usage.source === "log" ? " (CLI log)" : ""}${a.usage.via === "direct" ? " (read with this machine's login)" : ""}${check}.`
            : "No reading yet."}
      </footer>
      </RememberedDetails>
    </article>
  );
}

/** Compact: icon + label + mini meters (5-hour, weekly). For the Mission Control strip. */
export function AccountMini({ account: a, now }: { account: AccountView; now: number }) {
  const state = displayState(a.usage, now);
  const ws = mainWindows(a.usage);
  return (
    <a href="#/accounts" className={`acct-mini is-${state}${inUse(a) ? "" : " is-idle"}`} data-provider={a.provider} title={`${PROVIDER_NAME[a.provider]} ${a.label} (${a.owners.join(", ")}): ${usageLine(a, now)}`}>
      <AccountIcon account={a} size={30} />
      <span className="acct-mini-body">
        <span className="acct-mini-top">
          <span className="acct-mini-name truncate">{PROVIDER_NAME[a.provider]} <span className="muted">{a.label}</span></span>
          {state !== "ok" && <StateBadge state={state} />}
        </span>
        <span className="acct-mini-bars">
          {cloudUsageLine(a.cloud_usage) ? (
            <>
              <span className="muted tnum truncate">{cloudUsageLine(a.cloud_usage)}</span>
              {ws.weekly && <span className="acct-mini-row"><span className="acct-mini-k">wk</span><UsageMeter account={a} window={ws.weekly} label="Weekly" now={now} compact /></span>}
            </>
          ) : (
            <>
              {/* The windows the provider reports (Codex may report only the weekly one); both, unknown, when none. */}
              {(ws.session || (!ws.weekly && !a.cloud_usage)) && <span className="acct-mini-row"><span className="acct-mini-k">5h</span><UsageMeter account={a} window={ws.session} label="5-hour" now={now} compact /></span>}
              {(ws.weekly || (!ws.session && !a.cloud_usage)) && <span className="acct-mini-row"><span className="acct-mini-k">wk</span><UsageMeter account={a} window={ws.weekly} label="Weekly" now={now} compact /></span>}
            </>
          )}
        </span>
      </span>
    </a>
  );
}

/** On an agent card: which account it runs on and what is left of its tightest window (`labelled`: with its label). */
export function AccountChip({ account: a, now, labelled }: { account: AccountView; now: number; labelled?: boolean }) {
  const state = displayState(a.usage, now);
  const w = tightest(a, now);
  const left = w ? knownLeftPct(a.usage, w, now) : null;
  const knownCloud = state === "ok" || state === "exhausted" || state === "stale";
  const chipText = state === "relogin"
    ? "re-login"
    : left !== null
      ? `${left}% left`
      : knownCloud && a.cloud_usage
        ? (a.cloud_usage.metered_usd !== undefined
          ? `$${a.cloud_usage.metered_usd.toFixed(2)}`
          : a.cloud_usage.active_jobs > 0
            ? `${a.cloud_usage.active_jobs} active`
            : state === "stale" ? "stale" : "live")
        : knownCloud && a.compute
          ? `${Math.round(a.compute.ccu_balance)} CCU`
          : "unknown";
  return (
    <span className={`acct-chip is-${state} ${levelOf(state, w, left)}`} data-provider={a.provider} title={`${PROVIDER_NAME[a.provider]} ${a.label}: ${usageLine(a, now)}`}>
      <span className="acct-chip-mono" aria-hidden="true">{PROVIDER_MONOGRAM[a.provider]}</span>
      {labelled && <span className="acct-chip-label truncate" aria-hidden="true">{a.label}</span>}
      {(left !== null || (!a.cloud_usage && !a.compute)) && (
        <span className="acct-chip-bar" aria-hidden="true"><span className="acct-fill" style={{ width: `${left ?? 0}%` }} /></span>
      )}
      <span className="tnum">{chipText}</span>
      <span className="sr-only">{` ${PROVIDER_NAME[a.provider]} account ${a.label}, ${usageLine(a, now)}`}</span>
    </span>
  );
}

/** Mission Control: every account at a glance, the ones in use first. */
export function AccountsStrip({ accounts, now }: { accounts: readonly AccountView[]; now: number }) {
  if (!accounts.length) return null;
  const sorted = [...accounts].sort((x, y) => Number(inUse(y)) - Number(inUse(x)));
  const used = accounts.filter(inUse).length;
  return (
    <section className="acct-strip" aria-labelledby="acct-strip-h">
      <h2 className="section-title" id="acct-strip-h">
        Accounts <span className="section-count tnum">{used} in use of {accounts.length}</span>
        <a className="acct-strip-all" href="#/accounts">All accounts</a>
      </h2>
      <div className="acct-strip-list">
        {sorted.slice(0, 12).map((a) => <AccountMini key={a.key} account={a} now={now} />)}
      </div>
    </section>
  );
}

/**
 * Mission Control, below the feed (LIVE-2): every account as one compact row of chips, the ones in use first; a click
 * opens the full grid of meters (AccountsStrip's), and closes it again.
 */
export function AccountsRow({ accounts, now }: { accounts: readonly AccountView[]; now: number }) {
  const [open, setOpen] = useState(false);
  if (!accounts.length) return null;
  const sorted = [...accounts].sort((x, y) => Number(inUse(y)) - Number(inUse(x)));
  const used = accounts.filter(inUse).length;
  return (
    <section className={`acct-row${open ? " is-open" : ""}`} aria-labelledby="acct-row-h">
      <h2 className="section-title" id="acct-row-h">
        Accounts <span className="section-count tnum">{used} in use of {accounts.length}</span>
        <a className="acct-strip-all" href="#/accounts">All accounts</a>
      </h2>
      <button
        type="button" className="acct-row-toggle" aria-expanded={open} aria-controls="acct-row-grid" onClick={() => setOpen((o) => !o)}
        data-testid="accounts-row"
      >
        {open ? (
          <span className="acct-row-less">Show less</span>
        ) : (
          <span className="acct-row-list">
            {sorted.map((a) => <AccountChip key={a.key} account={a} now={now} labelled />)}
            <span className="acct-row-more">Meters</span>
          </span>
        )}
      </button>
      {open && (
        <div className="acct-strip-list" id="acct-row-grid">
          {sorted.map((a) => <AccountMini key={a.key} account={a} now={now} />)}
        </div>
      )}
    </section>
  );
}
