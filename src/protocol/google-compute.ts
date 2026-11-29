// Google account bundled compute (Google Colab CCUs & GPU/TPU VMs).
// Pure schemas + display helpers (no node deps so the dashboard bundle can import directly).
import { z } from "zod";
import { AccountId, GoogleAccelerator, type AccountCompute } from "./accounts.ts";

export const GOOGLE_GPU_ACCELERATORS = ["H100", "A100", "L4", "G4", "T4"] as const;
export const GOOGLE_TPU_ACCELERATORS = ["V6E1", "V5E1"] as const;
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
