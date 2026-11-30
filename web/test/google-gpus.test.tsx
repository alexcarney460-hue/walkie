import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountView, AgentState, AgentView, NodeView, TeamView } from "../src/api/types.ts";
import type { State } from "../src/state/reducer.ts";
import { summarizeGoogleGpus, type GoogleComputeState } from "../../src/protocol/google-compute.ts";
import { go, installWindow } from "./window-stub.ts";

const hadWindow = "window" in globalThis;
const hadDocument = "document" in globalThis;
installWindow();
const inert: unknown = new Proxy(() => inert, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : k === "then" ? undefined : inert),
  apply: () => undefined,
});
(globalThis as { document?: unknown }).document ??= inert;
afterAll(() => {
  if (!hadWindow) delete (globalThis as { window?: unknown }).window;
  if (!hadDocument) delete (globalThis as { document?: unknown }).document;
});

let mod: {
  MissionControl: (p?: { home?: boolean }) => ReactNode;
  GoogleGpusSection: (p: { summary: ReturnType<typeof summarizeGoogleGpus>; now: number }) => ReactNode;
  StaticStore: (p: { state: State; children: ReactNode }) => ReactNode;
  initialState: State;
};
beforeAll(async () => {
  const [mc, gg, st, rd] = await Promise.all([
    import("../src/views/mission/MissionControl.tsx"),
    import("../src/components/GoogleGpusSection.tsx"),
    import("../src/state/store.tsx"),
    import("../src/state/reducer.ts"),
  ]);
  mod = {
    MissionControl: mc.MissionControl,
    GoogleGpusSection: gg.GoogleGpusSection,
    StaticStore: st.StaticStore,
    initialState: rd.initialState,
  };
});

const NOW = Date.now();
const NODE: NodeView = {
  node_id: "n1", handle: "maren", hostname: "maren-mbp", ip: "100.64.0.1",
  online: true, last_seen: NOW, rtt_ms: 0, self: true, sync: { behind: 0, last_sync: NOW },
};
const TEAM: TeamView = {
  id: "t", name: "harbor", authority: "n1", channels: [], nodes: [NODE], plan: undefined as never,
  members: [{ login: "maren@x", handle: "maren", role: "owner", display_name: "Maren" }],
};
const row = (agent: string, state: AgentState, over: Partial<AgentView["status"]> = {}, extra: Partial<AgentView> = {}): AgentView => ({
  id: `maren/maren-mbp/${agent}`, handle: "maren", node: "n1", hostname: "maren-mbp", agent,
  status: { agent, state, runtime: "other", runtime_name: "gemini", ...over },
  updated_at: NOW - 10_000, machine_online: true, effective_state: state, archived: false, ...extra,
});

const GOOGLE_ACCOUNT: AccountView = {
  key: "maren:0123456789abcdef01234567",
  id: "0123456789abcdef01234567",
  provider: "google",
  label: "ma***@ex***.test",
  plan: "AI Ultra",
  owners: ["maren"],
  claimed_by: [],
  machines: [{
    node_id: "n1", hostname: "maren-mbp", handle: "maren", online: true, self: true,
    agents: ["agy-111111"],
    usage: { at: NOW, state: "ok", reason: null, source: "api", windows: [], until: null },
    compute: {
      ccu_balance: 2452.2, burn_per_hour: 15.86, active_vms: 3,
      eligible_gpus: ["H100", "A100", "G4", "L4", "T4"], eligible_tpus: ["V6E1"],
      active_accelerators: ["G4", "L4", "L4"],
    },
  }],
  usage: { at: NOW, state: "ok", reason: null, source: "api", windows: [], until: null },
  usage_host: "maren-mbp",
  last_seen: NOW,
  compute: {
    ccu_balance: 2452.2, burn_per_hour: 15.86, active_vms: 3,
    eligible_gpus: ["H100", "A100", "G4", "L4", "T4"], eligible_tpus: ["V6E1"],
    active_accelerators: ["G4", "L4", "L4"],
  },
};

test("MissionControl renders engaged Google GPUs tile, lede, section, and sub-agent counts", () => {
  go("#/mission");
  const agents = [
    row("agy-111111", "working", { title: "Lead agent" }, { subagents: { working: 1, live: 1 } }),
    row("agy-111111.sub123456789", "working", { parent: "agy-111111", subagent_type: "research", title: "Audit workers" }),
  ];
  const state: State = {
    ...mod.initialState,
    phase: "ready",
    team: TEAM,
    nodes: [NODE],
    me: { handle: "maren", role: "owner" } as State["me"],
    agents,
    accounts: [GOOGLE_ACCOUNT],
    archive: [],
  };
  const out = renderToStaticMarkup(<mod.StaticStore state={state}><mod.MissionControl /></mod.StaticStore>);
  expect(out).toContain("2 agents working");
  expect(out).toContain("1 sub-agent");
  expect(out).toContain("3 Google GPUs engaged");
  expect(out).toContain("1× G4 · 2× L4");
  expect(out).toContain('data-testid="summary-google-gpus"');
  expect(out).toContain('data-testid="google-gpus-section"');
  expect(out).toContain("15.86 CCU/h");
  expect(out).toContain("2,452.2 CCUs");
  expect(out).toContain("2 working · 1 sub");
});

test("GoogleGpusSection renders local managed Colab VM cards with accelerator, keep-alive, and actions", () => {
  const local: GoogleComputeState = {
    at: NOW,
    accounts: [{
      id: "0123456789abcdef01234567", label: "ma***@ex***.test", plan: "AI Ultra", source: "vault", state: "ok",
      ccu_balance: 2452.2, burn_per_hour: 15.86, hours_left: 154.6, assignments_count: 2,
      eligible_gpus: ["G4", "L4"], eligible_tpus: [], checked_at: NOW, error: null,
    }],
    vms: [
      {
        id: "gc_1", name: "worker-g4", account_id: "0123456789abcdef01234567", account_label: "ma***@ex***.test",
        endpoint: "gpu-g4-s-asso1c1", accelerator: "G4", variant: "GPU", machine_shape: "STANDARD",
        managed: true, state: "running", started_at: NOW - 3600_000, last_activity_at: NOW,
        idle_minutes: 0, keep_alive_ok: true, last_keep_alive_at: NOW - 30_000, last_error: null, colab_cli_session: null,
      },
      {
        id: "gc_2", name: "worker-l4-train", account_id: "0123456789abcdef01234567", account_label: "ma***@ex***.test",
        endpoint: "gpu-l4-s-ass1a0", accelerator: "L4", variant: "GPU", machine_shape: "STANDARD",
        managed: true, state: "running", started_at: NOW - 1800_000, last_activity_at: NOW,
        idle_minutes: 60, keep_alive_ok: true, last_keep_alive_at: NOW - 30_000, last_error: null, colab_cli_session: null,
      },
    ],
    total_ccu_balance: 2452.2,
    total_burn_per_hour: 15.86,
    active_vms: 2,
    managed_vms: 2,
  };
  const summary = summarizeGoogleGpus(local);
  const html = renderToStaticMarkup(<mod.GoogleGpusSection summary={summary} now={NOW} />);
  expect(html).toContain('data-testid="google-gpu-worker-g4"');
  expect(html).toContain('data-testid="google-gpu-worker-l4-train"');
  expect(html).toContain("1× G4 · 1× L4");
  expect(html).toContain("Managed");
  expect(html).toContain("keep-alive ok");
  expect(html).toContain("Keep alive");
  expect(html).toContain("Stop");
});
