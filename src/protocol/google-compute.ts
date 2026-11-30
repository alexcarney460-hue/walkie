// Google account bundled compute (Google Colab CCUs & GPU/TPU VMs).
// Pure schemas + display helpers (no node deps so the dashboard bundle can import directly).
import { z } from "zod";
import { AccountId, GoogleAccelerator, type AccountCompute } from "./accounts.ts";

export const GOOGLE_GPU_ACCELERATORS = ["H100", "A100", "L4", "G4", "T4"] as const;
export const GOOGLE_TPU_ACCELERATORS = ["V6E1", "V5E1"] as const;
export const GOOGLE_ACCELERATOR_ORDER = ["H100", "A100", "G4", "L4", "T4", "V6E1", "V5E1", "NONE"] as const;
export const GOOGLE_IDLE_MINUTES_DEFAULT = 60;
export const GOOGLE_IDLE_MINUTES_MIN = 0; // 0 = disable idle auto-stop
export const GOOGLE_IDLE_MINUTES_MAX = 1440; // 24 h

export const GoogleVmVariant = z.enum(["DEFAULT", "GPU", "TPU"]);
export type GoogleVmVariant = z.infer<typeof GoogleVmVariant>;

export const GoogleVmShape = z.enum(["STANDARD", "HIGH_RAM"]);
export type GoogleVmShape = z.infer<typeof GoogleVmShape>;

export const GoogleVmName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
export const GoogleVmEndpoint = z.string().regex(/^[a-zA-Z0-9._-]{4,128}$/);

/** One Google account's live Colab compute status. Never includes OAuth or proxy tokens. */
export const GoogleComputeAccountView = z.object({
  id: AccountId,
  label: z.string().max(48),
  plan: z.string().max(24).nullable(),
  source: z.enum(["local", "vault"]),
  state: z.enum(["ok", "relogin", "unknown"]),
  ccu_balance: z.number().min(0).nullable(),
  burn_per_hour: z.number().min(0).nullable(),
  hours_left: z.number().min(0).nullable(),
  assignments_count: z.number().int().min(0),
  eligible_gpus: z.array(GoogleAccelerator),
  eligible_tpus: z.array(GoogleAccelerator),
  checked_at: z.number().int().nonnegative(),
  error: z.string().max(240).nullable(),
});
export type GoogleComputeAccountView = z.infer<typeof GoogleComputeAccountView>;

/** One live Colab VM assignment across any tracked Google account. Never includes proxy tokens. */
export const GoogleComputeVmView = z.object({
  /** Stable local id for managed VMs (or endpoint for external ones). */
  id: z.string().max(128),
  /** Friendly name (managed name, colab-cli session name, or endpoint). */
  name: z.string().max(128),
  account_id: AccountId,
  account_label: z.string().max(48),
  endpoint: GoogleVmEndpoint,
  accelerator: GoogleAccelerator,
  variant: GoogleVmVariant,
  machine_shape: GoogleVmShape,
  /** True when Sqwakie manages its keep-alive + idle auto-stop timer. */
  managed: z.boolean(),
  state: z.enum(["running", "stopping"]),
  started_at: z.number().int().nonnegative().nullable(),
  last_activity_at: z.number().int().nonnegative().nullable(),
  /** Idle minutes before Sqwakie auto-stops a managed VM (0 = disabled; null = external/unmanaged). */
  idle_minutes: z.number().int().min(0).max(GOOGLE_IDLE_MINUTES_MAX).nullable(),
  keep_alive_ok: z.boolean().nullable(),
  last_keep_alive_at: z.number().int().nonnegative().nullable(),
  last_error: z.string().max(240).nullable(),
  colab_cli_session: z.string().max(64).nullable(),
});
export type GoogleComputeVmView = z.infer<typeof GoogleComputeVmView>;

/** GET /v1/compute/google/state response. */
export const GoogleComputeState = z.object({
  at: z.number().int().nonnegative(),
  accounts: z.array(GoogleComputeAccountView),
  vms: z.array(GoogleComputeVmView),
  total_ccu_balance: z.number().min(0),
  total_burn_per_hour: z.number().min(0),
  active_vms: z.number().int().min(0),
  managed_vms: z.number().int().min(0),
});
export type GoogleComputeState = z.infer<typeof GoogleComputeState>;

/** POST /v1/compute/google/start */
export const GoogleVmStartReq = z.object({
  name: GoogleVmName.optional(),
  gpu: z.enum(GOOGLE_GPU_ACCELERATORS).optional(),
  tpu: z.enum(GOOGLE_TPU_ACCELERATORS).optional(),
  /** Account id (24-hex), prefix, or masked label; omitted = auto-select highest-CCU eligible account with failover. */
  account: z.string().min(1).max(64).optional(),
  idle_minutes: z.number().int().min(GOOGLE_IDLE_MINUTES_MIN).max(GOOGLE_IDLE_MINUTES_MAX).optional(),
  sync_colab_cli: z.boolean().optional(),
}).strict();
export type GoogleVmStartReq = z.infer<typeof GoogleVmStartReq>;

export interface GoogleVmStartRes {
  vm: GoogleComputeVmView;
  account: GoogleComputeAccountView;
  failovers: Array<{ account_id: string; account_label: string; reason: string }>;
}

/** POST /v1/compute/google/stop */
export const GoogleVmStopReq = z.object({
  target: z.string().min(1).max(128),
  account: z.string().min(1).max(64).optional(),
  include_external: z.boolean().optional(),
}).strict();
export type GoogleVmStopReq = z.infer<typeof GoogleVmStopReq>;

export interface GoogleVmStopRes {
  stopped: number;
  endpoints: string[];
  skipped_external: number;
}

/** POST /v1/compute/google/adopt */
export const GoogleVmAdoptReq = z.object({
  endpoint: GoogleVmEndpoint.optional(),
  name: GoogleVmName.optional(),
  account: z.string().min(1).max(64).optional(),
  idle_minutes: z.number().int().min(GOOGLE_IDLE_MINUTES_MIN).max(GOOGLE_IDLE_MINUTES_MAX).optional(),
  sync_colab_cli: z.boolean().optional(),
}).strict();
export type GoogleVmAdoptReq = z.infer<typeof GoogleVmAdoptReq>;

export interface GoogleVmAdoptRes {
  adopted: GoogleComputeVmView[];
  synced_colab_cli: boolean;
}

/** POST /v1/compute/google/keepalive */
export const GoogleVmKeepAliveReq = z.object({
  target: z.string().min(1).max(128),
  account: z.string().min(1).max(64).optional(),
  idle_minutes: z.number().int().min(GOOGLE_IDLE_MINUTES_MIN).max(GOOGLE_IDLE_MINUTES_MAX).optional(),
}).strict();
export type GoogleVmKeepAliveReq = z.infer<typeof GoogleVmKeepAliveReq>;

export interface GoogleVmKeepAliveRes {
  ok: boolean;
  vm: GoogleComputeVmView;
}

/** POST /v1/compute/google/exec */
export const GoogleVmExecReq = z.object({
  target: z.string().min(1).max(128),
  code: z.string().min(1).max(65_536),
  account: z.string().min(1).max(64).optional(),
  timeout_s: z.number().int().min(5).max(600).optional(),
}).strict();
export type GoogleVmExecReq = z.infer<typeof GoogleVmExecReq>;

export interface GoogleVmExecRes {
  ok: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  endpoint: string;
  account_id: string;
}

/** Formats a CCU number cleanly: "2,491.4 CCUs" or "0 CCUs". */
export function formatCcu(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 CCUs";
  const rounded = n >= 100 ? n.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${rounded} CCUs`;
}

/** Formats an accelerator code for people ("NONE" -> "CPU"). */
export function hardwareLabel(acc: string): string {
  return acc === "NONE" ? "CPU" : acc;
}

/** Single-line summary of an AccountCompute block for CLI, tooltips, and dashboard tiles. */
export function computeSummaryLine(c: AccountCompute | null | undefined): string {
  if (!c) return "";
  const parts: string[] = [formatCcu(c.ccu_balance)];
  if (c.burn_per_hour > 0) {
    const hrs = c.ccu_balance / c.burn_per_hour;
    parts.push(`${c.burn_per_hour.toFixed(2)} CCU/h (${hrs >= 10 ? Math.floor(hrs) : hrs.toFixed(1)}h left)`);
  } else {
    parts.push("0 CCU/h idle");
  }
  if (c.active_vms > 0) {
    const accs = c.active_accelerators?.length ? ` (${c.active_accelerators.map(hardwareLabel).join(", ")})` : "";
    parts.push(`${c.active_vms} VM${c.active_vms === 1 ? "" : "s"}${accs}`);
  } else {
    parts.push("0 active VMs");
  }
  const accel = [...c.eligible_gpus, ...c.eligible_tpus].filter((a) => a !== "NONE");
  if (accel.length) parts.push(`eligible: ${accel.join("/")}`);
  return parts.join(" · ");
}

/** Normalize user-entered GPU/TPU flag value to canonical GoogleAccelerator. */
export function normalizeGoogleGpu(raw: string): (typeof GOOGLE_GPU_ACCELERATORS)[number] | null {
  const up = raw.trim().toUpperCase();
  return (GOOGLE_GPU_ACCELERATORS as readonly string[]).includes(up) ? up as (typeof GOOGLE_GPU_ACCELERATORS)[number] : null;
}

export function normalizeGoogleTpu(raw: string): (typeof GOOGLE_TPU_ACCELERATORS)[number] | null {
  const up = raw.trim().toUpperCase();
  return (GOOGLE_TPU_ACCELERATORS as readonly string[]).includes(up) ? up as (typeof GOOGLE_TPU_ACCELERATORS)[number] : null;
}

export function isGoogleGpu(acc: string): boolean {
  return (GOOGLE_GPU_ACCELERATORS as readonly string[]).includes(acc.toUpperCase());
}

export function isGoogleTpu(acc: string): boolean {
  return (GOOGLE_TPU_ACCELERATORS as readonly string[]).includes(acc.toUpperCase());
}

export interface GoogleAcceleratorCount {
  accelerator: string;
  count: number;
  kind: "gpu" | "tpu" | "cpu";
}

export interface RemoteGoogleComputeAccount {
  id: string;
  label: string;
  host: string | null;
  activeVms: number;
  burnPerHour: number;
  ccuBalance: number;
  accelerators: GoogleAcceleratorCount[];
  breakdownText: string;
}

export interface EngagedGoogleSummary {
  /** Engaged Google GPUs (H100, A100, G4, L4, T4). */
  gpuCount: number;
  /** Engaged Google TPUs (V6E1, V5E1). */
  tpuCount: number;
  /** Engaged Google GPUs + TPUs (excludes CPU-only VMs). */
  acceleratorCount: number;
  /** Total active Google Colab VMs (including CPU-only VMs). */
  totalVms: number;
  managedVms: number;
  totalBurnPerHour: number;
  totalCcuBalance: number;
  hoursLeft: number | null;
  breakdown: GoogleAcceleratorCount[];
  /** Formatted accelerator breakdown, e.g. "1× G4 · 2× L4". */
  breakdownText: string;
  /** Plain-English headline, e.g. "3 Google GPUs engaged". */
  headline: string;
  /** Detailed local VMs managed or discovered on this machine. */
  localVms: GoogleComputeVmView[];
  /** Active Google compute reported by remote peers via fleet accounts snapshot (deduplicated against local accounts). */
  remoteAccounts: RemoteGoogleComputeAccount[];
}

export function countAccelerators(accelerators: readonly string[]): GoogleAcceleratorCount[] {
  const counts = new Map<string, number>();
  for (const raw of accelerators) {
    const acc = raw ? raw.toUpperCase() : "NONE";
    counts.set(acc, (counts.get(acc) ?? 0) + 1);
  }
  const rank = (a: string): number => {
    const idx = (GOOGLE_ACCELERATOR_ORDER as readonly string[]).indexOf(a);
    return idx >= 0 ? idx : 99;
  };
  return [...counts.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([accelerator, count]) => ({
      accelerator,
      count,
      kind: isGoogleGpu(accelerator) ? "gpu" : isGoogleTpu(accelerator) ? "tpu" : "cpu",
    }));
}

export function formatAcceleratorBreakdown(counts: readonly GoogleAcceleratorCount[], sep = " · "): string {
  return counts.map((c) => `${c.count}× ${hardwareLabel(c.accelerator)}`).join(sep);
}

function buildEngagedHeadline(gpuCount: number, tpuCount: number, totalVms: number): string {
  if (gpuCount > 0 && tpuCount > 0) {
    return `${gpuCount} Google GPU${gpuCount === 1 ? "" : "s"} + ${tpuCount} TPU${tpuCount === 1 ? "" : "s"} engaged`;
  }
  if (gpuCount > 0) return `${gpuCount} Google GPU${gpuCount === 1 ? "" : "s"} engaged`;
  if (tpuCount > 0) return `${tpuCount} Google TPU${tpuCount === 1 ? "" : "s"} engaged`;
  if (totalVms > 0) return `${totalVms} Google Colab VM${totalVms === 1 ? "" : "s"} active`;
  return "0 Google GPUs engaged";
}

export interface FleetGoogleAccountLike {
  id: string;
  provider: string;
  label?: string;
  usage_host?: string | null;
  compute?: AccountCompute | null;
}

/**
 * Summarizes engaged Google GPUs / TPUs / VMs across local `/v1/compute/google/state`
 * plus any additional Google accounts replicated from peers via `accounts`.
 */
export function summarizeFleetGoogleGpus(
  local: GoogleComputeState | null | undefined,
  fleetAccounts?: readonly FleetGoogleAccountLike[] | null,
): EngagedGoogleSummary {
  const localVms = local?.vms ?? [];
  const localAccountIds = new Set((local?.accounts ?? []).map((a) => a.id));
  const allAccelerators: string[] = localVms.map((v) => v.accelerator);

  let totalVms = localVms.length;
  const managedVms = localVms.filter((v) => v.managed).length;
  let totalBurn = local?.total_burn_per_hour ?? 0;
  let totalCcu = local?.total_ccu_balance ?? 0;

  const remoteAccounts: RemoteGoogleComputeAccount[] = [];
  const seenRemote = new Set<string>();
  for (const a of fleetAccounts ?? []) {
    if (a.provider !== "google" || localAccountIds.has(a.id) || seenRemote.has(a.id)) continue;
    seenRemote.add(a.id);
    const comp = a.compute;
    if (!comp) continue;
    totalCcu += comp.ccu_balance;
    totalBurn += comp.burn_per_hour;
    if (comp.active_vms <= 0) continue;
    totalVms += comp.active_vms;
    const accList = comp.active_accelerators && comp.active_accelerators.length > 0
      ? comp.active_accelerators
      : Array.from({ length: comp.active_vms }, () => "NONE");
    allAccelerators.push(...accList);
    const accCounts = countAccelerators(accList);
    remoteAccounts.push({
      id: a.id,
      label: a.label ?? "Google account",
      host: a.usage_host ?? null,
      activeVms: comp.active_vms,
      burnPerHour: Number(comp.burn_per_hour.toFixed(2)),
      ccuBalance: Number(comp.ccu_balance.toFixed(2)),
      accelerators: accCounts,
      breakdownText: formatAcceleratorBreakdown(accCounts),
    });
  }

  const breakdown = countAccelerators(allAccelerators);
  const gpuCount = breakdown.filter((b) => b.kind === "gpu").reduce((n, b) => n + b.count, 0);
  const tpuCount = breakdown.filter((b) => b.kind === "tpu").reduce((n, b) => n + b.count, 0);
  const acceleratorCount = gpuCount + tpuCount;
  const roundedBurn = Number(totalBurn.toFixed(2));
  const roundedCcu = Number(totalCcu.toFixed(2));
  const hoursLeft = roundedBurn > 0 ? Number((roundedCcu / roundedBurn).toFixed(1)) : null;

  return {
    gpuCount,
    tpuCount,
    acceleratorCount,
    totalVms,
    managedVms,
    totalBurnPerHour: roundedBurn,
    totalCcuBalance: roundedCcu,
    hoursLeft,
    breakdown,
    breakdownText: formatAcceleratorBreakdown(breakdown),
    headline: buildEngagedHeadline(gpuCount, tpuCount, totalVms),
    localVms,
    remoteAccounts,
  };
}

/** Convenience wrapper when only local GoogleComputeState is available. */
export function summarizeGoogleGpus(state: GoogleComputeState | null | undefined): EngagedGoogleSummary {
  return summarizeFleetGoogleGpus(state, undefined);
}
