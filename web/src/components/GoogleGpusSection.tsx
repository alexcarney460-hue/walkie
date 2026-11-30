import { useState } from "react";
import { ArrowUpRight, Cpu, RefreshCw } from "lucide-react";
import { googleComputeApi } from "../api/google-compute.ts";
import { friendlyError } from "../api/client.ts";
import { hrefFor } from "../lib/route.ts";
import { ago } from "../lib/time.ts";
import {
  formatCcu,
  hardwareLabel,
  type EngagedGoogleSummary,
  type GoogleComputeVmView,
} from "../../../src/protocol/google-compute.ts";

/**
 * Live engaged Google GPUs / TPUs section rendered on Home and Agents & machines.
 * Displays local Colab VMs (with Keep-alive / Adopt / two-step Stop actions) plus any remote peer Google GPUs
 * replicated via the fleet accounts snapshot.
 */
export function GoogleGpusSection({
  summary,
  now,
  refreshing = false,
  onRefresh,
}: {
  summary: EngagedGoogleSummary;
  now: number;
  refreshing?: boolean;
  onRefresh?: (force?: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (summary.totalVms === 0) return null;

  const runAction = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const msg = await fn();
      setNotice(msg);
      setConfirmStop(null);
      await onRefresh?.(true);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const burnText = summary.totalBurnPerHour > 0
    ? `${summary.totalBurnPerHour.toFixed(2)} CCU/h${summary.hoursLeft !== null ? ` · ~${summary.hoursLeft >= 10 ? Math.floor(summary.hoursLeft) : summary.hoursLeft.toFixed(1)}h left` : ""}`
    : "0 CCU/h";

  return (
    <section className="google-gpus" id="google-gpus" aria-labelledby="google-gpus-h" data-testid="google-gpus-section">
      <header className="google-gpus-head">
        <div className="google-gpus-title-row">
          <Cpu size={14} strokeWidth={1.75} aria-hidden="true" className="google-gpus-icon" />
          <h2 className="google-gpus-title" id="google-gpus-h">Google Colab GPUs</h2>
          <span className="machine-live is-on tnum" data-testid="google-gpus-count">{summary.headline}</span>
          {summary.breakdownText && (
            <span className="chip tnum" data-testid="google-gpus-breakdown">{summary.breakdownText}</span>
          )}
        </div>
        <div className="google-gpus-meta">
          <span className="tnum muted">{burnText} · {formatCcu(summary.totalCcuBalance)}</span>
          {onRefresh && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={refreshing || busy !== null}
              onClick={() => void onRefresh(true)}
              aria-label="Refresh Google GPUs"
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

      {error && <div className="acct-note acct-note-bad" role="alert">{error}</div>}
      {notice && <div className="acct-note acct-note-info" role="status">{notice}</div>}

      <div className="google-gpu-grid">
        {summary.localVms.map((v) => (
          <LocalGpuCard
            key={v.endpoint}
            vm={v}
            now={now}
            busy={busy}
            confirmingStop={confirmStop === v.endpoint}
            onRequestStop={() => setConfirmStop(v.endpoint)}
            onCancelStop={() => setConfirmStop(null)}
            onKeepAlive={() => void runAction(`ka:${v.endpoint}`, async () => {
              const res = await googleComputeApi.keepAlive({ target: v.endpoint });
              return `Keep-alive sent for ${res.vm.name}`;
            })}
            onAdopt={() => void runAction(`adopt:${v.endpoint}`, async () => {
              const res = await googleComputeApi.adopt({ endpoint: v.endpoint });
              return res.adopted.length ? `Adopted ${v.name} into keep-alive` : `${v.name} already managed`;
            })}
            onConfirmStop={() => void runAction(`stop:${v.endpoint}`, async () => {
              await googleComputeApi.stop({ target: v.endpoint });
              return `Stopped ${v.name} (${hardwareLabel(v.accelerator)})`;
            })}
          />
        ))}
        {summary.remoteAccounts.map((r) => (
          <div key={r.id} className="google-gpu-card" data-testid={`google-gpu-remote-${r.id}`}>
            <div className="google-gpu-card-top">
              <span className="dot dot-on" aria-hidden="true" />
              <strong className="mono truncate">{r.label}</strong>
              {r.accelerators.map((a) => (
                <span key={a.accelerator} className="chip tnum">
                  {a.count > 1 ? `${a.count}× ` : ""}{hardwareLabel(a.accelerator)}
                </span>
              ))}
              {r.host && <span className="chip">via {r.host}</span>}
            </div>
            <div className="google-gpu-card-meta tnum muted">
              <span>{r.activeVms} active VM{r.activeVms === 1 ? "" : "s"}</span>
              <span> · {r.burnPerHour.toFixed(2)} CCU/h</span>
              <span> · {formatCcu(r.ccuBalance)}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function LocalGpuCard({
  vm,
  now,
  busy,
  confirmingStop,
  onRequestStop,
  onCancelStop,
  onKeepAlive,
  onAdopt,
  onConfirmStop,
}: {
  vm: GoogleComputeVmView;
  now: number;
  busy: string | null;
  confirmingStop: boolean;
  onRequestStop: () => void;
  onCancelStop: () => void;
  onKeepAlive: () => void;
  onAdopt: () => void;
  onConfirmStop: () => void;
}) {
  const hw = hardwareLabel(vm.accelerator);
  const kaLabel = vm.managed
    ? (vm.keep_alive_ok === true ? "keep-alive ok" : vm.keep_alive_ok === false ? "keep-alive warn" : "keep-alive pending")
    : "external keep-alive";
  const idleLabel = vm.managed && vm.idle_minutes !== null
    ? (vm.idle_minutes === 0 ? "idle stop off" : `idle ${vm.idle_minutes}m`)
    : null;

  return (
    <div className="google-gpu-card" data-testid={`google-gpu-${vm.name}`}>
      <div className="google-gpu-card-top">
        <span className="dot dot-on" aria-hidden="true" />
        <strong className="mono truncate" title={vm.name}>{vm.name}</strong>
        <span className="chip google-gpu-hw">{hw}</span>
        <span className={`chip ${vm.managed ? "acct-vault-badge" : ""}`}>{vm.managed ? "Managed" : "External"}</span>
        <span className={`google-gpu-ka tnum ${vm.keep_alive_ok === false ? "is-warn" : ""}`}>{kaLabel}</span>
      </div>
      <div className="google-gpu-card-meta muted tnum">
        <span>{vm.account_label}</span>
        {vm.started_at !== null && <span> · up {ago(vm.started_at, now)}</span>}
        {idleLabel && <span> · {idleLabel}</span>}
        <span className="mono truncate" title={vm.endpoint}> · {vm.endpoint}</span>
      </div>
      {vm.last_error && <div className="google-gpu-err">{vm.last_error}</div>}
      <div className="google-gpu-card-actions">
        {!vm.managed ? (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={onAdopt}>
            {busy === `adopt:${vm.endpoint}` ? "Adopting…" : "Adopt"}
          </button>
        ) : (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={onKeepAlive}>
            {busy === `ka:${vm.endpoint}` ? "Pinging…" : "Keep alive"}
          </button>
        )}
        {confirmingStop ? (
          <>
            <button type="button" className="btn btn-danger btn-sm" disabled={busy !== null} onClick={onConfirmStop}>
              {busy === `stop:${vm.endpoint}` ? "Stopping…" : "Confirm stop"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={onCancelStop}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={onRequestStop}>
            Stop
          </button>
        )}
      </div>
    </div>
  );
}
