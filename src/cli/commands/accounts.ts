// walkie accounts [--json]: the team's provider accounts (Claude, Codex, Kimi, Grok) and how much usage each has
// left, pooled across every machine (ACCOUNTS-1 phase 1, watch-only; no token is ever part of the answer).
import {
  absTime, AVAILABLE_UNCONFIRMED, checkText, clockAvailability, clockRows, clockText, cloudUsageLine, computeLine, displayState, durationShort, initials, knownLeftPct, mainWindows, meterLevel, meterlessWaiting,
  PROVIDER_NAME, reloginStep, resetWhen, STALE_MS, usageUntil, windowLabel, windowResetAt, windowResetWhen, windowReason,
} from "../../protocol/accounts-format.ts";
import type { AccountView, AccountWindow } from "../../protocol/accounts.ts";
import { accountForModel, accountViewForModel, accountViewJson, ACCOUNTS_NOTE } from "../agent-output.ts";
import { fleetCommand, poolNoticeLines } from "./accounts-pool.ts";
import { EXIT, type Ctx } from "../context.ts";
import { bool, UsageError } from "../args.ts";
import { vaultCommand } from "./vault.ts";
import { c, pad, safeTerm } from "../format.ts";

/** An account for a model: the agent-output contract (agent-output.ts accountViewJson). */
export const accountJson = accountViewJson;

const LEVEL_COLOR = { green: c.green, amber: c.yellow, red: c.red } as const;

function bar(a: AccountView, w: AccountWindow | undefined, now: number, tz?: string): string {
  if (!w) return c.dim(windowReason(a, w, null, now));
  const at = windowResetAt(a.clock, w);
  const left = knownLeftPct(a.usage, w, now);
  if (left === null) {
    const reason = windowReason(a, w, at, now);
    if (reason === "reset passed; waiting for a new reading") return c.dim(reason);
    return c.dim(`${reason} · ${windowResetWhen(a.usage, at, now, tz)}`);
  }
  const cells = Math.round(left / 10);
  const paint = LEVEL_COLOR[meterLevel(left)];
  return `${paint("█".repeat(cells))}${c.dim("░".repeat(10 - cells))} ${paint(`${left}% left`)} ${c.dim(windowResetWhen(a.usage, at, now, tz))}`;
}

/**
 * RESET-CLOCK-1: the remembered reset times, counting down with no reading needed ("5-hour  resets in 2h 14m (3:10
 * PM)"), and whether the account should be usable again. Shown when there is no current reading to show them.
 */
function clockLines(a: AccountView, now: number, tz?: string): string[] {
  const avail = clockAvailability(a.clock, a.usage, now);
  const lines: string[] = [];
  if (avail.kind === "available_unconfirmed") lines.push(`  ${c.green(AVAILABLE_UNCONFIRMED)} ${c.dim(`— the limit reset at ${absTime(avail.since, now, tz)}; no reading since`)}`);
  if (avail.kind === "exhausted") lines.push(`  ${c.red("limit reached")} ${c.dim(`(last known) · ${resetWhen(avail.until, now, tz)}`)}`);
  for (const r of clockRows(a.clock, now)) {
    if (a.usage?.windows.some((w) => w.kind === r.kind && w.scope === r.scope)) continue;
    lines.push(`  ${pad(safeTerm(r.label), 18)} ${c.dim(resetWhen(r.resetsAt, now, tz))}`);
  }
  return lines;
}

export function renderAccounts(list: AccountView[], now = Date.now(), tz?: string): string {
  if (!list.length) {
    return `No accounts recorded yet. They appear once a Claude Code, Codex, Kimi, Grok, Google, Kaggle or Modal session/login is present on a teammate's machine\n${c.dim("(discovery must be on: \"discover_agents\" and \"accounts\" in ~/.walkie/config.json).")}`;
  }
  const lines: string[] = [];
  for (const a of list) {
    const st = displayState(a.usage, now);
    const ws = mainWindows(a.usage);
    const where = a.machines.map((m) => `${m.handle}/${m.hostname}${m.agents.length ? ` (${m.agents.length})` : ""}${!m.online ? ` offline since ${m.offline_since ? absTime(m.offline_since, now, tz) : "last contact unknown"}` : ""}`).join(", ");
    const head = `${c.bold(PROVIDER_NAME[a.provider] ?? a.provider)} ${safeTerm(a.label)}${a.plan ? c.dim(` · ${safeTerm(a.plan)}`) : ""}  ${c.dim(`[${a.owners.map(initials).join(",")}] ${safeTerm(where)}`)}`;
    lines.push(head);
    for (const m of a.machines) if (m.vault_needs_import) {
      lines.push(`  ${c.yellow(`a newer login for this account is on ${safeTerm(m.hostname)}; run walkie accounts import to replace the vault copy`)}`);
    }
    const leases = a.leases ?? [];
    if (a.vault || leases.length) {
      const vaultWord = a.provider === "kaggle" || a.provider === "modal" ? "vaulted" : "switchable";
      const pol = a.vault ? `${vaultWord} (${a.vault.policy}${a.vault.share_with?.length ? ` with ${a.vault.share_with.join(", ")}` : ""})` : "";
      const who = leases.length ? `${leases.length} session${leases.length === 1 ? "" : "s"}: ${leases.slice(0, 4).map((l) => `${l.handle}/${l.hostname}${l.agent ? ` ${l.agent}` : ""}`).join(", ")}` : "";
      lines.push(`  ${c.dim(safeTerm([pol, who].filter(Boolean).join(" · ")))}`);
    }
    if (a.owners.length > 1) lines.push(`  ${c.dim("reported by multiple members; cross-member claim unverified for scheduling")}`);
    else if (a.claimed_by?.length) lines.push(`  ${c.dim(`also reported by ${safeTerm(a.claimed_by.join(", "))} (unverified for scheduling)`)}`);
    if (a.compute) {
      lines.push(`  ${pad("Colab compute", 18)} ${c.green(safeTerm(computeLine(a.compute)))}`);
    }
    const cloudLine = a.cloud_usage && st !== "relogin" ? cloudUsageLine(a.cloud_usage) : "";
    if (cloudLine) {
      const cloudLabel = a.provider === "kaggle" ? "Kaggle compute" : "Modal usage";
      lines.push(`  ${pad(cloudLabel, 18)} ${c.green(safeTerm(cloudLine))}`);
    }
    const readingMachine = a.machines.find((m) => (a.usage_node_id ? m.node_id === a.usage_node_id : m.hostname === a.usage_host && m.usage?.at === a.usage?.at));
    const reader = readingMachine && a.owners.length > 1 ? `${readingMachine.handle}/${readingMachine.hostname}` : a.usage_host;
    for (const m of a.machines) if (m.usage?.state === "relogin" && (st !== "relogin" || m !== readingMachine)) lines.push(`  ${c.red("needs re-login")} on ${safeTerm(m.hostname)}`);
    const age = a.usage?.reason === "reading_now" ? "  reading now · no confirmed usage yet" : a.usage ? `  ${now - a.usage.at > STALE_MS && !meterlessWaiting(a.usage, now) ? c.yellow("stale · ") : ""}${c.dim(`read ${durationShort(Math.max(0, now - a.usage.at))} ago${reader ? ` from ${safeTerm(reader)}` : ""}${a.usage.via === "direct" ? " with this machine's login" : ""}${readingMachine && !readingMachine.online ? `, offline since ${readingMachine.offline_since ? absTime(readingMachine.offline_since, now, tz) : "last contact unknown"}` : ""}${a.usage.check_reason || a.usage.error_page ? ` · ${checkText(a.usage, a.provider)}` : ""}`)}` : "  not read yet";
    if (st === "relogin") {
      const host = a.usage_host ?? a.machines.find((m) => m.usage?.state === "relogin")?.hostname ?? "that machine";
      lines.push(`  ${c.red("needs re-login")} — ${reloginStep(a.provider, safeTerm(host))}`);
      lines.push(age);
      continue;
    }
    if (st === "unknown") {
      if (!a.compute) {
        lines.push(`  ${c.dim(`usage unknown — ${a.usage?.error_page ? checkText(a.usage, a.provider) : a.usage && now - a.usage.at > 60 * 60_000 && !meterlessWaiting(a.usage, now) && !a.usage.check_reason ? `not read since ${absTime(a.usage.at, now, tz)}` : checkText(a.usage, a.provider)}`)}`);
      }
      lines.push(...clockLines(a, now, tz));
      for (const w of a.usage?.windows ?? []) lines.push(`  ${pad(safeTerm(windowLabel(w)), 18)} ${bar(a, w, now, tz)}`);
      lines.push(age);
      continue;
    }
    const until = usageUntil(a.usage);
    const exhausted = st === "exhausted" ? `  ${c.red("exhausted")}${c.dim(` · ${resetWhen(until, now, tz)}`)}` : "";
    if (exhausted) lines.push(exhausted);
    else if (clockAvailability(a.clock, a.usage, now).kind === "available_unconfirmed") lines.push(clockLines(a, now, tz)[0] as string);
    const scopedOther = ws.other.filter((w) => !!w.scope);
    const rows: Array<[string, AccountWindow | undefined]> = [
      ...(!a.cloud_usage || ws.session ? [["5-hour", ws.session] as [string, AccountWindow | undefined]] : []),
      ...(!a.cloud_usage || ws.weekly ? [["Weekly", ws.weekly] as [string, AccountWindow | undefined]] : []),
      ...ws.model.map((w) => [windowLabel(w), w] as [string, AccountWindow]),
      ...scopedOther.map((w) => [windowLabel(w), w] as [string, AccountWindow]),
    ];
    for (const [label, w] of rows) if (w || (!a.cloud_usage && !a.compute && (label !== "5-hour" || ws.weekly))) lines.push(`  ${pad(safeTerm(label), 18)} ${bar(a, w, now, tz)}`);
    lines.push(age);
  }
  return lines.join("\n");
}

/** For a model: a note, then each account (validated, labels checked) wrapped as team-member text from its reporter. */
export function renderAccountsForModel(list: AccountView[], now = Date.now()): string {
  if (!list.length) return renderAccounts([], now);
  const blocks = list.map((a) => {
    const safe = accountViewForModel(a);
    return accountForModel(a, renderAccounts([safe], now));
  });
  return [`# ${ACCOUNTS_NOTE}`, ...blocks].join("\n");
}

export async function accounts(ctx: Ctx): Promise<number> {
  const sub = ctx.args.pos?.[0];
  if (sub && sub !== "list") {
    const r = await vaultCommand(ctx, sub);
    if (r !== null) return r;
    throw new UsageError(`unknown accounts command "${sub}" (add, import, auto-import, remove, policy, vault, pick, exec, shims, split, pool, personal, promote, borrow, allow-proxy, lease-limit, trust-cli)`);
  }
  // RESET-CLOCK-1: every machine's accounts, windows and resets, and who uses what now (for an orchestrator).
  if (bool(ctx.args, "all")) return fleetCommand(ctx);
  const { accounts: list, pool } = await ctx.client().accounts();
  // COMPANY POOL: when an owner turned the team's pool on, its person hears it once (never an agent or --json).
  if (!ctx.json && !ctx.forAgent) for (const l of poolNoticeLines(pool)) ctx.out(l);
  if (ctx.json) ctx.out(JSON.stringify(ctx.forAgent ? { accounts: list.map(accountViewJson), trust: "team-member", note: ACCOUNTS_NOTE } : { accounts: list }));
  else ctx.out(ctx.forAgent ? renderAccountsForModel(list) : renderAccounts(list));
  return EXIT.ok;
}
