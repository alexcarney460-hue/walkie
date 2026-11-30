import { useCallback, useEffect, useState } from "react";
import { googleComputeApi } from "../api/google-compute.ts";
import { friendlyError } from "../api/client.ts";
import { ago, useCoarseNow } from "../lib/time.ts";
import {
  formatCcu,
  GOOGLE_GPU_ACCELERATORS,
  GOOGLE_IDLE_MINUTES_DEFAULT,
  GOOGLE_TPU_ACCELERATORS,
  hardwareLabel,
  summarizeGoogleGpus,
  type GoogleComputeState,
} from "../../../src/protocol/google-compute.ts";

/**
 * Google Account Compute panel on the Accounts page:
 * shows live CCU balances, hourly burn rates, eligible GPUs/TPUs across all local & vaulted Google accounts,
 * and lets the person start (auto-select + failover), adopt, keep-alive, or stop Colab VMs.
 */
export function GoogleComputePanel() {
  const [state, setState] = useState<GoogleComputeState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const now = useCoarseNow();
  const [hw, setHw] = useState<string>("L4");
  const [account, setAccount] = useState<string>("");
  const [idleMinutes, setIdleMinutes] = useState<number>(GOOGLE_IDLE_MINUTES_DEFAULT);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    setError(null);
    try {
      const next = await googleComputeApi.state(force);
      setState(next);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(false); }, [load]);

  const onStart = async () => {
    setBusy("start");
    setError(null);
    setNotice(null);
    try {
      const isTpu = (GOOGLE_TPU_ACCELERATORS as readonly string[]).includes(hw);
      const isGpu = (GOOGLE_GPU_ACCELERATORS as readonly string[]).includes(hw);
      const res = await googleComputeApi.start({
        ...(isGpu ? { gpu: hw as (typeof GOOGLE_GPU_ACCELERATORS)[number] } : {}),
        ...(isTpu ? { tpu: hw as (typeof GOOGLE_TPU_ACCELERATORS)[number] } : {}),
        ...(account ? { account } : {}),
        idle_minutes: idleMinutes,
      });
      setNotice(`Started ${res.vm.name} (${hardwareLabel(res.vm.accelerator)}) on ${res.account.label}`);
      await load();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const onStop = async (target: string, label: string) => {
    setBusy(`stop:${target}`);
    setError(null);
    setNotice(null);
    try {
      const res = await googleComputeApi.stop({ target });
      setNotice(`Stopped ${label} (${res.stopped} VM${res.stopped === 1 ? "" : "s"})`);
      await load();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const onAdopt = async (endpoint?: string) => {
    setBusy(`adopt:${endpoint ?? "all"}`);
    setError(null);
    setNotice(null);
    try {
      const res = await googleComputeApi.adopt({ ...(endpoint ? { endpoint } : {}), idle_minutes: idleMinutes });
      setNotice(res.adopted.length ? `Adopted ${res.adopted.length} Colab VM${res.adopted.length === 1 ? "" : "s"} into keep-alive` : "No unmanaged VMs to adopt");
      await load();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const onKeepAlive = async (target: string) => {
    setBusy(`ka:${target}`);
    setError(null);
    try {
      const res = await googleComputeApi.keepAlive({ target });
      setNotice(`Keep-alive sent for ${res.vm.name}`);
      await load();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  if (loading && !state) return null;
  if (!state || state.accounts.length === 0) return null;

  const unmanagedCount = state.vms.filter((v) => !v.managed).length;
  const summary = summarizeGoogleGpus(state);

  return (
    <section className="gcomp-panel" aria-label="Google account compute">
      <header className="gcomp-head">
        <div>
          <h2 className="gcomp-title">Google Account Compute</h2>
          <p className="muted tnum gcomp-sub">
            {formatCcu(state.total_ccu_balance)} across {state.accounts.length} account{state.accounts.length === 1 ? "" : "s"}
            {" · "}
            {state.total_burn_per_hour > 0 ? `${state.total_burn_per_hour.toFixed(2)} CCU/h` : "0 CCU/h idle"}
            {" · "}
            {summary.totalVms > 0
              ? `${summary.headline}${summary.breakdownText ? ` (${summary.breakdownText})` : ""} · ${state.managed_vms} managed`
              : "0 active VMs"}
          </p>
        </div>
        <div className="gcomp-actions">
          {unmanagedCount > 0 && (
            <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => void onAdopt()}>
              Adopt {unmanagedCount} external
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-sm" disabled={loading || busy !== null} onClick={() => void load(true)}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      <div className="gcomp-launch">
        <label className="gcomp-field">
          <span className="muted">Accelerator</span>
          <select value={hw} onChange={(e) => setHw(e.target.value)} disabled={busy !== null}>
            <option value="H100">H100 GPU</option>
            <option value="A100">A100 GPU</option>
            <option value="L4">L4 GPU</option>
            <option value="G4">G4 GPU</option>
            <option value="T4">T4 GPU</option>
            <option value="V6E1">v6e-1 TPU</option>
            <option value="V5E1">v5e-1 TPU</option>
            <option value="NONE">CPU only</option>
          </select>
        </label>
        <label className="gcomp-field">
          <span className="muted">Google account</span>
          <select value={account} onChange={(e) => setAccount(e.target.value)} disabled={busy !== null}>
            <option value="">Auto (highest CCUs + failover)</option>
            {state.accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label} ({a.state === "ok" ? formatCcu(a.ccu_balance ?? 0) : a.state})
              </option>
            ))}
          </select>
        </label>
        <label className="gcomp-field">
          <span className="muted">Idle auto-stop (min)</span>
          <input
            type="number"
            min={0}
            max={1440}
            value={idleMinutes}
            onChange={(e) => setIdleMinutes(Math.max(0, Math.min(1440, Number(e.target.value) || 0)))}
            disabled={busy !== null}
          />
        </label>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} onClick={() => void onStart()}>
          {busy === "start" ? "Starting…" : `Start ${hardwareLabel(hw)} VM`}
        </button>
      </div>

      {error && <div className="acct-note acct-note-bad" role="alert">{error}</div>}
      {notice && <div className="acct-note acct-note-info" role="status">{notice}</div>}

      {state.vms.length > 0 && (
        <ul className="gcomp-vms" aria-label="Active Google Colab VMs">
          {state.vms.map((v) => (
            <li key={v.endpoint} className="gcomp-vm">
              <div className="gcomp-vm-meta">
                <strong className="mono">{v.name}</strong>
                <span className="chip">{hardwareLabel(v.accelerator)}</span>
                <span className={`chip ${v.managed ? "acct-vault-badge" : ""}`}>{v.managed ? "Managed" : "External"}</span>
                {v.managed && v.keep_alive_ok !== null && (
                  <span className={`google-gpu-ka tnum ${v.keep_alive_ok === false ? "is-warn" : ""}`}>
                    {v.keep_alive_ok ? "keep-alive ok" : "keep-alive warn"}
                  </span>
                )}
                <span className="muted tnum">
                  {v.account_label}
                  {v.started_at !== null ? ` · up ${ago(v.started_at, now)}` : ""}
                  {" · "}
                  <span className="mono">{v.endpoint}</span>
                </span>
              </div>
              <div className="gcomp-vm-btns">
                {!v.managed ? (
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void onAdopt(v.endpoint)}>
                    Adopt
                  </button>
                ) : (
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void onKeepAlive(v.endpoint)}>
                    Keep alive
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void onStop(v.endpoint, v.name)}>
                  Stop
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
