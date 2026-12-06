import { useCallback, useEffect, useMemo, useState } from "react";
import { Archive as ArchiveIcon, ArrowUpRight, ChevronRight, Laptop, Server } from "lucide-react";
import type { AgentState, AgentView, ArchiveCount, NodeView, SeatsView } from "../../api/types.ts";
import { ErrorBoundary } from "../../components/ErrorBoundary.tsx";
import { PageHeader } from "../../components/Shell.tsx";
import { ModelServerLoad } from "../../components/MachineStats.tsx";
import { Avatar, CopyCommand, EmptyState, StatePill, hueVar } from "../../components/primitives.tsx";
import { STATE_LABEL, STATE_RANK, askBody, canAnswer, displayName, hueFor, machineHue, needsAttention } from "../../lib/format.ts";
import { getRoute, hrefFor, navigate } from "../../lib/route.ts";
import { ago, useCoarseNow, useNow } from "../../lib/time.ts";
import { useStore } from "../../state/store.tsx";
import { displayStoredText } from "../../../../src/protocol/display-text.ts";
import { archiveCountText, hiddenByNode, isArchived, shownByDefault } from "../../../../src/protocol/agent-roster.ts";
import { ActivityFeed } from "./ActivityFeed.tsx";
import { accountForAgent, AccountsRow } from "../../components/Accounts.tsx";
import { HomeTop } from "../home/Home.tsx";
import type { AccountView } from "../../api/types.ts";
import { AgentGroupView, groupAgents } from "./Subagents.tsx";
import { ArchiveView } from "./Archive.tsx";
import { rentalForNode, useCompute, type ComputeSnapshot } from "../../api/compute.ts";
import { AddComputeButton, AddComputeSheet, ComputeOnAuthority, CreditButton, authorityHost, computeAction } from "../compute/AddComputeSheet.tsx";
import { RentedChip } from "../compute/RentedChip.tsx";
import { projectCounts } from "../../lib/project-counts.ts";
import { useProjects } from "../../state/projects.ts";
import { api } from "../../api/client.ts";
import { LocalLagBanner, type LocalLag } from "./LocalLagBanner.tsx";
import { UnreachedNotice } from "./UnreachedBanner.tsx";
import { isCloudAgent } from "../../../../src/protocol/guest-cloud.ts";
import { FleetCapacityBadge, useSeatSnapshot } from "../../components/FleetCapacity.tsx";
import { useGoogleCompute } from "../../api/google-compute.ts";
import { GoogleGpusSection } from "../../components/GoogleGpusSection.tsx";
import { KaggleQuotaSection } from "../../components/KaggleQuotaPanel.tsx";
import { summarizeFleetGoogleGpus, type EngagedGoogleSummary } from "../../../../src/protocol/google-compute.ts";

/** Mission Control shows working agents and those needing a person; the strip narrows it to one of those. */
type StateFilter = "all" | "working" | "waiting" | "blocked";

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function sortAgents(list: AgentView[]): AgentView[] {
  return [...list].sort((a, b) => STATE_RANK[a.effective_state] - STATE_RANK[b.effective_state] || a.agent.localeCompare(b.agent));
}

function matches(a: AgentView, f: StateFilter): boolean {
  return f === "all" ? shownByDefault(a) : a.effective_state === f;
}
function matchesCloud(a: AgentView, f: StateFilter): boolean {
  return f === "all" || a.effective_state === f;
}

/** The live roster split: what Mission Control shows, and per machine what waits in the archive. */
export function useRosterSplit(): { shown: AgentView[]; cloud: AgentView[]; hidden: ArchiveCount[]; archivedTotal: number } {
  const { agents, archive } = useStore();
  const now = Math.floor(useNow() / 30_000) * 30_000; // re-split every 30 s, not every render tick
  return useMemo(() => {
    // An agent the stream sent as live can have aged into the archive since (no new status announces that).
    const live = agents.map((a) => (isArchived(a, now) ? { ...a, archived: true } : a));
    const hidden = hiddenByNode(live, archive);
    return { shown: live.filter(shownByDefault), cloud: live.filter(isCloudAgent), hidden, archivedTotal: hidden.reduce((n, h) => n + h.idle + h.offline, 0) };
  }, [agents, archive, now]);
}

function ProjectCountStrip({ shown }: { shown: readonly AgentView[] }) {
  const { projects, status } = useProjects();
  if (status !== "ready") return null;
  return (
    <ErrorBoundary scope="item" name="project counts" resetKeys={[shown, projects]}>
      <ProjectCounts shown={shown} projects={projects} />
    </ErrorBoundary>
  );
}

function ProjectCounts({ shown, projects }: { shown: readonly AgentView[]; projects: ReturnType<typeof useProjects>["projects"] }) {
  const counts = useMemo(() => projectCounts(shown, projects), [shown, projects]);
  if (!counts.length) return null;
  return (
    <ul className="project-counts" aria-label="Projects agents are working on" data-testid="project-counts">
      {counts.map((item) => {
        const label = `${item.name}${item.prefix ? ` (${item.prefix})` : ""}: ${plural(item.count, "agent")}`;
        return (
          <li key={item.channel ?? "none"} className={`chip project-count-chip${item.channel ? "" : " is-unmatched"}`} title={label}>
            <span className="sr-only">{label}</span>
            <span className="project-count-name" aria-hidden="true">{item.name}</span>
            <span className="project-count-n tnum" aria-hidden="true">{item.count}</span>
          </li>
        );
      })}
    </ul>
  );
}

function SummaryStrip({
  agents,
  nodes,
  google,
  onPick,
  active,
}: {
  agents: AgentView[];
  nodes: NodeView[];
  google: EngagedGoogleSummary;
  onPick: (f: StateFilter) => void;
  active: StateFilter;
}) {
  const count = (s: AgentState) => agents.filter((a) => a.effective_state === s).length;
  const workingSubs = agents.filter((a) => a.effective_state === "working" && !!a.status.parent && a.status.parent !== "seats").length;
  const online = nodes.filter((n) => n.online).length;
  const hasGpus = google.totalVms > 0;
  const gpuCount = google.acceleratorCount > 0 ? google.acceleratorCount : google.totalVms;
  const gpuLabel = google.gpuCount > 0 && google.tpuCount === 0
    ? (google.gpuCount === 1 ? "Google GPU" : "Google GPUs")
    : google.tpuCount > 0 && google.gpuCount === 0
      ? (google.tpuCount === 1 ? "Google TPU" : "Google TPUs")
      : "Google compute";
  const jumpToGpus = () => document.getElementById("google-gpus")?.scrollIntoView({ behavior: "smooth", block: "start" });
  const stats: Array<{ id: StateFilter; n: number; label: string; tone: string; sub?: string }> = [
    { id: "working", n: count("working"), label: STATE_LABEL.working, tone: "working", ...(workingSubs > 0 ? { sub: plural(workingSubs, "sub-agent") } : {}) },
    { id: "waiting", n: count("waiting"), label: STATE_LABEL.waiting, tone: "waiting" },
    { id: "blocked", n: count("blocked"), label: STATE_LABEL.blocked, tone: "blocked" },
  ];
  return (
    <div className={`summary${hasGpus ? " has-google-gpus" : ""}`} role="group" aria-label="Show only">
      {stats.map((s) => (
        <button
          key={s.id}
          type="button"
          className={`summary-stat tone-${s.tone} ${active === s.id ? "is-active" : ""} ${s.n === 0 ? "is-zero" : ""}`}
          onClick={() => onPick(active === s.id ? "all" : s.id)}
          aria-pressed={active === s.id}
        >
          <span className="summary-n tnum">{s.n}</span>
          <span className="summary-label"><span className="summary-dot" aria-hidden="true" />{s.label}</span>
          {s.sub && <span className="summary-sub tnum">{s.sub}</span>}
        </button>
      ))}
      <div className="summary-stat summary-static">
        <span className="summary-n tnum">{online}<span className="summary-of">/{nodes.length}</span></span>
        <span className="summary-label">machines online</span>
      </div>
      {hasGpus && (
        <button
          type="button"
          className="summary-stat tone-working summary-gpus"
          onClick={jumpToGpus}
          data-testid="summary-google-gpus"
        >
          <span className="summary-n tnum">{gpuCount}</span>
          <span className="summary-label"><span className="summary-dot" aria-hidden="true" />{gpuLabel}</span>
          {google.breakdownText && <span className="summary-sub tnum">{google.breakdownText}</span>}
        </button>
      )}
    </div>
  );
}

/** Open asks for you that no listed agent's row already offers (a person's ask, an agent that isn't waiting). */
function useAsksForMe(agents: AgentView[]) {
  const { asks, me, agents: roster } = useStore();
  const now = useNow();
  return asks.filter((v) => canAnswer(v, me?.handle ?? null, roster, now)
    && !agents.some((a) => v.ask.author.agent === a.agent && v.ask.author.node === a.node));
}

/**
 * At the top when anything needs the person (LIVE-3, Opus r1 UX): the Needs you section sits below every machine's
 * working agents, which on a busy fleet is far down. One line with the count; it jumps to the section.
 */
function NeedsYouBanner({ agents }: { agents: AgentView[] }) {
  const forMe = useAsksForMe(agents);
  const n = agents.length + forMe.length;
  if (!n) return null;
  const jump = () => document.querySelector(".attention")?.scrollIntoView({ behavior: "smooth", block: "start" });
  return (
    <button type="button" className="needs-banner" onClick={jump} data-testid="needs-you-banner">
      <span className="needs-banner-dot" aria-hidden="true" />
      <span>Needs you <span className="tnum">({n})</span></span>
      <span className="needs-banner-go muted">Jump to it</span>
    </button>
  );
}

function AttentionList({ agents, onOpen }: { agents: AgentView[]; onOpen: (id: string) => void }) {
  const { asks, team } = useStore();
  const now = useNow();
  const forMe = useAsksForMe(agents);
  if (!agents.length && !forMe.length) return null;
  return (
    <section className="attention" aria-labelledby="attention-h">
      <h2 className="section-title" id="attention-h">Needs you <span className="section-count tnum">{agents.length + forMe.length}</span></h2>
      {forMe.length > 0 && (
        <a className="attention-asks" href={hrefFor({ view: "asks" })} data-testid="attention-asks">
          <span className="tnum">{forMe.length}</span> open {forMe.length === 1 ? "ask" : "asks"} for you
          <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden="true" />
        </a>
      )}
      {agents.length > 0 && <ul className="attention-list">
        {agents.map((a) => {
          const openAsk = asks.find((v) => v.state === "open" && v.ask.author.agent === a.agent && v.ask.author.node === a.node && askBody(v.ask).expires_at > now);
          return (
            <ErrorBoundary key={a.id} scope="item" as="li" name={`agent ${a.agent} needing you`} resetKeys={[a, openAsk, team?.members]}>
              <li className={`attention-row is-${a.effective_state}`}>
                <button type="button" className="attention-main" onClick={() => onOpen(a.id)}>
                  <StatePill state={a.effective_state} />
                  <span className="attention-who">
                    <span className="mono">{a.agent}</span>
                    <span className="muted"> · {displayName(team?.members, a.handle).split(" ")[0]} · {a.hostname}</span>
                  </span>
                  <span className="attention-title truncate">{a.status.title ? displayStoredText(a.status.title) : a.status.title}</span>
                  <span className="attention-time tnum muted">{ago(a.updated_at, now)}</span>
                </button>
                <span className="attention-cta-slot">
                  {openAsk && (
                    <a className="btn btn-sm attention-cta" href={hrefFor({ view: "asks" })}>
                      Answer ask <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden="true" />
                    </a>
                  )}
                </span>
              </li>
            </ErrorBoundary>
          );
        })}
      </ul>}
    </section>
  );
}

function ArchiveLink({ node, count }: { node: NodeView; count: ArchiveCount | undefined }) {
  const text = count ? archiveCountText(count) : "";
  if (!text) return null;
  return (
    <a className="machine-archive" href={hrefFor({ view: "agents", tab: "archive", machine: node.hostname })} data-testid={`archive-link-${node.hostname}`}>
      <ArchiveIcon size={12} strokeWidth={1.75} aria-hidden="true" />
      <span className="tnum">{text}</span>
      <span>in the archive</span>
      <ChevronRight size={12} strokeWidth={1.75} aria-hidden="true" />
    </a>
  );
}

function MachineBlock({ node, agents, hidden, accounts, onOpen, filtered, compute, owner, seats, now }: {
  node: NodeView; agents: AgentView[]; hidden: ArchiveCount | undefined; accounts: AccountView[]; onOpen: (id: string) => void; filtered: boolean;
  compute: ComputeSnapshot; owner: boolean; seats: SeatsView | null; now: number;
}) {
  const rental = rentalForNode(compute.state, node.node_id);
  const Icon = /mbp|air|x1|laptop|studio|macbook/.test(node.hostname) ? Laptop : Server;
  const sync = !node.online ? (node.sync.error ?? "unreachable") : node.sync.behind > 0 ? `syncing, ${node.sync.behind} behind` : "in sync";
  const known = agents.length + (hidden ? hidden.idle + hidden.offline : 0);
  const working = agents.filter((a) => a.effective_state === "working").length;
  const workingSubs = agents.filter((a) => a.effective_state === "working" && !!a.status.parent && a.status.parent !== "seats").length;
  return (
    <div className={`machine ${node.online ? "" : "is-offline"}`} data-testid={`machine-${node.hostname}`} style={hueVar("--mh", machineHue(node.hostname))}>
      <div className="machine-head">
        <Icon size={14} strokeWidth={1.75} aria-hidden="true" className="machine-icon" />
        <a className="machine-name mono" href={hrefFor({ view: "machine", node: node.node_id })}>{node.hostname}</a>
        {node.self && <span className="chip">this machine</span>}
        {rental && <RentedChip rental={rental} quotes={compute.quotes} canStop={owner} />}
        <span className={`machine-live tnum${working ? " is-on" : ""}`} data-testid={`machine-live-${node.hostname}`}>
          {working} working{workingSubs > 0 ? ` · ${workingSubs} sub` : ""}
        </span>
        <span className={`dot ${node.online ? "dot-on" : "dot-off"}`} aria-hidden="true" />
        <span className="machine-stat tnum">{node.online ? (node.self ? "local" : `${node.rtt_ms ?? "?"} ms`) : "offline"}</span>
        <span className={`machine-stat ${node.online && node.sync.behind > 0 ? "is-warn" : ""} ${!node.online ? "is-bad" : ""}`}>{sync}</span>
        <FleetCapacityBadge node={node} accounts={accounts} seats={seats} now={now} />
      </div>
      {!!node.stats?.model_servers?.length && <p className="machine-quiet"><ModelServerLoad stats={node.stats} /></p>}
      {agents.length > 0 && (
        <div className="agent-grid">
          {groupAgents(agents).map((g) => <AgentGroupView key={g.agent.id} group={g} account={accountForAgent(accounts, g.agent)} onOpen={onOpen} />)}
        </div>
      )}
      {agents.length === 0 && !filtered && known > 0 && <p className="machine-quiet">Nothing working on this machine right now.</p>}
      {agents.length === 0 && !filtered && known === 0 && (
        <div className="machine-empty">
          <span>No agents reporting from this machine.</span>
          <CopyCommand command="walkie hooks install claude" />
        </div>
      )}
      <ArchiveLink node={node} count={hidden} />
    </div>
  );
}

type GuestListing = Awaited<ReturnType<typeof api.guests>>["guests"][number];
function UnreportedGuest({ guest, killed, refresh }: { guest: GuestListing; killed: boolean; refresh: () => void }) {
  const [error, setError] = useState(false);
  const now = useNow();
  return (
    <div className="agent-card is-offline" data-testid={`guest-unreported-${guest.agent}`}>
      <span className="agent-card-top"><span className="agent-name mono">{guest.agent}</span><span className="chip">self-report pending</span><span className="agent-card-spacer" /><StatePill state="offline" /></span>
      <span className="agent-title">No recent report from this cloud agent.</span>
      <span className="agent-meta">{guest.cards.length ? guest.cards.map((card) => card.key).join(", ") : "Assignment removed"}</span>
      <span className="agent-foot"><span className="agent-activity mono">{guest.lastReportAt ? `Last report ${ago(guest.lastReportAt, now)} ago` : "No report received"} · current state unverified</span></span>
      <button type="button" className="btn btn-sm" disabled={guest.revoked || killed} onClick={() => {
        void api.revokeGuest(guest.agent).then(refresh).catch(() => setError(true));
      }}>{guest.revoked ? "Access revoked" : killed ? "Guest access off" : "Revoke Sqwakie access"}</button>
      {error && <span role="alert">Could not revoke access.</span>}
    </div>
  );
}

/** The live agent view. As Home (`home`), it opens with what needs the person and project progress, and ends with the accounts strip. */
export function MissionControl({ home = false }: { home?: boolean } = {}) {
  const route = getRoute();
  const tab = route.tab === "archive" ? "archive" : "live";
  const { shown, cloud, hidden, archivedTotal } = useRosterSplit();
  const { me, team, nodes, accounts } = useStore();
  const compute = useCompute(me?.role === "owner");
  const [renting, setRenting] = useState(false);
  const [localLag, setLocalLag] = useState<LocalLag | null>(null);
  const now = useNow();
  useEffect(() => {
    let active = true;
    const refresh = () => { void api.peers().then((res) => { if (active) setLocalLag(res.local_lag ?? null); }).catch(() => {}); };
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  const closeRenting = useCallback(() => setRenting(false), []);
  return (
    <div className="mission">
      <div className="mission-main">
        <PageHeader title={home ? "Home" : "Agents and machines"} actions={me?.role === "owner" && computeAction(compute) === "rent"
          ? compute.authorityRequired
            ? <ComputeOnAuthority host={authorityHost(nodes, team?.authority)} />
            : <AddComputeButton onOpen={() => setRenting(true)} />
          : me?.role === "owner" && computeAction(compute) === "credit" ? <CreditButton onOpen={() => setRenting(true)} /> : undefined} />
        <LocalLagBanner lag={localLag} now={now} />
        <UnreachedNotice />
        {home && tab === "live" && <ErrorBoundary scope="item" name="Home"><HomeTop /></ErrorBoundary>}
        {tab === "live" && <ProjectCountStrip shown={shown} />}
        <nav className="tabs" role="tablist" aria-label="Agents">
          <a role="tab" aria-selected={tab === "live"} href={hrefFor({ view: home ? "home" : "agents" })} className={tab === "live" ? "tab-link is-on" : "tab-link"}>Live</a>
          <a role="tab" aria-selected={tab === "archive"} href={hrefFor({ view: home ? "home" : "agents", tab: "archive" })} className={tab === "archive" ? "tab-link is-on" : "tab-link"} data-testid="archive-tab">
            Archive <span className="seg-n tnum">{archivedTotal}</span>
          </a>
        </nav>
        {tab === "archive" ? <ArchiveView machine={route.machine} /> : <LiveView shown={shown} cloud={cloud} hidden={hidden} home={home} />}
        {home && tab === "live" && <ErrorBoundary scope="item" name="accounts" resetKeys={[accounts]}><AccountsRow accounts={accounts} now={now} /></ErrorBoundary>}
      </div>
      <ActivityFeed />
      {renting && <AddComputeSheet onClose={closeRenting} />}
    </div>
  );
}

function LiveView({ shown, cloud, hidden, home = false }: { shown: AgentView[]; cloud: AgentView[]; hidden: ArchiveCount[]; home?: boolean }) {
  const { team, nodes, me, accounts } = useStore();
  const seats = useSeatSnapshot();
  const now = useCoarseNow();
  const [guestRegistry, setGuestRegistry] = useState<Awaited<ReturnType<typeof api.guests>> | null>(null);
  const [guestControlError, setGuestControlError] = useState(false);
  const refreshGuests = useCallback(() => { void api.guests().then(setGuestRegistry).catch(() => setGuestRegistry(null)); }, []);
  const meNodeId = me?.node?.id;
  useEffect(() => { if (meNodeId) refreshGuests(); }, [meNodeId, refreshGuests]);
  const { state: googleState, refreshing: googleRefreshing, refresh: refreshGoogle } = useGoogleCompute(!!meNodeId);
  const google = useMemo(() => summarizeFleetGoogleGpus(googleState, accounts), [googleState, accounts]);
  const owner = me?.role === "owner";
  const compute = useCompute(owner);
  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [people, setPeople] = useState<string[]>([]);
  const open = useCallback((id: string) => navigate({ ...getRoute(), agent: id }), []);

  const members = useMemo(() => {
    const list = team?.members ?? [];
    return [...list].sort((a, b) => (a.handle === me?.handle ? -1 : b.handle === me?.handle ? 1 : 0));
  }, [team?.members, me?.handle]);

  const attention = useMemo(() => sortAgents(shown.filter((a) => needsAttention(a.effective_state) && (!people.length || people.includes(a.handle)))), [shown, people]);
  const filtering = stateFilter !== "all" || people.length > 0;
  const togglePerson = (h: string) => setPeople((p) => (p.includes(h) ? p.filter((x) => x !== h) : [...p, h]));
  const everyone = shown.length + hidden.reduce((n, h) => n + h.idle + h.offline, 0) + (guestRegistry?.guests.length ?? 0);

  const sections = members
    .filter((m) => !people.length || people.includes(m.handle))
    .map((m) => {
      const machines = nodes.filter((n) => n.handle === m.handle).map((n) => ({
        node: n,
        agents: sortAgents(shown.filter((a) => a.node === n.node_id && a.handle === m.handle && !isCloudAgent(a) && matches(a, stateFilter))),
        hidden: hidden.find((h) => h.node === n.node_id),
      }));
      const guests = sortAgents(cloud.filter((a) => a.handle === m.handle && matchesCloud(a, stateFilter)));
      const unreported = stateFilter === "all" && m.handle === me?.handle
        ? (guestRegistry?.guests ?? []).filter((guest) => !cloud.some((a) => a.node === guest.node && a.agent === guest.agent)) : [];
      const list = filtering ? machines.filter((x) => x.agents.length) : machines;
      return { member: m, machines: list, guests, unreported, working: shown.filter((a) => a.handle === m.handle).length };
    })
    .filter((s) => s.machines.length || s.guests.length || s.unreported.length || !filtering);
  const memberHandles = new Set(members.map((m) => m.handle));
  const other = sortAgents(shown.filter((a) => (!people.length || people.includes(a.handle)) && matches(a, stateFilter)
    && !(memberHandles.has(a.handle) && (isCloudAgent(a) || nodes.some((n) => n.node_id === a.node && n.handle === a.handle)))));

  const workingCount = shown.filter((a) => a.effective_state === "working").length;
  const workingSubCount = shown.filter((a) => a.effective_state === "working" && !!a.status.parent && a.status.parent !== "seats").length;

  return (
    <>
      <p className="mission-lede">
        {`${plural(workingCount, "agent")} working`}
        {workingSubCount > 0 && <> ({plural(workingSubCount, "sub-agent")})</>}
        {attention.length > 0 && <> · {attention.length} need{attention.length === 1 ? "s" : ""} you</>}
        {" "}on {plural(nodes.length, "machine")}
        {google.totalVms > 0 && <> · {google.headline}{google.breakdownText ? ` (${google.breakdownText})` : ""}</>}.
        {" "}Idle and ended agents are in the <a href={hrefFor({ view: "agents", tab: "archive" })}>Archive</a>.
      </p>
      <SummaryStrip agents={shown} nodes={nodes} google={google} active={stateFilter} onPick={setStateFilter} />
      {!home && <NeedsYouBanner agents={attention} />}
      {google.totalVms > 0 && (
        <ErrorBoundary scope="item" name="Google Colab GPUs" resetKeys={[google, now]}>
          <GoogleGpusSection summary={google} now={now} refreshing={googleRefreshing} onRefresh={refreshGoogle} />
        </ErrorBoundary>
      )}
      <ErrorBoundary scope="item" name="Kaggle Free Compute" resetKeys={[accounts, now]}>
        <KaggleQuotaSection accounts={accounts} now={now} />
      </ErrorBoundary>

      {members.length > 1 && (
        <div className="filters" role="toolbar" aria-label="Filter agents">
          <div className="people-filter" aria-label="People">
            {members.map((m) => {
              const on = people.includes(m.handle);
              return (
                <button key={m.handle} type="button" className={on ? "person-chip is-on" : "person-chip"} aria-pressed={on} onClick={() => togglePerson(m.handle)} title={m.display_name ?? m.handle}>
                  <Avatar handle={m.handle} name={m.display_name ?? m.handle} size={18} />
                  <span>{(m.display_name ?? m.handle).split(" ")[0]}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {everyone === 0 && !filtering ? (
        <EmptyState title="No agents are reporting yet" command="walkie hooks install claude">
          <p>
            Install the hooks on each machine and every Claude Code or Codex session shows up here. No tokens spent. Shared with your
            team: each session's state (working, idle, waiting, stuck, offline), runtime, model, machine, person, repo name and
            branch. Titles your agents set with <code>walkie_set_status</code> are shared; prompt text is not, unless{" "}
            <code>share_prompts</code> is on; commands, file names and notification text only with{" "}
            <code>share_activity</code> on; directory paths only with <code>share_paths</code> on (all off by default).
            Codex app / IDE sessions (<code>codex app-server</code>) are not discovered: they report when a turn ends and when they
            call <code>walkie_set_status</code>.
          </p>
        </EmptyState>
      ) : sections.length === 0 && other.length === 0 ? (
        <EmptyState title="Nothing matches these filters">
          <button type="button" className="btn btn-sm" onClick={() => { setStateFilter("all"); setPeople([]); }}>Clear filters</button>
        </EmptyState>
      ) : (
        sections.map(({ member, machines, guests, unreported, working }) => (
          <section key={member.handle} className="person" aria-labelledby={`p-${member.handle}`}>
            <header className="person-head" style={hueVar("--ph", hueFor(member.handle))}>
              <Avatar handle={member.handle} name={member.display_name ?? member.handle} size={26} />
              <h2 className="person-name" id={`p-${member.handle}`}>{member.display_name ?? member.handle}</h2>
              <span className="person-handle mono">@{member.handle}</span>
              {member.handle === me?.handle && <span className="chip">you</span>}
              <span className="person-meta tnum">{plural(working, "active agent")} · {plural(nodes.filter((n) => n.handle === member.handle).length, "machine")}</span>
            </header>
            {(guests.length > 0 || unreported.length > 0) && (
              <div className="machine cloud-group" data-testid={`cloud-${member.handle}`}>
                <div className="machine-head">
                  <span className="machine-name mono">Cloud · @{member.handle}</span><span className="chip">guest access</span>
                  {member.handle === me?.handle && guestRegistry && <button type="button" className="btn btn-sm" onClick={() => {
                    void api.setGuestKill(!guestRegistry.killed).then(refreshGuests).catch(() => setGuestControlError(true));
                  }}>{guestRegistry.killed ? "Enable guest access" : "Disable all guest access"}</button>}
                  {guestControlError && <span role="alert">Could not change guest access.</span>}
                </div>
                <div className="agent-grid">
                  {groupAgents(guests).map((group) => <AgentGroupView key={group.agent.id} group={group} onOpen={open} />)}
                  {unreported.map((guest) => (
                    <ErrorBoundary key={guest.id} scope="item" name={`guest ${guest.agent}`} resetKeys={[guest, guestRegistry?.killed]}>
                      <UnreportedGuest guest={guest} killed={guestRegistry?.killed ?? false} refresh={refreshGuests} />
                    </ErrorBoundary>
                  ))}
                </div>
              </div>
            )}
            {machines.length ? (
              machines.map(({ node, agents: list, hidden: h }) => (
                <ErrorBoundary key={node.node_id} scope="item" name={`machine ${node.hostname}`} resetKeys={[node, h, accounts, compute, owner, filtering, ...list]}>
                  <MachineBlock node={node} agents={list} hidden={h} accounts={accounts} onOpen={open} filtered={filtering} compute={compute} owner={owner} seats={seats} now={now} />
                </ErrorBoundary>
              ))
            ) : (
              <div className="machine-empty"><span>No machines joined yet.</span><CopyCommand command="walkie join <teammate-machine>" /></div>
            )}
          </section>
        ))
      )}

      {other.length > 0 && (
        <section className="person" aria-labelledby="other-agents-title">
          <header className="person-head"><h2 className="person-name" id="other-agents-title">Other</h2></header>
          <div className="machine"><div className="agent-grid">
            {groupAgents(other).map((group) => <AgentGroupView key={group.agent.id} group={group} account={accountForAgent(accounts, group.agent)} onOpen={open} />)}
          </div></div>
        </section>
      )}

      {!home && stateFilter === "all" && <AttentionList agents={attention} onOpen={open} />}
    </>
  );
}
