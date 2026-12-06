// init / invite / join / channel create / status / who
import { adminCtx, requireAdmin } from "../admin-gate.ts";
import { subagentLabel, subagentsText } from "../../protocol/subagents.ts";
import { displayStoredText } from "../../protocol/display-text.ts";
import { labelWorthShowing, runtimeLabel } from "../../protocol/runtime-label.ts";
import type { MemPressure } from "../../protocol/machine-stats.ts";
import { gb, memText, tempLevel, tempText } from "../../protocol/machine-stats-format.ts";
import { archiveCountText, hiddenByNode, needsPerson, shownByDefault, type ArchiveCount } from "../../protocol/agent-roster.ts";
import type { AgentView, MeView, NodeView, TeamView } from "../../protocol/schemas.ts";
import { Event, NodeId, RosterRequest } from "../../protocol/schemas.ts";
import { agentDisplayName, ORCHESTRATOR_AGENT } from "../../protocol/orchestrator.ts";
import {
  formatCcu,
  hardwareLabel,
  summarizeFleetGoogleGpus,
  type EngagedGoogleSummary,
} from "../../protocol/google-compute.ts";
import {
  formatKaggleHours,
  summarizeFleetKaggleQuota,
  type FleetKaggleSummary,
} from "../../protocol/kaggle-quota.ts";
import { absTime, resetText } from "../../protocol/accounts-format.ts";
import { agentViewJson, teamViewJson, WHO_NOTE } from "../agent-output.ts";
import { bool, channelArg, need, str, UsageError } from "../args.ts";
import { agentFrom, EXIT, readStdin, requirePerson, type Ctx } from "../context.ts";
import { OFFBOARD_APPLY_TIMEOUT_MS } from "../../daemon/peer-timeouts.ts";
import { ago, c, pad, safeTerm } from "../format.ts";
import { planLine } from "./license.ts";
import { isInviteCode, INVITE_MAX_CHARS } from "../../daemon/invite.ts";
import { isolationLines, loginLines } from "./seats.ts";
import { allowTeamAgents, enableSeats } from "./seats-enable.ts";
import { teamLink } from "./team-link.ts";
import { linkTokenFrom } from "../../daemon/fleet-link.ts";
import { WalkieError } from "../../client/index.ts";

async function beforeDeadline<T>(request: Promise<T>, remainingMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), remainingMs); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** --direct / --tailscale, or neither (the daemon decides: Tailscale when signed in, else Sqwakie Direct). */
export function transportFlag(ctx: Ctx): "direct" | "tailscale" | undefined {
  const direct = bool(ctx.args, "direct");
  const tailscale = bool(ctx.args, "tailscale");
  if (direct && tailscale) throw new UsageError("--direct and --tailscale are exclusive");
  return direct ? "direct" : tailscale ? "tailscale" : undefined;
}

/** What to tell an owner after creating a team: how teammates get in. */
export function inviteHint(me: MeView): string {
  return me.transport?.mode === "direct"
    ? `next: ${c.bold("walkie invite --handle <name>")} prints a one-time code; they run ${c.bold("walkie join <code>")}`
    : `next: ${c.bold(`walkie invite <tailscale-login> --handle <name>`)}, then they run ${c.bold(`walkie join ${joinTarget(me)}`)}`;
}

export async function init(ctx: Ctx): Promise<number> {
  const name = need(ctx.args, 0, "team name");
  const handle = str(ctx.args, "handle");
  if (!handle) throw new UsageError("--handle is required (your short name, e.g. --handle alex)");
  const me = await ctx.client().init(name, handle, transportFlag(ctx));
  const via = me.transport?.mode === "direct" ? " · Sqwakie Direct" : "";
  ctx.out(ctx.json ? JSON.stringify(me) : `${c.green("created team")} ${me.team?.name} (${me.team?.id}) — you are @${me.handle} (owner) on ${me.node.hostname}${via}
${inviteHint(me)}`);
  return EXIT.ok;
}

function roleArg(ctx: Ctx): string {
  const role = str(ctx.args, "role") ?? "member";
  if (!["owner", "member", "observer"].includes(role)) throw new UsageError("--role must be owner, member or observer");
  return role;
}

/** `walkie invite --handle kira`: a Sqwakie Direct invite code (single use, 7 days). */
async function inviteCode(ctx: Ctx, handle: string): Promise<number> {
  const client = await requireAdmin(ctx, `mint an invite code for @${handle}`, handle);
  const res = await client.inviteCode(handle, roleArg(ctx));
  if (ctx.json) { ctx.out(JSON.stringify(res)); return EXIT.ok; }
  if ("delivered" in res) { ctx.out(String("message" in res ? res.message : "delivered privately")); return EXIT.ok; }
  const days = Math.max(1, Math.round((res.expires_at - Date.now()) / 86_400_000));
  ctx.out(`${c.green("invite")} for @${res.handle} (${res.role}${res.existing_member ? ", another machine" : ""}) · single use · expires in ${days} days\n\n` +
    `  ${c.bold(res.code)}\n\n` +
    `send it privately (anyone holding it can join as @${res.handle} once). They run:\n` +
    `  ${c.bold(`curl -fsSL ${INSTALL_URL} | sh -s -- --invite <code>`)}\n` +
    `already installed? ${c.bold("walkie join <code>")}`);
  return EXIT.ok;
}

export async function invite(ctx: Ctx): Promise<number> {
  const handle = str(ctx.args, "handle");
  if (!handle) throw new UsageError("--handle is required");
  if (ctx.args.pos.length === 0) return inviteCode(ctx, handle);
  const login = need(ctx.args, 0, "tailscale login (e.g. kira@github)");
  const client = await requireAdmin(ctx, `add ${login} to the team as @${handle}`, handle);
  const role = roleArg(ctx);
  const res = await client.invite(login, handle, role, str(ctx.args, "name"));
  if (ctx.json) { ctx.out(JSON.stringify(res)); return EXIT.ok; }
  const me = await client.me();
  ctx.out(`${c.green("invited")} ${login} as @${handle} (${role})\n` +
    `send them this (installs, then joins your team):\n  ${c.bold(`curl -fsSL ${INSTALL_URL} | sh -s -- --join ${joinTarget(me)}`)}\n` +
    `already installed? they run: ${c.bold(`walkie setup --join ${joinTarget(me)}`)}`);
  return EXIT.ok;
}

/** Private Windows handoff: read one bounded invite from stdin, never from argv. */
export async function inviteFromStdin(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > INVITE_MAX_CHARS + 2) throw new UsageError("invite on stdin is too long");
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const peer = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).trim();
  if (peer.length > INVITE_MAX_CHARS || !isInviteCode(peer)) throw new UsageError("stdin did not contain one Sqwakie invite code");
  return peer;
}

export async function join(ctx: Ctx): Promise<number> {
  const inviteStdin = bool(ctx.args, "invite-stdin");
  const linkStdin = bool(ctx.args, "link-stdin");
  if (inviteStdin && linkStdin) throw new UsageError("choose --invite-stdin or --link-stdin");
  if ((inviteStdin || linkStdin) && ctx.args.pos.length) throw new UsageError("stdin invite/link cannot be combined with a command-line credential");
  const peer = inviteStdin ? await inviteFromStdin(Bun.stdin.stream()) : linkStdin ? await readStdin() : need(ctx.args, 0, "invite code or fleet link, or a teammate's Tailscale host / 100.x IP");
  const link = linkTokenFrom(peer);
  if (linkStdin && !link) throw new UsageError("no fleet link on stdin (the token starts with wl1)");
  const allowSeatsToo = allowTeamAgents(ctx);
  const seatUsers = bool(ctx.args, "seat-users");
  if (seatUsers && !allowSeatsToo) throw new UsageError("--seat-users requires --allow-team-agents (or --allow-seats)");
  if (seatUsers && bool(ctx.args, "same-user")) throw new UsageError("choose --same-user or --seat-users");
  if (allowSeatsToo && ctx.agentMarker()) ctx = adminCtx(ctx, "let the team start agents on this machine");
  let res = link ? await ctx.client().joinLink(link) : await ctx.client().join(peer);
  const wait = bool(ctx.args, "wait");
  if (wait && !res.admitted && res.reason === "pending_approval") {
    const env = Number(process.env.WALKIE_LINK_WAIT_S);
    const waitMs = process.env.WALKIE_LINK_WAIT_S !== "" && Number.isFinite(env) && env >= 0 ? Math.min(env * 1000, 120_000) : 120_000;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await Bun.sleep(Math.min(2_000, deadline - Date.now()));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        if (link) {
          const me = await beforeDeadline(ctx.client().me(remaining), remaining);
          if (!me || Date.now() >= deadline) break;
          if (me.team) { res = { ...me, admitted: true }; break; }
        } else {
          const next = await beforeDeadline(ctx.client().join(peer, remaining), remaining);
          if (!next || Date.now() >= deadline) break;
          res = next;
          if (res.admitted || res.reason !== "pending_approval") break;
        }
      } catch (error) {
        if (error instanceof WalkieError && error.code === "timeout") break;
        throw error;
      }
    }
  }
  if (res.admitted && !ctx.json) ctx.out(`${c.green("joined")} ${res.team?.name} as @${res.handle} (${res.role}) on ${res.node.hostname}`);
  const seatsView = res.admitted && allowSeatsToo
    ? await enableSeats(ctx, { sameUser: bool(ctx.args, "same-user"), seatUsers, acceptReadableHome: bool(ctx.args, "accept-readable-home") })
    : null;
  if (ctx.json) { ctx.out(JSON.stringify(seatsView ? { ...res, seats: seatsView } : res)); return res.admitted && (!allowSeatsToo || seatsView) ? EXIT.ok : wait && res.reason === "pending_approval" ? EXIT.timeout : EXIT.error; }
  if (res.admitted) {
    if (seatsView) {
      for (const line of isolationLines(seatsView)) ctx.out(line);
      for (const line of loginLines(seatsView)) ctx.out(line);
    }
    return allowSeatsToo && !seatsView ? EXIT.error : EXIT.ok;
  }
  const why: Record<string, string> = {
    not_member: "your Tailscale login is not on this team's roster — ask an owner to run: walkie invite <your-login> --handle <you>",
    pending_approval: "join request queued — an owner must approve it in the dashboard, then run walkie join again",
    not_authority: "the team's roster authority wasn't reachable to admit this machine — try again when it is online",
    plan_limit: "the team's plan has no room for another machine (Free includes 4) — an owner can run: walkie upgrade",
    node_limit: "the team's machine limit is reached — an owner can revoke unused machines",
    forbidden: "this machine was revoked from the team — an owner must re-admit it",
    invite_used: "that invite was already used — ask an owner for a new one (walkie invite --handle <you>)",
    invite_expired: "that invite expired — ask an owner for a new one (walkie invite --handle <you>)",
    invite_wrong_team: "that invite is for another team",
    invite_bad_signature: "that invite doesn't verify — copy the whole code again",
    invite_malformed: "that invite doesn't verify — copy the whole code again",
    invite_issuer_unknown: "the machine that made that invite isn't on the team",
    invite_issuer_not_owner: "the machine that made that invite no longer belongs to an owner — ask an owner for a new one",
    invite_predates_removal: "that invite was made before you were removed from the team — ask an owner for a new one",
  };
  if (link && res.reason === "pending_approval") {
    ctx.out(c.yellow("waiting for an owner to approve this machine (dashboard: Team → Waiting to join). It joins by itself once approved; check with: walkie who"));
    return wait ? EXIT.timeout : EXIT.ok;
  }
  ctx.err(c.red(`not admitted: ${why[res.reason ?? ""] ?? LINK_REFUSALS[res.reason ?? ""] ?? res.reason ?? "unknown reason"}`));
  return wait && res.reason === "pending_approval" ? EXIT.timeout : EXIT.error;
}

/** What a refused fleet link means, for the person at the new machine (FLEET-LINK-1). */
export const LINK_REFUSALS: Record<string, string> = {
  link_pending_elsewhere: "this machine already awaits approval through another invitation — ask an owner to decide it first",
  link_used_up: "this fleet link has admitted all the machines it was made for — ask an owner for a new one (walkie team link)",
  link_expired: "this fleet link expired — ask an owner for a new one (walkie team link)",
  link_revoked: "this fleet link was revoked — ask an owner for a new one",
  link_unknown: "the team's roster authority doesn't know this fleet link (it may have moved to another machine since) — ask an owner for a new one",
  link_authority_changed: "the roster authority moved since this fleet link was made — ask an owner for a new one",
  link_predates_removal: "this fleet link was made before this machine's member was removed — ask an owner for a new invitation",
  link_member_removed: "the member this link adds machines for is no longer on the team — ask an owner for a new link",
  link_role_changed: "the member this link adds machines for changed role since it was made — ask an owner for a new link",
  link_issuer_not_owner: "whoever made this link is no longer an owner — ask an owner for a new one",
  link_declined: "an owner declined this machine",
  link_malformed: "that fleet link is damaged — copy the whole link or command again",
  link_wrong_team: "that fleet link is for another team",
  link_bad_signature: "that fleet link doesn't verify — copy the whole link or command again",
  rate_limited: "too many attempts from this machine — wait a minute and run it again",
  join_limit: "too many machines are already waiting for approval — an owner must approve or deny them first",
};

/**
 * `walkie direct enable` (mixed teams): this Tailscale machine also serves Sqwakie Direct, so teammates who joined
 * with an invite code can reach it. Run it on the roster authority before minting invite codes on a Tailscale team.
 */
export async function directCmd(ctx: Ctx): Promise<number> {
  const sub = need(ctx.args, 0, "subcommand (enable)");
  if (sub !== "enable") throw new UsageError(`unknown direct subcommand: ${sub}`);
  const res = await ctx.client().request<{ transports: string[]; advertised: boolean; reason?: string; direct: { endpoint: string; relay: string | null } | null }>("POST", "/v1/direct/enable", {}, 60_000);
  if (ctx.json) { ctx.out(JSON.stringify(res)); return EXIT.ok; }
  const endpoint = res.direct ? ` · endpoint ${res.direct.endpoint.slice(0, 16)}…` : "";
  ctx.out(`${c.green("walkie direct")} on — this machine serves ${res.transports.join(" + ")}${endpoint}`);
  ctx.out(res.advertised
    ? "the team's roster lists it; owners can now mint invite codes: walkie invite --handle <name>"
    : c.yellow(`not on the roster yet (${res.reason ?? "pending"}); it retries on its own. The roster authority must run walkie direct enable first.`));
  return EXIT.ok;
}

export async function channel(ctx: Ctx): Promise<number> {
  const sub = need(ctx.args, 0, "subcommand (create | archive)");
  if (sub === "archive") return archiveChannel(ctx);
  if (sub !== "create") throw new UsageError(`unknown channel subcommand: ${sub}`);
  const name = channelArg(need(ctx.args, 1, "channel name"));
  const membersRaw = str(ctx.args, "members");
  const members = membersRaw ? membersRaw.split(",").map((s) => s.trim().replace(/^@/, "")).filter(Boolean) : undefined;
  const isPublic = bool(ctx.args, "public");
  if (isPublic && members) throw new UsageError("--public and --members are exclusive");
  // Omitted fields keep their values (PROTOCOL §2): only --public makes a restricted channel team-wide.
  const res = await ctx.client().channel({ name, topic: str(ctx.args, "topic"), members, ...(isPublic ? { public: true } : {}) });
  ctx.out(ctx.json ? JSON.stringify(res) : `${c.green("channel")} #${name}${members ? ` (restricted to ${members.map((m) => "@" + m).join(", ")})` : isPublic ? " (public)" : ""}`);
  return EXIT.ok;
}

function archiveOutcome(value: unknown, name: string): "applied" | "queued" | "unconfirmed" {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unconfirmed";
  const keys = Object.keys(value);
  if ("queued" in value) {
    return keys.length === 2 && value.queued === true && "request_id" in value
      && RosterRequest.shape.id.safeParse(value.request_id).success ? "queued" : "unconfirmed";
  }
  const event = Event.safeParse("event" in value ? value.event : undefined);
  return keys.length === 1 && event.success && event.data.kind === "channel.upsert"
    && event.data.body.name === name && event.data.body.archived === true ? "applied" : "unconfirmed";
}

async function archiveChannel(ctx: Ctx): Promise<number> {
  const name = channelArg(need(ctx.args, 1, "channel name"));
  if (ctx.args.pos.length !== 2) throw new UsageError("channel archive takes one channel name");
  for (const flag of ctx.args.flags.keys()) {
    if (!["json", "for-agent", "agent"].includes(flag)) {
      throw new UsageError(`channel archive does not accept --${safeTerm(flag).slice(0, 40)}`);
    }
  }
  const client = ctx.client();
  // The API is an upsert: do not create an archived placeholder for a misspelled or unavailable channel.
  if (!(await client.team()).channels.some((channel) => channel.name === name)) {
    throw new UsageError(`channel #${safeTerm(name)} is not available on this machine`);
  }
  const res = await client.channel({ name, archived: true });
  const outcome = archiveOutcome(res, name);
  if (ctx.json) ctx.out(JSON.stringify(res));
  else if (outcome === "queued") {
    const id = (res as { request_id: string }).request_id;
    ctx.out(c.yellow(`queued: #${safeTerm(name)} will be archived when the roster authority accepts the request (request ${id})`));
  }
  else if (outcome === "applied") ctx.out(`${c.green("archived")} #${safeTerm(name)}`);
  if (outcome === "unconfirmed") {
    ctx.err(`archive result for #${safeTerm(name)} is unconfirmed; inspect the channel and request status before retrying`);
    return EXIT.error;
  }
  return EXIT.ok;
}

export async function status(ctx: Ctx): Promise<number> {
  const title = ctx.args.pos.join(" ");
  const agent = agentFrom(ctx.args) ?? "cli";
  const body: Record<string, unknown> = {
    agent, state: str(ctx.args, "state") ?? "working", runtime: str(ctx.args, "runtime") ?? "cli",
    ...(title ? { title } : {}), ...(str(ctx.args, "task") ? { task: str(ctx.args, "task") } : {}),
  };
  const res = await ctx.client().status(body, { title: "person", task: "person", activity: "phrase" }); // typed by a person
  ctx.out(ctx.json ? JSON.stringify(res) : res.event ? `${c.green("status")} ${agent}: ${body.state}${title ? ` — ${title}` : ""}` : c.dim("unchanged"));
  return EXIT.ok;
}

const STATE_COLOR: Record<string, (s: string) => string> = {
  working: c.green, idle: c.dim, waiting: c.yellow, blocked: c.red, offline: c.gray,
};

const LEVEL_COLOR: Record<MemPressure, (s: string) => string> = { normal: c.green, warn: c.yellow, critical: c.red };

/** "mem 11.7/16.0 GB (swap 2.7) · 67 °C", coloured by pressure / temperature band; grey (last known) when offline. */
export function statsDetail(n: NodeView): string {
  const s = n.stats;
  const swap = s?.mem && s.mem.swap_used >= 0.1 * 1024 ** 3 ? ` (swap ${gb(s.mem.swap_used)})` : "";
  const mem = `mem ${memText(s?.mem)}${swap}`;
  const temp = s?.temp_c == null ? "temp n/a" : `${tempText(s.temp_c)}${s.temp_src === "gpu" ? " GPU" : ""}`;
  const load = s?.sys ? ` · load ${[s.sys.load1, s.sys.load5, s.sys.load15].map((n) => n?.toFixed(1) ?? "n/a").join("/")} · CPU ${s.sys.cpu_busy_pct ?? "n/a"}%` : "";
  const agents = s?.agent_processes ? ` · ${s.agent_processes.reduce((n, a) => n + a.count, 0)} agent processes` : "";
  // AGENT-SEE-1: local model servers are machine load, shown with the machine ("models: ollama, rpc-server ×2").
  const models = s?.model_servers?.length ? ` · models: ${s.model_servers.map((m) => `${safeTerm(m.name)}${m.count > 1 ? ` ×${m.count}` : ""}`).join(", ")}` : "";
  if (!n.online) return c.gray(`${mem} · ${temp}${load}${agents}${models}${s ? " (last known)" : ""}`);
  const color = (l: MemPressure | null | undefined): ((x: string) => string) => (l ? LEVEL_COLOR[l] : c.dim);
  return `${color(s?.mem?.pressure)(mem)} · ${color(tempLevel(s?.temp_c ?? null))(temp)}${c.dim(load + agents + models)}`;
}

/** Order one machine's agents so sub-agents appear directly beneath their parent session. */
function orderNodeAgents(list: readonly AgentView[]): AgentView[] {
  const parents = new Set(list.filter((a) => !a.status.parent).map((a) => a.agent));
  const subsByParent = new Map<string, AgentView[]>();
  for (const a of list) {
    const p = a.status.parent;
    if (p && parents.has(p)) {
      const bucket = subsByParent.get(p) ?? [];
      bucket.push(a);
      subsByParent.set(p, bucket);
    }
  }
  const out: AgentView[] = [];
  for (const a of list) {
    if (a.status.parent && parents.has(a.status.parent)) continue;
    out.push(a);
    const kids = subsByParent.get(a.agent);
    if (kids) out.push(...kids);
  }
  return out;
}

/**
 * People → machines → agents. By default (WALKIE-MISSION-1) only agents that are working or need a person are listed;
 * `hidden` (per machine: idle / offline agents left out) is shown as one line per machine pointing at the archive.
 * `hidden` undefined = every agent passed is listed (`walkie who --all`).
 */
export function renderWho(
  team: TeamView,
  agents: AgentView[],
  now = Date.now(),
  hidden?: readonly ArchiveCount[],
  google?: EngagedGoogleSummary | null,
  kaggle?: FleetKaggleSummary | null,
): string {
  const lines: string[] = [];
  const online = team.nodes.filter((n) => n.online).length;
  const workingAgents = agents.filter((a) => a.effective_state === "working");
  const working = workingAgents.length;
  const workingSubs = workingAgents.filter((a) => !!a.status.parent && a.status.parent !== "seats").length;
  const attention = agents.filter((a) => needsPerson(a.effective_state)).length;
  const rest = hidden ? hidden.reduce((n, h) => n + h.idle + h.offline, 0) : agents.length - working - attention;
  const workingText = workingSubs > 0 ? `${working} working (${workingSubs} sub-agent${workingSubs === 1 ? "" : "s"})` : `${working} working`;
  const gpuText = google && google.totalVms > 0
    ? ` · ${google.headline}${google.breakdownText ? ` (${google.breakdownText})` : ""}`
    : "";
  const kaggleText = kaggle && kaggle.totalActiveJobs > 0
    ? ` · ${kaggle.totalActiveJobs} Kaggle job${kaggle.totalActiveJobs === 1 ? "" : "s"}`
    : "";
  lines.push(`${c.bold(team.name)} ${c.dim(`(${team.id})`)} · ${team.nodes.length} machines · ${online} online · ${workingText} · ${attention} need a person · ${rest} idle or offline${gpuText}${kaggleText}`);
  if (team.plan) lines.push(c.dim(`plan: ${planLine(team.plan, now)}`));
  for (const m of team.members) {
    lines.push(`${c.bold("@" + m.handle)}  ${c.dim(m.role)}${m.display_name ? c.dim(` · ${m.display_name}`) : ""}`);
    const nodes = team.nodes.filter((n: NodeView) => n.handle === m.handle);
    if (!nodes.length) lines.push(c.dim("    (no machines joined yet)"));
    for (const n of nodes) {
      const dot = n.online ? c.green("●") : c.gray("○");
      const detail = n.self ? c.dim("this machine") : n.online ? `${n.rtt_ms ?? "?"} ms${n.sync.behind ? c.yellow(` · ${n.sync.behind} behind`) : ""}` : c.gray(n.last_seen ? `offline · seen ${ago(n.last_seen, now)} ago` : "offline · not seen yet");
      const net = n.transports?.includes("direct") ? (n.transports.includes("tailscale") ? " · tailscale+direct" : " · direct") : "";
      lines.push(`  ${dot} ${pad(n.hostname, 22)} ${detail}${c.dim(net)}${n.via === "relay" ? c.dim(" · via relay") : ""}${n.authority ? c.dim(" · roster authority") : ""}`);
      lines.push(`    ${pad("", 22)} ${statsDetail(n)}`);
      for (const a of orderNodeAgents(agents.filter((x) => x.node === n.node_id))) {
        const st = a.effective_state;
        const label = a.status.title ? displayStoredText(a.status.title) : (a.status.parent ? subagentLabel(a.status.subagent_type) : undefined);
        // ORCH-2: an orchestrator's line names its model.
        const model = a.agent === ORCHESTRATOR_AGENT && a.status.model ? `· ${a.status.model}` : "";
        const title = [label, a.status.task ? `(${a.status.task})` : "", model].filter(Boolean).join(" ");
        const subs = subagentsText(a.subagents?.working ?? 0);
        // A sub-agent (WALKIE-MISSION-SUB-1) is marked as its session's child.
        const name = a.status.parent ? `↳ ${a.agent}` : agentDisplayName(a.agent); // ORCH-2: Talkie
        // AGENT-SEE-1: what kind of run it is, where the name doesn't say ("kimi · headless", "claude · acp").
        const kind = labelWorthShowing(a.status) ? c.dim(` · ${safeTerm(runtimeLabel(a.status))}`) : "";
        lines.push(`      ${pad(name, 20)} ${pad((STATE_COLOR[st] ?? c.dim)(st), 9)} ${pad(safeTerm(title).slice(0, 60), 62)} ${c.dim(ago(a.updated_at, now))}${kind}${subs ? c.dim(` · ${subs}`) : ""}`);
      }
      const h = hidden?.find((x) => x.node === n.node_id);
      const text = h ? archiveCountText(h) : "";
      if (text) lines.push(c.dim(`      ${text} in the archive (walkie agents archive --machine ${safeTerm(n.hostname)})`));
    }
  }
  if (google && google.totalVms > 0) {
    const burn = google.totalBurnPerHour > 0
      ? `${google.totalBurnPerHour.toFixed(2)} CCU/h${google.hoursLeft !== null ? ` (~${google.hoursLeft >= 10 ? Math.floor(google.hoursLeft) : google.hoursLeft.toFixed(1)}h left)` : ""}`
      : "0 CCU/h";
    const ccu = formatCcu(google.totalCcuBalance);
    lines.push(`${c.bold("Google Colab GPUs")}  ${c.green(google.headline)}${google.breakdownText ? ` (${google.breakdownText})` : ""} · ${burn} · ${c.dim(ccu)}`);
    for (const v of google.localVms) {
      const hw = hardwareLabel(v.accelerator);
      const ownerTag = v.managed ? c.green("managed") : c.dim("external");
      const ka = v.managed
        ? (v.keep_alive_ok === true ? " · keep-alive ok" : v.keep_alive_ok === false ? ` · ${c.yellow("keep-alive warn")}` : "")
        : "";
      const up = v.started_at ? ` · up ${ago(v.started_at, now)}` : "";
      lines.push(`  ${c.green("●")} ${pad(safeTerm(v.name), 22)} ${pad(hw, 6)} ${ownerTag}${c.dim(`${ka}${up} · ${safeTerm(v.account_label)} · ${safeTerm(v.endpoint)}`)}`);
    }
    for (const r of google.remoteAccounts) {
      const via = r.host ? ` · via ${safeTerm(r.host)}` : "";
      lines.push(`  ${c.green("●")} ${pad(safeTerm(r.label), 22)} ${pad(r.breakdownText || `${r.activeVms} VM`, 16)} ${c.dim(`${r.burnPerHour.toFixed(2)} CCU/h · ${formatCcu(r.ccuBalance)}${via}`)}`);
    }
  }
  if (kaggle && kaggle.accountCount > 0) {
    const reset = kaggle.nextResetAt ? ` · ${resetText(kaggle.nextResetAt, now)}` : "";
    const countText = `${kaggle.accountCount} account${kaggle.accountCount === 1 ? "" : "s"}`;
    lines.push(`${c.bold("Kaggle Free Compute")}  ${c.green(kaggle.headline)} · ${c.dim(`${countText}${reset}`)}`);
    for (const a of kaggle.accounts) {
      const dot = a.state === "relogin" || a.state === "exhausted"
        ? c.red("●")
        : a.state === "stale" || a.state === "unknown"
          ? c.yellow("○")
          : c.green("●");
      const gpuPart = a.gpuLimitH > 0
        ? `GPU ${formatKaggleHours(a.gpuUsedH)}/${formatKaggleHours(a.gpuLimitH)}h (${formatKaggleHours(a.gpuLeftH)}h left${a.gpuLeftPct !== null ? ` · ${a.gpuLeftPct}%` : ""})`
        : "GPU n/a";
      const tpuPart = a.tpuLimitH > 0
        ? `TPU ${formatKaggleHours(a.tpuUsedH)}/${formatKaggleHours(a.tpuLimitH)}h (${formatKaggleHours(a.tpuLeftH)}h left)`
        : "";
      const activity = a.state === "relogin"
        ? c.red("needs re-login")
        : a.state === "exhausted"
          ? c.red("exhausted")
          : a.activeJobs > 0
            ? c.green(`${a.activeJobs} active${a.accelerators.length ? ` (${a.accelerators.join("/")})` : ""}`)
            : a.state === "stale"
              ? c.yellow("stale")
              : c.dim("idle");
      const resetNote = a.resetsAt ? ` · resets ${absTime(a.resetsAt, now)}` : "";
      const via = a.host ? ` · ${safeTerm(a.host)}` : "";
      lines.push(`  ${dot} ${pad(safeTerm(a.label), 22)} ${pad(gpuPart, 30)} ${tpuPart ? `${pad(tpuPart, 24)} ` : ""}${activity}${c.dim(`${resetNote}${via}`)}`);
    }
  }
  return lines.join("\n");
}

/**
 * `walkie team authority <node-or-hostname>`: move roster authority to another owner machine.
 * `walkie team revoke <node-or-hostname>`: revoke one machine (owner); the member keeps their other machines.
 * `walkie team role <handle> <role>`: change a member's role (owner).
 */
const ROLES = ["owner", "member", "observer", "removed"];

export async function teamCmd(ctx: Ctx): Promise<number> {
  const sub = need(ctx.args, 0, "subcommand (pending | admit | link | add-machine | authority | offboard | revoke | role | peer-sig-strict)");
  if (sub === "pending") {
    if (ctx.args.pos.length !== 1) throw new UsageError("team pending takes no arguments");
    const view = await ctx.client().request<{ requests: { node_id: string; hostname: string; handle?: string }[]; roster_requests: unknown[] }>("GET", "/v1/team/pending");
    ctx.out(ctx.json ? JSON.stringify(view) : view.requests.length ? view.requests.map((r) => `${safeTerm(r.node_id)} ${safeTerm(r.hostname)}${r.handle ? ` @${safeTerm(r.handle)}` : ""}`).join("\n") : "no machines waiting to join");
    return EXIT.ok;
  }
  if (sub === "admit") {
    const node = need(ctx.args, 1, "machine node id");
    if (!NodeId.safeParse(node).success || ctx.args.pos.length !== 2) throw new UsageError("team admit requires one machine node id");
    const approve = !bool(ctx.args, "decline");
    const client = await requireAdmin(ctx, `${approve ? "approve" : "deny"} the join of machine ${node}`, node);
    const pending = await client.request<{ requests: { node_id: string; link?: string | null; generation?: string | null }[] }>("GET", "/v1/team/pending");
    const request = pending.requests.find((r) => r.node_id === node);
    if (!request) throw new UsageError("that machine is not waiting for admission on this authority");
    const fleet = request.link !== undefined && request.link !== null;
    if (fleet && (!request.generation || !/^[0-9a-f]{32}$/.test(request.generation))) throw new UsageError("fleet join binding is unavailable; inspect the pending request before deciding it");
    const res = await client.request<unknown>("POST", fleet ? "/v1/team/admit-link" : "/v1/team/admit", {
      node_id: node, approve, ...(fleet ? { link: request.link, generation: request.generation } : {}),
    });
    ctx.out(ctx.json ? JSON.stringify(res) : res && typeof res === "object" && "queued" in res
      ? `queued: ${approve ? "approval" : "denial"} of ${safeTerm(node)} awaits the roster authority`
      : `${approve ? "approved" : "denied"} join for ${safeTerm(node)}`);
    return EXIT.ok;
  }
  if (sub === "link") return teamLink(ctx);
  if (sub === "offboard") return teamOffboard(ctx);
  if (sub === "role") return teamRole(ctx);
  if (sub === "add-machine") return addMachine(ctx);
  if (sub === "link") return teamLink(ctx);
  if (sub === "peer-sig-strict") {
    const mode = ctx.args.pos[1];
    if (mode && mode !== "on" && mode !== "off") throw new UsageError("peer-sig-strict accepts on or off");
    const strict = mode !== "off";
    await requirePerson(ctx, strict ? "require signed peer requests team-wide" : "allow legacy unsigned peers team-wide", "team");
    const res = await ctx.client().request<{ queued?: boolean }>("POST", "/v1/team/peer-sig-strict", { strict });
    ctx.out(ctx.json ? JSON.stringify(res) : res.queued
      ? c.yellow("queued: peer signature policy applies when the roster authority is reachable")
      : strict ? c.green("peer signatures required team-wide") : c.yellow("legacy unsigned peers allowed team-wide"));
    return EXIT.ok;
  }
  if (sub !== "authority" && sub !== "revoke") throw new UsageError(`unknown team subcommand: ${sub}`);
  const node = need(ctx.args, 1, "machine (node id or hostname)");
  if (sub === "revoke") {
    const res = await (await requireAdmin(ctx, `revoke the machine ${node}`, node)).revokeNode(node);
    if (ctx.json) { ctx.out(JSON.stringify(res)); return EXIT.ok; }
    ctx.out("queued" in res ? c.yellow("queued: the roster authority is offline; the machine is revoked when it comes back") : `${c.green("revoked")} ${node} — its key is refused from now on; it can't rejoin, even with a new invite`);
    return EXIT.ok;
  }
  await requirePerson(ctx, `move the roster authority to ${node}`, node); // a person's alone (AGENT-ADMIN-1 §3)
  const res = await ctx.client().setAuthority(node);
  if (ctx.json) { ctx.out(JSON.stringify(res)); return EXIT.ok; }
  ctx.out("queued" in res ? c.yellow("queued: the roster authority is offline; it moves when the authority comes back") : `${c.green("roster authority")} → ${node}`);
  return EXIT.ok;
}

interface OffboardPlanView {
  handle: string; role: string; facts?: string[];
  will?: { revoke_nodes?: { hostname: string }[]; drop_restricted_channels?: string[]; hidden_restricted_channels?: number; revoke_ssh_grant?: boolean };
  found?: { cards?: { key: string; matches: string[] }[]; asks?: unknown[]; schedules?: { name: string }[]; integrations?: { connector: string; hostname: string }[]; seats?: unknown[]; files?: { name: string; why: string }[]; vault_shares?: { id: string }[] };
  limits?: string[];
}
interface OffboardApplyView { handle: string; role: string; steps: { step: string; status: string; detail: string }[] }

/** Plain-English plan. The facts already include what removal does and does not do. */
function renderOffboardPlan(plan: OffboardPlanView): string {
  const will = plan.will ?? {};
  const found = plan.found ?? {};
  const hidden = will.hidden_restricted_channels ?? 0;
  const hiddenNote = hidden > 0 ? ` ${hidden} more restricted channel(s) are hidden from this caller and not listed.` : "";
  const lines = [
    `Offboard @${plan.handle} (${plan.role}) — read only, this machine.`,
    ...(plan.facts ?? []),
    `Nodes removal revokes: ${(will.revoke_nodes ?? []).map((n) => n.hostname).join(", ") || "none"}.`,
    `Restricted channels they leave: ${(will.drop_restricted_channels ?? []).join(", ") || "none"}.${hiddenNote}`,
    `SSH grant on this machine: ${will.revoke_ssh_grant ? "this machine's grant was minted by that owner, so their key line is removed" : "not revoked from here"}.`,
    `Cards: ${(found.cards ?? []).map((card) => `${card.key} (${card.matches.join("+")})`).join(", ") || "none"}.`,
    `Open asks: ${(found.asks ?? []).length}. Schedules: ${(found.schedules ?? []).map((s) => s.name).join(", ") || "none"}.`,
    `Integrations: ${(found.integrations ?? []).map((i) => `${i.connector} on ${i.hostname}`).join(", ") || "none"}. Seats: ${(found.seats ?? []).length}.`,
    `Files: ${(found.files ?? []).map((f) => `${f.name} (${f.why})`).join(", ") || "none"}.`,
    `Vault shares on this machine: ${(found.vault_shares ?? []).map((v) => v.id).join(", ") || "none"}.`,
    ...(plan.limits ?? []).map((line) => `Limit: ${line}`),
  ];
  return lines.join("\n");
}

/**
 * What to print when `--apply` waits out its budget. The daemon may still be finishing; a dead daemon is a
 * different error (`daemon not reachable`) and does not use this text.
 */
export function offboardApplyTimeoutMessage(handle: string): string {
  const bare = handle.replace(/^@/, "");
  return `offboard may still be running; re-run \`walkie team offboard @${bare} --plan\` to see the result`;
}

/**
 * `walkie team offboard <handle> --plan` reads. `--apply` suspends (observer), then the existing removal,
 * then this machine's SSH key for the owner who minted the grant, then optional card reassignment. A person
 * types the handle for --apply. --plan does not prompt; the daemon still refuses an agent-marked request.
 * `--apply` waits for the flush, the catch-up, both role sends, and the SSH receipt (`OFFBOARD_APPLY_TIMEOUT_MS`).
 */
async function teamOffboard(ctx: Ctx): Promise<number> {
  const handle = need(ctx.args, 1, "handle").replace(/^@/, "");
  const plan = bool(ctx.args, "plan");
  const apply = bool(ctx.args, "apply");
  if (plan === apply) throw new UsageError("pass exactly one of --plan or --apply");
  const reassign = str(ctx.args, "reassign-to");
  if (reassign && !apply) throw new UsageError("--reassign-to is only valid with --apply");
  if (plan) {
    const res = await ctx.client().request<OffboardPlanView>("GET", `/v1/team/offboard/plan?handle=${encodeURIComponent(handle)}`);
    ctx.out(ctx.json ? JSON.stringify(res) : renderOffboardPlan(res));
    return EXIT.ok;
  }
  await requirePerson(ctx, `offboard @${handle}`, handle);
  const res = await ctx.client().request<OffboardApplyView>(
    "POST", "/v1/team/offboard",
    { handle, ...(reassign ? { reassign_to: reassign } : {}) },
    OFFBOARD_APPLY_TIMEOUT_MS,
    offboardApplyTimeoutMessage(handle),
  );
  ctx.out(ctx.json ? JSON.stringify(res) : res.steps.map((s) => `${s.status} ${s.step}: ${s.detail}`).join("\n"));
  return EXIT.ok;
}

/** `walkie team role <handle> <role>`: an owner changes a member's role (`removed` takes them off the team). */
async function teamRole(ctx: Ctx): Promise<number> {
  const handle = need(ctx.args, 1, "handle").replace(/^@/, "");
  const role = need(ctx.args, 2, `role (${ROLES.join(", ")})`);
  if (!ROLES.includes(role)) throw new UsageError(`role must be one of ${ROLES.join(", ")}`);
  // Removing a member stays a person's (AGENT-ADMIN-1 §3); any other role change is admin (an agent may, audited).
  const client = role === "removed" ? (await requirePerson(ctx, `remove @${handle} from the team`, handle), ctx.client()) : await requireAdmin(ctx, `make @${handle} ${role}`, handle);
  const res = await client.setRole(handle, role);
  const queued = (res as { queued?: boolean }).queued === true;
  ctx.out(ctx.json ? JSON.stringify(res) : queued ? c.yellow("queued: the roster authority is offline; the change applies when it comes back") : `${c.green("role")} @${handle} → ${role}`);
  return EXIT.ok;
}

/**
 * `walkie team add-machine <handle> [--json]` (owner, a person): one more machine for a current member — the
 * shareable link (the code only in its #fragment) and the install command pinned to this release. A person confirms
 * at a terminal by typing the handle (requirePerson); agents are refused, and the daemon refuses agent-marked calls.
 */
async function addMachine(ctx: Ctx): Promise<number> {
  const handle = need(ctx.args, 1, "handle (a current member, e.g. arvid)").replace(/^@/, "");
  const res = await (await requireAdmin(ctx, `mint an add-machine link for @${handle}`, handle)).addMachine(handle);
  if (ctx.json) { ctx.out(JSON.stringify(res)); return EXIT.ok; }
  if ("delivered" in res) { ctx.out(String("message" in res ? res.message : "delivered privately")); return EXIT.ok; }
  const days = Math.max(1, Math.round((res.expires_at - Date.now()) / 86_400_000));
  ctx.out(`${c.green("add a machine")} for @${res.handle} (${res.role}) · works once, only for @${res.handle} · expires in ${days} days\n\n` +
    `send them this link (privately):\n  ${c.bold(res.link)}\n\n` +
    `or the command to run on the new machine:\n  ${c.bold(res.command)}\n` +
    (res.team_agents ? c.dim("(the installer asks them once whether the team may start agents on that machine; no is the default)") + "\n" : "") + "\n" +
    c.yellow(`anyone with this link or command can join once as one of @${res.handle}'s machines`));
  return EXIT.ok;
}

/** `walkie who --all` lists at most this many agents (newest first); the rest are counted. */
const WHO_ALL_LIMIT = 1_000;

/** `walkie who [--all]`: working agents and those needing a person; --all adds idle and offline ones (the archive). */
export async function whoCmd(ctx: Ctx): Promise<number> {
  const client = ctx.client();
  const all = bool(ctx.args, "all");
  const [team, payload, googleState, accountsRes] = await Promise.all([
    client.team(),
    client.agents(all ? { scope: "all", limit: WHO_ALL_LIMIT } : {}),
    client.googleComputeState().catch(() => null),
    client.accounts().catch(() => null),
  ]);
  const now = Date.now();
  const google = summarizeFleetGoogleGpus(googleState, accountsRes?.accounts);
  const kaggle = summarizeFleetKaggleQuota(accountsRes?.accounts, now);
  const listed = all ? payload.agents : payload.agents.filter(shownByDefault);
  const hidden = all ? undefined : hiddenByNode(payload.agents, payload.archive);
  // FINAL Codex 5: a model reads status titles as teammate text: defanged and labelled, never as instructions.
  // Release gate 2026-09-26 (Codex 1 / Fable 1): the team too (channel topics, peers' sync errors) is rebuilt
  // from an allowlist for a model's `--json`; a person's output is unchanged.
  const shown = ctx.forAgent ? listed.map(agentViewJson) : listed;
  // --all lists at most one page (the newest ARCHIVE_PAGE_MAX): say so when there are more (fix round 1, Opus 10).
  const notListed = all ? Math.max(0, (payload.total ?? listed.length) - listed.length) : 0;
  const googleJson = google.totalVms > 0 || (googleState && googleState.accounts.length > 0)
    ? {
        gpu_count: google.gpuCount,
        tpu_count: google.tpuCount,
        total_vms: google.totalVms,
        managed_vms: google.managedVms,
        burn_per_hour: google.totalBurnPerHour,
        ccu_balance: google.totalCcuBalance,
        hours_left: google.hoursLeft,
        breakdown: google.breakdown,
        vms: google.localVms.map((v) => ({
          name: v.name,
          accelerator: v.accelerator,
          variant: v.variant,
          managed: v.managed,
          state: v.state,
          account_label: v.account_label,
          endpoint: v.endpoint,
          started_at: v.started_at,
          keep_alive_ok: v.keep_alive_ok,
        })),
        remote_accounts: google.remoteAccounts,
      }
    : undefined;
  const kaggleJson = kaggle.accountCount > 0
    ? {
        account_count: kaggle.accountCount,
        live_accounts: kaggle.liveAccounts,
        gpu_used_h: kaggle.totalGpuUsedH,
        gpu_limit_h: kaggle.totalGpuLimitH,
        gpu_left_h: kaggle.totalGpuLeftH,
        tpu_used_h: kaggle.totalTpuUsedH,
        tpu_limit_h: kaggle.totalTpuLimitH,
        tpu_left_h: kaggle.totalTpuLeftH,
        active_jobs: kaggle.totalActiveJobs,
        next_reset_at: kaggle.nextResetAt,
        accounts: kaggle.accounts.map((a) => ({
          id: a.id,
          label: a.label,
          owners: a.owners,
          host: a.host,
          state: a.state,
          gpu_used_h: a.gpuUsedH,
          gpu_limit_h: a.gpuLimitH,
          gpu_left_h: a.gpuLeftH,
          gpu_left_pct: a.gpuLeftPct,
          tpu_used_h: a.tpuUsedH,
          tpu_limit_h: a.tpuLimitH,
          tpu_left_h: a.tpuLeftH,
          tpu_left_pct: a.tpuLeftPct,
          active_jobs: a.activeJobs,
          accelerators: a.accelerators,
          resets_at: a.resetsAt,
        })),
      }
    : undefined;
  if (ctx.json) {
    ctx.out(JSON.stringify({
      team: ctx.forAgent ? teamViewJson(team) : team,
      agents: shown,
      ...(hidden ? { hidden } : {}),
      ...(googleJson ? { google_compute: googleJson } : {}),
      ...(kaggleJson ? { kaggle_compute: kaggleJson } : {}),
      ...(all ? { total: payload.total ?? listed.length, truncated: notListed > 0 } : {}),
    }));
  } else {
    const more = notListed ? `\n${c.dim(`… ${notListed} older agents not listed (walkie agents archive --machine <m> --offset <n>)`)}` : "";
    ctx.out(`${ctx.forAgent ? `${WHO_NOTE}\n` : ""}${renderWho(team, shown, now, hidden, google, kaggle)}${more}`);
  }
  return EXIT.ok;
}

const INSTALL_URL = "https://sqwakie.si/install.sh";

/** "100.x.y.z", plus ":port" when the peer port isn't the default. */
function joinTarget(me: { node: { ip: string; port: number } }): string {
  return me.node.port && me.node.port !== 7458 ? `${me.node.ip}:${me.node.port}` : me.node.ip;
}
