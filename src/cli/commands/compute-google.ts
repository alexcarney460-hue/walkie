// walkie compute google — inspect and manage compute bundled with Google accounts (Colab CCUs & GPU/TPU VMs).
//   status|list            show every Google account's CCUs, burn rate, eligible GPUs/TPUs, and live VMs
//   start [--gpu|--tpu]    launch a Colab VM on the highest-CCU eligible Google account (with automatic failover)
//   stop <vm|all>          stop a Colab VM (or all Sqwakie-managed VMs; --include-external for external ones)
//   adopt [endpoint]       adopt live server-side VMs (including orphaned VMs after idle kernel cull) into keep-alive
//   keepalive <vm>         ping keep-alive and reset idle auto-stop clock
//   exec <vm> --code|--file  run Python code on any local or vaulted Google account's Colab VM
import { existsSync, readFileSync, statSync } from "node:fs";
import { requireAdmin } from "../admin-gate.ts";
import { bool, int, need, str, UsageError } from "../args.ts";
import { EXIT, readStdin, type Ctx } from "../context.ts";
import { ago, c, pad, safeTerm } from "../format.ts";
import {
  formatCcu,
  GOOGLE_GPU_ACCELERATORS,
  GOOGLE_IDLE_MINUTES_DEFAULT,
  GOOGLE_IDLE_MINUTES_MAX,
  GOOGLE_IDLE_MINUTES_MIN,
  GOOGLE_TPU_ACCELERATORS,
  hardwareLabel,
  normalizeGoogleGpu,
  normalizeGoogleTpu,
  type GoogleComputeAccountView,
  type GoogleComputeState,
  type GoogleComputeVmView,
} from "../../protocol/google-compute.ts";

const USAGE = "walkie compute google status | list | start [--gpu H100|A100|L4|G4|T4 | --tpu v6e1|v5e1] [--name n] [--account id|label] [--idle min] [--sync-colab-cli] [--yes] | stop <name|endpoint|all> [--account id|label] [--include-external] [--yes] | adopt [endpoint] [--name n] [--account id|label] [--idle min] [--sync-colab-cli] | keepalive <name|endpoint> [--idle min] | exec <name|endpoint> (--code '...' | --file x.py | -) [--timeout s]";

function accountLine(a: GoogleComputeAccountView): string {
  const src = a.source === "vault" ? "vault" : "local";
  const badge = a.state === "ok" ? c.green("ok") : a.state === "relogin" ? c.red("needs re-login") : c.yellow("unknown");
  const head = `${c.bold(safeTerm(a.label))}${a.plan ? c.dim(` · ${safeTerm(a.plan)}`) : ""} ${c.dim(`[${a.id.slice(0, 8)} · ${src}]`)} ${badge}`;
  if (a.state !== "ok") {
    return `${head}\n  ${c.dim(safeTerm(a.error ?? "unavailable"))}`;
  }
  const ccu = formatCcu(a.ccu_balance ?? 0);
  const burn = (a.burn_per_hour ?? 0) > 0
    ? `${(a.burn_per_hour ?? 0).toFixed(2)} CCU/h${a.hours_left !== null ? ` (~${a.hours_left >= 10 ? Math.floor(a.hours_left) : a.hours_left.toFixed(1)}h left)` : ""}`
    : "0 CCU/h idle";
  const gpus = a.eligible_gpus.length ? `GPUs: ${a.eligible_gpus.join(", ")}` : "";
  const tpus = a.eligible_tpus.length ? `TPUs: ${a.eligible_tpus.join(", ")}` : "";
  const hw = [gpus, tpus].filter(Boolean).join(" · ");
  return `${head}\n  ${c.green(ccu)} · ${burn} · ${a.assignments_count} active VM${a.assignments_count === 1 ? "" : "s"}${hw ? `\n  ${c.dim(hw)}` : ""}`;
}

function vmLine(v: GoogleComputeVmView, now = Date.now()): string {
  const hw = hardwareLabel(v.accelerator);
  const ownerTag = v.managed ? c.green("managed") : c.dim("external");
  const idle = v.managed && v.idle_minutes !== null
    ? (v.idle_minutes === 0 ? "idle stop off" : `idle stop ${v.idle_minutes}m`)
    : "unmanaged keep-alive";
  const ka = v.managed
    ? (v.keep_alive_ok === true ? c.green("keep-alive ok") : v.keep_alive_ok === false ? c.yellow("keep-alive warn") : c.dim("keep-alive pending"))
    : "";
  const since = v.started_at ? ` · started ${ago(v.started_at, now)}` : "";
  const err = v.last_error ? `\n  ${c.yellow(safeTerm(v.last_error))}` : "";
  return `${c.bold(pad(safeTerm(v.name), 20))} ${pad(hw, 6)} ${ownerTag}  ${c.dim(`${safeTerm(v.account_label)} · ${safeTerm(v.endpoint)}`)}`
    + `\n  ${c.dim(`${idle}${ka ? ` · ${ka}` : ""}${since}`)}${err}`;
}

export function renderGoogleComputeState(s: GoogleComputeState, now = Date.now()): string {
  if (!s.accounts.length) {
    return `No Google accounts with Colab credentials found on this machine.\n${c.dim("Add one with: walkie accounts add google --login  (or import ~/.config/colab-cli/token.json with: walkie accounts add google)")}`;
  }
  const lines: string[] = [];
  const totalBurn = s.total_burn_per_hour > 0 ? `${s.total_burn_per_hour.toFixed(2)} CCU/h` : "0 CCU/h idle";
  lines.push(`${c.bold("Google Account Compute")}  ${c.green(formatCcu(s.total_ccu_balance))} total · ${totalBurn} · ${s.active_vms} active VM${s.active_vms === 1 ? "" : "s"} (${s.managed_vms} managed)`);
  lines.push("");
  lines.push(c.bold("Accounts"));
  for (const a of s.accounts) lines.push(accountLine(a));
  lines.push("");
  lines.push(c.bold("Active Colab VMs"));
  if (!s.vms.length) {
    lines.push(c.dim("  none running — start one: walkie compute google start --gpu L4"));
  } else {
    for (const v of s.vms) lines.push(vmLine(v, now));
  }
  return lines.join("\n");
}

/** Compact one-section summary embedded in `walkie compute list`. */
export function renderGoogleComputeSummary(s: GoogleComputeState): string {
  if (!s.accounts.length) return "";
  const burn = s.total_burn_per_hour > 0 ? `${s.total_burn_per_hour.toFixed(2)} CCU/h` : "0 CCU/h idle";
  const head = `${c.bold("Google account compute")}  ${c.green(formatCcu(s.total_ccu_balance))} across ${s.accounts.length} account${s.accounts.length === 1 ? "" : "s"} · ${burn} · ${s.active_vms} active VM${s.active_vms === 1 ? "" : "s"}`;
  const vmLines = s.vms.map((v) => `  ${c.bold(safeTerm(v.name))}  ${hardwareLabel(v.accelerator).padEnd(5)} ${v.managed ? c.green("managed") : c.dim("external")}  ${c.dim(`${safeTerm(v.account_label)} · ${safeTerm(v.endpoint)}`)}`);
  return [head, ...vmLines, c.dim("  Manage: walkie compute google status | start --gpu L4 | stop <name|all> | adopt")].join("\n");
}

export async function computeGoogle(ctx: Ctx): Promise<number> {
  // pos[0] === "google", pos[1] is subcommand
  const sub = ctx.args.pos[1] ?? "status";
  const print = (v: unknown, text: string) => ctx.out(ctx.json ? JSON.stringify(v) : text);

  switch (sub) {
    case "status":
    case "list":
    case "accounts": {
      const s = await ctx.client().googleComputeState({ refresh: true });
      print(s, renderGoogleComputeState(s));
      return EXIT.ok;
    }

    case "start":
    case "new": {
      const gpuRaw = str(ctx.args, "gpu");
      const tpuRaw = str(ctx.args, "tpu");
      if (gpuRaw && tpuRaw) throw new UsageError("pass either --gpu or --tpu, not both");
      const gpu = gpuRaw ? normalizeGoogleGpu(gpuRaw) : undefined;
      if (gpuRaw && !gpu) throw new UsageError(`unknown --gpu "${gpuRaw}" (supported: ${GOOGLE_GPU_ACCELERATORS.join(", ")})`);
      const tpu = tpuRaw ? normalizeGoogleTpu(tpuRaw) : undefined;
      if (tpuRaw && !tpu) throw new UsageError(`unknown --tpu "${tpuRaw}" (supported: ${GOOGLE_TPU_ACCELERATORS.join(", ")})`);
      const idle = int(ctx.args, "idle");
      if (idle !== undefined && (idle < GOOGLE_IDLE_MINUTES_MIN || idle > GOOGLE_IDLE_MINUTES_MAX)) {
        throw new UsageError(`--idle must be ${GOOGLE_IDLE_MINUTES_MIN}–${GOOGLE_IDLE_MINUTES_MAX} minutes (0 disables idle auto-stop)`);
      }
      const name = str(ctx.args, "name") ?? str(ctx.args, "session");
      const account = str(ctx.args, "account");
      const syncColab = bool(ctx.args, "sync-colab-cli");
      const hw = tpu ? `TPU ${tpu}` : gpu ? `GPU ${gpu}` : "CPU";
      const idleDesc = (idle ?? GOOGLE_IDLE_MINUTES_DEFAULT) === 0 ? "idle stop off" : `idle stop ${idle ?? GOOGLE_IDLE_MINUTES_DEFAULT}m`;
      const client = await requireAdmin(ctx, `start a Google Colab ${hw} VM${account ? ` on ${account}` : " (auto-pick highest-CCU Google account)"} (${idleDesc})`, "yes");
      const res = await client.googleComputeStart({
        ...(name ? { name } : {}),
        ...(gpu ? { gpu } : {}),
        ...(tpu ? { tpu } : {}),
        ...(account ? { account } : {}),
        ...(idle !== undefined ? { idle_minutes: idle } : {}),
        ...(syncColab ? { sync_colab_cli: true } : {}),
      });
      const fo = res.failovers.length
        ? `\n${c.dim(`failed over past: ${res.failovers.map((f) => `${safeTerm(f.account_label)} (${f.reason})`).join(", ")}`)}`
        : "";
      print(
        res,
        `${c.green("started")} ${c.bold(safeTerm(res.vm.name))} (${hardwareLabel(res.vm.accelerator)}) on ${safeTerm(res.account.label)} · endpoint ${safeTerm(res.vm.endpoint)}\n`
        + c.dim(`balance ${formatCcu(res.account.ccu_balance ?? 0)} · idle auto-stop ${res.vm.idle_minutes === 0 ? "off" : `${res.vm.idle_minutes}m`} · stop: walkie compute google stop ${res.vm.name}`)
        + fo,
      );
      return EXIT.ok;
    }

    case "stop": {
      const target = need(ctx.args, 2, "VM name, endpoint, or 'all'");
      const account = str(ctx.args, "account");
      const includeExternal = bool(ctx.args, "include-external");
      const desc = target === "all"
        ? `stop ${includeExternal ? "ALL (including external)" : "all Sqwakie-managed"} Google Colab VMs${account ? ` on ${account}` : ""}`
        : `stop Google Colab VM ${target}`;
      const client = await requireAdmin(ctx, desc, "yes");
      const res = await client.googleComputeStop({
        target,
        ...(account ? { account } : {}),
        ...(includeExternal ? { include_external: true } : {}),
      });
      const skippedNote = res.skipped_external > 0
        ? ` (${res.skipped_external} external VM${res.skipped_external === 1 ? "" : "s"} left running; pass --include-external to stop them too)`
        : "";
      print(res, `${c.green("stopped")} ${res.stopped} Google Colab VM${res.stopped === 1 ? "" : "s"}${res.endpoints.length ? `: ${res.endpoints.join(", ")}` : ""}${skippedNote}`);
      return EXIT.ok;
    }

    case "adopt": {
      const endpoint = ctx.args.pos[2];
      const name = str(ctx.args, "name") ?? str(ctx.args, "session");
      const account = str(ctx.args, "account");
      const idle = int(ctx.args, "idle");
      if (idle !== undefined && (idle < GOOGLE_IDLE_MINUTES_MIN || idle > GOOGLE_IDLE_MINUTES_MAX)) {
        throw new UsageError(`--idle must be ${GOOGLE_IDLE_MINUTES_MIN}–${GOOGLE_IDLE_MINUTES_MAX} minutes`);
      }
      const syncColab = bool(ctx.args, "sync-colab-cli");
      const client = await requireAdmin(ctx, endpoint ? `adopt Google Colab VM ${endpoint} into Sqwakie keep-alive` : "adopt live Google Colab VMs into Sqwakie keep-alive", "yes");
      const res = await client.googleComputeAdopt({
        ...(endpoint ? { endpoint } : {}),
        ...(name ? { name } : {}),
        ...(account ? { account } : {}),
        ...(idle !== undefined ? { idle_minutes: idle } : {}),
        ...(syncColab ? { sync_colab_cli: true } : {}),
      });
      if (!res.adopted.length) {
        print(res, c.dim("no unmanaged running Google Colab VMs found to adopt"));
        return EXIT.ok;
      }
      const lines = res.adopted.map((v) => `  ${c.green("adopted")} ${c.bold(safeTerm(v.name))} (${hardwareLabel(v.accelerator)}) · ${safeTerm(v.endpoint)} on ${safeTerm(v.account_label)}`);
      if (res.synced_colab_cli) lines.push(c.dim("  repaired ~/.config/colab-cli/sessions.json with fresh proxy tokens"));
      print(res, lines.join("\n"));
      return EXIT.ok;
    }

    case "keepalive":
    case "touch": {
      const target = need(ctx.args, 2, "VM name or endpoint");
      const account = str(ctx.args, "account");
      const idle = int(ctx.args, "idle");
      if (idle !== undefined && (idle < GOOGLE_IDLE_MINUTES_MIN || idle > GOOGLE_IDLE_MINUTES_MAX)) {
        throw new UsageError(`--idle must be ${GOOGLE_IDLE_MINUTES_MIN}–${GOOGLE_IDLE_MINUTES_MAX} minutes`);
      }
      const client = await requireAdmin(ctx, `keep alive Google Colab VM ${target}`, "yes");
      const res = await client.googleComputeKeepAlive({
        target,
        ...(account ? { account } : {}),
        ...(idle !== undefined ? { idle_minutes: idle } : {}),
      });
      print(res, `${c.green("keep-alive ok")} ${c.bold(safeTerm(res.vm.name))} (${safeTerm(res.vm.endpoint)})`);
      return EXIT.ok;
    }

    case "exec": {
      const target = need(ctx.args, 2, "VM name or endpoint");
      const account = str(ctx.args, "account");
      const timeoutS = int(ctx.args, "timeout");
      const codeFlag = str(ctx.args, "code");
      const fileFlag = str(ctx.args, "file");
      let code = codeFlag ?? "";
      if (fileFlag) {
        if (!existsSync(fileFlag)) throw new UsageError(`file not found: ${fileFlag}`);
        const st = statSync(fileFlag);
        if (!st.isFile() || st.size > 65_536) throw new UsageError("code file must be a regular file <= 64 KB");
        code = readFileSync(fileFlag, "utf8");
      } else if (!code && ctx.args.pos[3] === "-") {
        code = await readStdin();
      }
      if (!code.trim()) throw new UsageError("provide code via --code '...', --file script.py, or trailing '-' on stdin");
      const client = await requireAdmin(ctx, `run Python code on Google Colab VM ${target}`, "yes");
      const res = await client.googleComputeExec({
        target,
        code,
        ...(account ? { account } : {}),
        ...(timeoutS !== undefined ? { timeout_s: timeoutS } : {}),
      });
      if (ctx.json) {
        ctx.out(JSON.stringify(res));
      } else {
        if (res.stdout) ctx.out(res.stdout.replace(/\n$/, ""));
        if (res.stderr) ctx.err(res.stderr.replace(/\n$/, ""));
      }
      return res.ok ? EXIT.ok : EXIT.error;
    }

    default:
      throw new UsageError(`unknown: walkie compute google ${sub} (${USAGE})`);
  }
}
