import { useMemo, useState } from "react";
import { ArrowUpRight, Cpu, RefreshCw } from "lucide-react";
import { api, friendlyError } from "../api/client.ts";
import type { AccountView } from "../api/types.ts";
import { hrefFor } from "../lib/route.ts";
import { absTime, meterLevel, resetText } from "../../../src/protocol/accounts-format.ts";
import {
  formatKaggleHours,
  summarizeFleetKaggleQuota,
  type KaggleQuotaAccountSummary,
} from "../../../src/protocol/kaggle-quota.ts";

function barLevelClass(pct: number | null, state: KaggleQuotaAccountSummary["state"]): string {
  if (state === "unknown" || state === "relogin" || pct === null) return "lv-none";
  return `lv-${meterLevel(pct)}${state === "stale" ? " is-stale" : ""}`;
}

function QuotaRow({ a, now }: { a: KaggleQuotaAccountSummary; now: number }) {
  const gpuPct = a.gpuLeftPct;
  const tpuPct = a.tpuLeftPct;
  const statusBadge = a.state === "relogin"
    ? <span className="acct-state acct-state-relogin">Needs re-login</span>
    : a.state === "exhausted"
      ? <span className="acct-state acct-state-exhausted">Exhausted</span>
      : a.activeJobs > 0
        ? <span className="machine-live is-on tnum">{a.activeJobs} active{a.accelerators.length ? ` (${a.accelerators.join("/")})` : ""}</span>
        : a.state === "stale"
          ? <span className="acct-state acct-state-stale">Stale</span>
          : <span className="chip">Idle</span>;

  return (
    <li className="gcomp-vm" data-testid={`kaggle-account-${a.id}`}>
      <div className="gcomp-vm-meta" style={{ flex: "1 1 260px" }}>
        <span className={`dot ${a.state === "ok" ? "dot-on" : "dot-off"}`} aria-hidden="true" />
        <strong className="mono">{a.label}</strong>
        {statusBadge}
        <span className="muted tnum">
          {a.gpuLimitH > 0
            ? `GPU ${formatKaggleHours(a.gpuUsedH)}/${formatKaggleHours(a.gpuLimitH)}h (${formatKaggleHours(a.gpuLeftH)}h left${gpuPct !== null ? ` · ${gpuPct}%` : ""})`
            : "GPU n/a"}
          {a.tpuLimitH > 0
            ? ` · TPU ${formatKaggleHours(a.tpuUsedH)}/${formatKaggleHours(a.tpuLimitH)}h (${formatKaggleHours(a.tpuLeftH)}h left${tpuPct !== null ? ` · ${tpuPct}%` : ""})`
            : ""}
          {a.resetsAt !== null ? ` · ${resetText(a.resetsAt, now)} (${absTime(a.resetsAt, now)})` : ""}
          {a.host ? ` · ${a.host}` : ""}
        </span>
      </div>
      {a.gpuLimitH > 0 && (
        <div
          className={`acct-meter is-compact ${barLevelClass(gpuPct, a.state)}`}
          style={{ width: 120, flex: "none" }}
          aria-label={`Kaggle ${a.label} free GPU quota: ${gpuPct ?? 0}% left`}
        >
          <span className="acct-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={gpuPct ?? 0}>
            <span className="acct-fill" style={{ width: `${gpuPct ?? 0}%` }} />
          </span>
        </div>
      )}
    </li>
  );
}

/**
 * Per-account Kaggle Free Usage panel on the Accounts page:
 * summarizes fleet-wide weekly free GPU (30h/acct) and TPU (20h/acct) usage, remaining hours,
 * active sessions, and reset countdowns across all tracked Kaggle accounts.
 */
export function KaggleQuotaPanel({ accounts, now }: { accounts: readonly AccountView[]; now: number }) {
  const summary = useMemo(() => summarizeFleetKaggleQuota(accounts, now), [accounts, now]);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (summary.accountCount === 0) return null;

  const localIds = summary.accounts.filter((a) => a.self).map((a) => a.id);
  const onRefresh = async () => {
    if (!localIds.length) return;
    setRefreshing(true);
    setError(null);
    try {
      await Promise.all(localIds.map((id) => api.refreshAccount(id)));
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section className="gcomp-panel" aria-label="Kaggle free usage" data-testid="kaggle-quota-panel">
      <header className="gcomp-head">
        <div>
          <h2 className="gcomp-title">Kaggle Free Usage</h2>
          <p className="muted tnum gcomp-sub">
            {summary.headline} · {summary.accountCount} account{summary.accountCount === 1 ? "" : "s"}
            {summary.nextResetAt !== null ? ` · ${resetText(summary.nextResetAt, now)}` : ""}
          </p>
        </div>
        {localIds.length > 0 && (
          <div className="gcomp-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={refreshing}
              onClick={() => void onRefresh()}
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        )}
      </header>
      {error && <div className="acct-note acct-note-bad" role="alert">{error}</div>}
      <ul className="gcomp-vms" aria-label="Kaggle free quota per account">
        {summary.accounts.map((a) => <QuotaRow key={a.key} a={a} now={now} />)}
      </ul>
    </section>
  );
}

/** Compact Kaggle Free Usage section for Home / Mission Control, matching GoogleGpusSection. */
export function KaggleQuotaSection({ accounts, now }: { accounts: readonly AccountView[]; now: number }) {
  const summary = useMemo(() => summarizeFleetKaggleQuota(accounts, now), [accounts, now]);
  const [refreshing, setRefreshing] = useState(false);

  if (summary.accountCount === 0) return null;

  const localIds = summary.accounts.filter((a) => a.self).map((a) => a.id);
  const onRefresh = async () => {
    if (!localIds.length) return;
    setRefreshing(true);
    try {
      await Promise.all(localIds.map((id) => api.refreshAccount(id)));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section className="google-gpus" id="kaggle-quota" aria-labelledby="kaggle-quota-h" data-testid="kaggle-quota-section">
      <header className="google-gpus-head">
        <div className="google-gpus-title-row">
          <Cpu size={14} strokeWidth={1.75} aria-hidden="true" className="google-gpus-icon" />
          <h2 className="google-gpus-title" id="kaggle-quota-h">Kaggle Free Compute</h2>
          <span className="machine-live is-on tnum" data-testid="kaggle-quota-headline">{summary.headline}</span>
        </div>
        <div className="google-gpus-meta">
          <span className="tnum muted">
            {summary.accountCount} account{summary.accountCount === 1 ? "" : "s"}
            {summary.nextResetAt !== null ? ` · ${resetText(summary.nextResetAt, now)}` : ""}
          </span>
          {localIds.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={refreshing}
              onClick={() => void onRefresh()}
              aria-label="Refresh Kaggle quota"
            >
              <RefreshCw size={12} strokeWidth={1.75} aria-hidden="true" />
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          )}
          <a className="btn btn-ghost btn-sm" href={hrefFor({ view: "accounts" })}>
            Manage <ArrowUpRight size={12} strokeWidth={1.75} aria-hidden="true" />
          </a>
        </div>
      </header>

      <div className="google-gpu-grid">
        {summary.accounts.map((a) => (
          <article key={a.key} className="google-gpu-card" data-testid={`kaggle-card-${a.id}`}>
            <div className="google-gpu-card-top">
              <strong className="mono truncate">{a.label}</strong>
              {a.activeJobs > 0 ? (
                <span className="chip google-gpu-hw tnum">{a.activeJobs} active{a.accelerators.length ? ` · ${a.accelerators.join("/")}` : ""}</span>
              ) : (
                <span className="chip">{a.state === "exhausted" ? "Exhausted" : a.state === "relogin" ? "Re-login" : "Idle"}</span>
              )}
            </div>
            <p className="google-gpu-card-meta muted tnum">
              {a.gpuLimitH > 0
                ? `GPU ${formatKaggleHours(a.gpuUsedH)}/${formatKaggleHours(a.gpuLimitH)}h · ${formatKaggleHours(a.gpuLeftH)}h left`
                : "GPU quota n/a"}
              {a.tpuLimitH > 0 ? ` · TPU ${formatKaggleHours(a.tpuUsedH)}/${formatKaggleHours(a.tpuLimitH)}h` : ""}
            </p>
            {a.gpuLimitH > 0 && (
              <div className={`acct-meter is-compact ${barLevelClass(a.gpuLeftPct, a.state)}`}>
                <span className="acct-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={a.gpuLeftPct ?? 0}>
                  <span className="acct-fill" style={{ width: `${a.gpuLeftPct ?? 0}%` }} />
                </span>
              </div>
            )}
            <p className="google-gpu-card-meta muted tnum">
              {a.resetsAt !== null ? resetText(a.resetsAt, now) : "reset unknown"}
              {a.host ? ` · ${a.host}` : ""}
            </p>
          </article>
        ))}
      </div>
    </section>
  );
}
