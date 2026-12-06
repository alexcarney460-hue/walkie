// Fleet-wide Kaggle free weekly GPU/TPU quota summary per account.
// Pure helpers (zero Node imports so both the CLI and web dashboard import directly).
import type { AccountView, CloudAccelerator } from "./accounts.ts";
import { displayState, knownLeftPct, mainWindows, type DisplayState } from "./accounts-format.ts";
import { mergeFleetAccounts } from "./fleet.ts";

export interface KaggleQuotaAccountSummary {
  id: string;
  key: string;
  label: string;
  owners: string[];
  host: string | null;
  online: boolean;
  self: boolean;
  state: DisplayState;
  gpuUsedH: number;
  gpuLimitH: number;
  gpuLeftH: number;
  gpuLeftPct: number | null;
  tpuUsedH: number;
  tpuLimitH: number;
  tpuLeftH: number;
  tpuLeftPct: number | null;
  activeJobs: number;
  accelerators: CloudAccelerator[];
  resetsAt: number | null;
  updatedAt: number | null;
}

export interface FleetKaggleSummary {
  accounts: KaggleQuotaAccountSummary[];
  accountCount: number;
  liveAccounts: number;
  totalGpuUsedH: number;
  totalGpuLimitH: number;
  totalGpuLeftH: number;
  totalTpuUsedH: number;
  totalTpuLimitH: number;
  totalTpuLeftH: number;
  totalActiveJobs: number;
  nextResetAt: number | null;
  headline: string;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Compact hours formatting: 0 → "0", 30 → "30", 28.5 → "28.5". */
export function formatKaggleHours(h: number): string {
  if (!Number.isFinite(h) || h <= 0) return "0";
  const r = round1(h);
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/**
 * Summarizes Kaggle free weekly GPU/TPU usage across every Kaggle account visible in the team's fleet accounts
 * snapshot (local + remote peers). Deduplicates merged accounts, computes per-account used/left/limit hours and
 * percentages, and aggregates fleet-wide remaining free hours.
 */
export function summarizeFleetKaggleQuota(
  accounts: readonly AccountView[] | null | undefined,
  now = Date.now(),
): FleetKaggleSummary {
  const merged = accounts?.length ? mergeFleetAccounts(accounts, now) : [];
  const kaggleAccounts = merged.filter((a) => a.provider === "kaggle");

  const rows: KaggleQuotaAccountSummary[] = [];
  let liveAccounts = 0;
  let totalGpuUsedH = 0;
  let totalGpuLimitH = 0;
  let totalGpuLeftH = 0;
  let totalTpuUsedH = 0;
  let totalTpuLimitH = 0;
  let totalTpuLeftH = 0;
  let totalActiveJobs = 0;
  let nextResetAt: number | null = null;

  for (const a of kaggleAccounts) {
    const state = displayState(a.usage, now);
    const ws = mainWindows(a.usage);
    const tpuWin = ws.model.find((w) => w.scope === "TPU");
    const cu = a.cloud_usage;

    const gpuLimitH = cu?.gpu_limit_h ?? 0;
    const gpuUsedH = cu?.gpu_used_h ?? 0;
    const gpuLeftH = gpuLimitH > 0 ? round2(Math.max(0, gpuLimitH - gpuUsedH)) : 0;
    const gpuLeftPct = ws.weekly
      ? knownLeftPct(a.usage, ws.weekly, now)
      : gpuLimitH > 0 && (state === "ok" || state === "exhausted")
        ? Math.max(0, Math.min(100, Math.round((gpuLeftH / gpuLimitH) * 100)))
        : null;

    const tpuLimitH = cu?.tpu_limit_h ?? 0;
    const tpuUsedH = cu?.tpu_used_h ?? 0;
    const tpuLeftH = tpuLimitH > 0 ? round2(Math.max(0, tpuLimitH - tpuUsedH)) : 0;
    const tpuLeftPct = tpuWin
      ? knownLeftPct(a.usage, tpuWin, now)
      : tpuLimitH > 0 && (state === "ok" || state === "exhausted")
        ? Math.max(0, Math.min(100, Math.round((tpuLeftH / tpuLimitH) * 100)))
        : null;

    const activeJobs = state === "ok" || state === "exhausted" ? (cu?.active_jobs ?? 0) : 0;
    const accelerators = state === "ok" || state === "exhausted" ? (cu?.accelerators ?? []) : [];
    const resetsAt = ws.weekly?.resets_at ?? tpuWin?.resets_at ?? a.clock?.find((c) => c.kind === "weekly")?.resets_at ?? null;
    const host = a.usage_host ?? a.machines[0]?.hostname ?? null;
    const online = a.machines.some((m) => m.online);
    const self = a.machines.some((m) => m.self);

    const countable = (state === "ok" || state === "exhausted") && (gpuLimitH > 0 || tpuLimitH > 0);
    if (countable) {
      liveAccounts++;
      totalGpuUsedH += gpuUsedH;
      totalGpuLimitH += gpuLimitH;
      totalGpuLeftH += gpuLeftH;
      totalTpuUsedH += tpuUsedH;
      totalTpuLimitH += tpuLimitH;
      totalTpuLeftH += tpuLeftH;
      totalActiveJobs += activeJobs;
    }
    if (resetsAt !== null && resetsAt > now && (nextResetAt === null || resetsAt < nextResetAt)) {
      nextResetAt = resetsAt;
    }

    rows.push({
      id: a.id,
      key: a.key,
      label: a.label,
      owners: [...a.owners],
      host,
      online,
      self,
      state,
      gpuUsedH: round2(gpuUsedH),
      gpuLimitH: round2(gpuLimitH),
      gpuLeftH,
      gpuLeftPct,
      tpuUsedH: round2(tpuUsedH),
      tpuLimitH: round2(tpuLimitH),
      tpuLeftH,
      tpuLeftPct,
      activeJobs,
      accelerators: [...accelerators],
      resetsAt,
      updatedAt: a.usage?.at ?? null,
    });
  }

  rows.sort((a, b) =>
    (b.activeJobs - a.activeJobs)
    || (b.gpuLeftH - a.gpuLeftH)
    || a.label.localeCompare(b.label));

  totalGpuUsedH = round2(totalGpuUsedH);
  totalGpuLimitH = round2(totalGpuLimitH);
  totalGpuLeftH = round2(totalGpuLeftH);
  totalTpuUsedH = round2(totalTpuUsedH);
  totalTpuLimitH = round2(totalTpuLimitH);
  totalTpuLeftH = round2(totalTpuLeftH);

  const parts: string[] = [];
  if (totalGpuLimitH > 0) parts.push(`${formatKaggleHours(totalGpuLeftH)}/${formatKaggleHours(totalGpuLimitH)}h GPU left`);
  if (totalTpuLimitH > 0) parts.push(`${formatKaggleHours(totalTpuLeftH)}/${formatKaggleHours(totalTpuLimitH)}h TPU left`);
  if (totalActiveJobs > 0) parts.push(`${totalActiveJobs} active`);
  const headline = parts.join(" · ") || `${rows.length} account${rows.length === 1 ? "" : "s"}`;

  return {
    accounts: rows,
    accountCount: rows.length,
    liveAccounts,
    totalGpuUsedH,
    totalGpuLimitH,
    totalGpuLeftH,
    totalTpuUsedH,
    totalTpuLimitH,
    totalTpuLeftH,
    totalActiveJobs,
    nextResetAt,
    headline,
  };
}
