// Google account bundled compute manager (Google Colab CCUs & GPU/TPU VMs across all local + vaulted Google accounts).
//   - Discovers every Google account on this machine (vaulted ~/.walkie/vault/google/<id> + default ~/.config/colab-cli/token.json)
//   - Polls live CCU balance, hourly burn rate, eligible GPUs/TPUs, and live server VM assignments
//   - Multi-account smart VM launcher with automatic failover across Google accounts on 412 / 400 / 429 / 503
//   - Background keep-alive + idle auto-stop guard (never leaks idle GPU CCU burn!)
//   - Self-healing adopt + optional colab-cli sessions.json repair (recovers from hourly idle Jupyter kernel culls)
//   - Isolated per-invocation `colab --config <tmp> exec` runner so any vaulted Google account's VM can run code
// Never writes OAuth or proxy tokens to google-compute.json, API responses, logs, or Walkie events.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  buildAccountCompute,
  credHasColabScope,
  localColabTokenPath,
  readGoogleCredential,
  resolveGoogleAccessToken,
} from "../../accounts/adapters/google.ts";
import { renewGoogleAgyToken } from "../../accounts/vault/google-access.ts";
import { writeGoogleAgyVaultFiles } from "../../accounts/vault/google-home.ts";
import type { VaultSource } from "../../accounts/service.ts";
import { accountId, maskEmail } from "../../accounts/mask.ts";
import { writeDurable } from "../../accounts/store.ts";
import type { FetchLike } from "../../accounts/http.ts";
import type { Logger } from "../logger.ts";
import { HttpError } from "../http.ts";
import { scrubMessage } from "../../integrations/scrub.ts";
import { redactSecrets } from "../../protocol/safety.ts";
import type { AccountCompute, GoogleAccelerator } from "../../protocol/accounts.ts";
import {
  GOOGLE_IDLE_MINUTES_DEFAULT,
  GOOGLE_IDLE_MINUTES_MAX,
  type GoogleComputeAccountView,
  type GoogleComputeState,
  type GoogleComputeVmView,
  type GoogleVmAdoptReq,
  type GoogleVmAdoptRes,
  type GoogleVmExecReq,
  type GoogleVmExecRes,
  type GoogleVmKeepAliveReq,
  type GoogleVmKeepAliveRes,
  type GoogleVmShape,
  type GoogleVmStartReq,
  type GoogleVmStartRes,
  type GoogleVmStopReq,
  type GoogleVmStopRes,
  type GoogleVmVariant,
} from "../../protocol/google-compute.ts";
import {
  assignColabVm,
  fetchColabCcuInfo,
  fetchGoogleUserInfo,
  GoogleClientError,
  keepAliveColabVm,
  listColabAssignments,
  unassignColabVm,
  type ColabAssignment,
  type ColabCcuInfo,
  type GoogleOAuthCredential,
} from "./google-client.ts";

export const GOOGLE_COMPUTE_FILE = "google-compute.json";
export const GOOGLE_COMPUTE_TICK_MS = 60_000;
export const GOOGLE_COMPUTE_STATE_CACHE_MS = 20_000;
const EXEC_MAX_OUTPUT = 64 * 1024;

interface ManagedVmRecord {
  id: string;
  name: string;
  account_id: string;
  endpoint: string;
  accelerator: GoogleAccelerator;
  variant: GoogleVmVariant;
  machine_shape: GoogleVmShape;
  started_at: number;
  last_activity_at: number;
  idle_minutes: number;
  keep_alive_ok: boolean | null;
  last_keep_alive_at: number | null;
  last_error: string | null;
}

const ManagedVmSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  account_id: z.string().regex(/^[0-9a-f]{24}$/),
  endpoint: z.string().min(4).max(128),
  accelerator: z.enum(["NONE", "T4", "L4", "G4", "A100", "H100", "V5E1", "V6E1"]),
  variant: z.enum(["DEFAULT", "GPU", "TPU"]),
  machine_shape: z.enum(["STANDARD", "HIGH_RAM"]),
  started_at: z.number().int().nonnegative(),
  last_activity_at: z.number().int().nonnegative(),
  idle_minutes: z.number().int().min(0).max(GOOGLE_IDLE_MINUTES_MAX),
  keep_alive_ok: z.boolean().nullable().default(null),
  last_keep_alive_at: z.number().int().nonnegative().nullable().default(null),
  last_error: z.string().max(240).nullable().default(null),
});

const StoreSchema = z.object({
  version: z.literal(1),
  managed: z.array(ManagedVmSchema).default([]),
});

interface AccountSource {
  id: string;
  label: string;
  plan: string | null;
  source: "local" | "vault";
  cred: GoogleOAuthCredential;
  path: string;
  hasColabScope: boolean;
  vaultHome: { walkieHome: string; home: string } | null;
  agyVaultRaw?: string;
}

interface AccountProbe {
  src: AccountSource;
  accessToken: string | null;
  view: GoogleComputeAccountView;
  ccu: ColabCcuInfo | null;
  assignments: ColabAssignment[];
}

export interface GoogleComputeExecRunner {
  (opts: {
    colabBin: string;
    configPath: string;
    sessionName: string;
    code: string;
    timeoutS: number;
  }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface GoogleComputeOptions {
  home?: string;
  fetch?: FetchLike;
  clock?: () => number;
  tickMs?: number;
  stateCacheMs?: number;
  autostart?: boolean;
  onAccountCompute?: (accountId: string, compute: AccountCompute) => void;
  colabBin?: string | null;
  execRunner?: GoogleComputeExecRunner;
}

function defaultExecRunner(opts: {
  colabBin: string;
  configPath: string;
  sessionName: string;
  code: string;
  timeoutS: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = Bun.spawn(
      [opts.colabBin, "--config", opts.configPath, "exec", "-s", opts.sessionName, "--timeout", String(opts.timeoutS)],
      { stdin: new Blob([opts.code]), stdout: "pipe", stderr: "pipe" },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGKILL"); } catch { /* exited */ }
    }, (opts.timeoutS + 15) * 1000);
    Promise.all([
      new Response(proc.stdout).text().catch(() => ""),
      new Response(proc.stderr).text().catch(() => ""),
      proc.exited,
    ]).then(([stdout, stderr, exitCode]) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (exitCode ?? 1),
        stdout: stdout.slice(0, EXEC_MAX_OUTPUT),
        stderr: (timedOut ? `${stderr}\n[sqwakie] execution timed out after ${opts.timeoutS}s` : stderr).slice(0, EXEC_MAX_OUTPUT),
      });
    });
  });
}

function readColabCliSessionNames(home: string): Map<string, string> {
  const map = new Map<string, string>();
  const path = join(home, ".config", "colab-cli", "sessions.json");
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 512 * 1024) return map;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, { name?: unknown; endpoint?: unknown }>;
    if (!raw || typeof raw !== "object") return map;
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === "object" && typeof v.endpoint === "string" && v.endpoint) {
        map.set(v.endpoint, typeof v.name === "string" && v.name ? v.name : k);
      }
    }
  } catch { /* missing or unreadable */ }
  return map;
}

function syncColabCliSessionFile(home: string, sessionName: string, assignment: ColabAssignment): boolean {
  const dir = join(home, ".config", "colab-cli");
  const path = join(dir, "sessions.json");
  if (!existsSync(dir)) return false;
  let existing: Record<string, unknown> = {};
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed === "object") existing = parsed as Record<string, unknown>;
    }
  } catch {
    existing = {};
  }
  const prev = existing[sessionName] && typeof existing[sessionName] === "object"
    ? existing[sessionName] as Record<string, unknown>
    : {};
  existing[sessionName] = {
    name: sessionName,
    token: assignment.runtimeProxyInfo.token,
    url: assignment.runtimeProxyInfo.url,
    endpoint: assignment.endpoint,
    variant: assignment.variant,
    accelerator: assignment.accelerator,
    kernel_id: null,
    session_id: null,
    last_execution: prev.last_execution ?? null,
    running: null,
    keep_alive_pid: null,
  };
  writeDurable(path, JSON.stringify(existing, null, 2) + "\n");
  return true;
}

export class GoogleComputeService {
  private readonly home: string;
  private readonly fetchFn: FetchLike;
  private readonly clock: () => number;
  private readonly tickMs: number;
  private readonly stateCacheMs: number;
  private readonly file: string;
  private readonly onAccountCompute?: (accountId: string, compute: AccountCompute) => void;
  private readonly colabBin: string | null;
  private readonly execRunner: GoogleComputeExecRunner;
  private readonly managed = new Map<string, ManagedVmRecord>(); // keyed by endpoint
  private readonly localIdentityCache = new Map<string, { id: string; label: string }>();
  private cachedState: GoogleComputeState | null = null;
  private inflightState: Promise<GoogleComputeState> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopped = false;

  constructor(
    private readonly walkieHome: string,
    private readonly log: Logger,
    private readonly vault: VaultSource | null,
    opts: GoogleComputeOptions = {},
  ) {
    this.home = opts.home ?? homedir();
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.clock = opts.clock ?? Date.now;
    this.tickMs = opts.tickMs ?? GOOGLE_COMPUTE_TICK_MS;
    this.stateCacheMs = opts.stateCacheMs ?? GOOGLE_COMPUTE_STATE_CACHE_MS;
    this.file = join(walkieHome, GOOGLE_COMPUTE_FILE);
    this.onAccountCompute = opts.onAccountCompute;
    const localColab = join(this.home, ".local", "bin", "colab");
    this.colabBin = opts.colabBin !== undefined
      ? opts.colabBin
      : (Bun.which("colab") ?? (existsSync(localColab) ? localColab : null));
    this.execRunner = opts.execRunner ?? defaultExecRunner;
    this.load();
    if (opts.autostart !== false) this.start();
  }

  start(): void {
    this.stopped = false;
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stopLoop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- persistence (0600, no tokens) --------------------------------------------------

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = StoreSchema.safeParse(JSON.parse(readFileSync(this.file, "utf8")));
      if (!parsed.success) return;
      for (const m of parsed.data.managed) {
        this.managed.set(m.endpoint, m);
      }
    } catch { /* start clean if unreadable */ }
  }

  private save(): void {
    try {
      writeDurable(this.file, JSON.stringify({ version: 1, managed: [...this.managed.values()] }, null, 2) + "\n");
    } catch (err) {
      this.log.warn("google_compute_save_failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  // ---- account discovery & live probing -----------------------------------------------

  private async discoverAccountSources(now: number): Promise<AccountSource[]> {
    const out: AccountSource[] = [];
    const seenIds = new Set<string>();

    // 1. Vaulted Google accounts first (preferred, Sqwakie-owned homes).
    if (this.vault) {
      let entries: ReturnType<VaultSource["list"]> = [];
      try { entries = this.vault.list(); } catch { entries = []; }
      for (const e of entries) {
        if (e.provider !== "google" || !e.home) continue;
        const loaded = readGoogleCredential({ provider: "google", dir: e.home, isDefault: false, vault: true }, this.home, this.walkieHome);
        if (!loaded) continue;
        seenIds.add(e.id);
        out.push({
          id: e.id,
          label: e.label,
          plan: e.plan,
          source: "vault",
          cred: loaded.cred,
          path: loaded.path,
          hasColabScope: loaded.hasColabScope,
          vaultHome: loaded.vaultHome,
          ...(loaded.agyVaultRaw ? { agyVaultRaw: loaded.agyVaultRaw } : {}),
        });
      }
    }

    // 2. Default local ~/.config/colab-cli/token.json (deduplicated by Google sub id if already vaulted).
    const localToken = localColabTokenPath(this.home);
    if (existsSync(localToken)) {
      const loaded = readGoogleCredential({ provider: "google", dir: join(this.home, ".config", "colab-cli"), isDefault: true }, this.home, this.walkieHome);
      if (loaded) {
        const cacheKey = createHash("sha256").update(`${loaded.path}\0${loaded.cred.refresh_token ?? loaded.cred.token ?? ""}`).digest("hex").slice(0, 24);
        let ident = this.localIdentityCache.get(cacheKey);
        if (!ident) {
          try {
            const { accessToken } = await resolveGoogleAccessToken(this.fetchFn, loaded.cred, { path: loaded.path, now });
            const user = await fetchGoogleUserInfo(this.fetchFn, accessToken);
            ident = { id: accountId("google", user.id), label: maskEmail(user.email) ?? "Google account" };
            this.localIdentityCache.set(cacheKey, ident);
          } catch {
            // Fall back to deterministic local id when offline / expired so user still sees relogin state.
            ident = { id: accountId("google", "login", join(this.home, ".config", "colab-cli")), label: "Google account" };
          }
        }
        if (!seenIds.has(ident.id)) {
          seenIds.add(ident.id);
          out.push({
            id: ident.id,
            label: ident.label,
            plan: null,
            source: "local",
            cred: loaded.cred,
            path: loaded.path,
            hasColabScope: loaded.hasColabScope,
            vaultHome: null,
          });
        }
      }
    }

    return out;
  }

  private async probeAccount(src: AccountSource, now: number): Promise<AccountProbe> {
    const baseView = (state: "ok" | "relogin" | "unknown", error: string | null): GoogleComputeAccountView => ({
      id: src.id,
      label: src.label,
      plan: src.plan,
      source: src.source,
      state,
      ccu_balance: null,
      burn_per_hour: null,
      hours_left: null,
      assignments_count: 0,
      eligible_gpus: [],
      eligible_tpus: [],
      checked_at: now,
      error,
    });

    if (!src.hasColabScope) {
      return { src, accessToken: null, view: baseView("unknown", "OAuth token missing Colab scope"), ccu: null, assignments: [] };
    }

    let accessToken: string;
    try {
      const tok = await resolveGoogleAccessToken(this.fetchFn, src.cred, { path: src.path, now, vaultHome: src.vaultHome });
      accessToken = tok.accessToken;
    } catch (err) {
      let renewedToken: string | null = null;
      if (src.agyVaultRaw && src.vaultHome && src.cred.refresh_token) {
        const renewed = await renewGoogleAgyToken(src.agyVaultRaw);
        if (renewed.ok && renewed.refreshed && renewed.raw) {
          try { writeGoogleAgyVaultFiles(src.vaultHome.walkieHome, src.vaultHome.home, renewed.raw); } catch { /* best effort */ }
          renewedToken = renewed.refreshed.token.access_token;
        }
      }
      if (!renewedToken) {
        const isRelogin = err instanceof GoogleClientError && (err.code === "unauthorized" || err.code === "invalid_grant");
        return {
          src,
          accessToken: null,
          view: baseView(isRelogin ? "relogin" : "unknown", err instanceof Error ? err.message.slice(0, 240) : "token error"),
          ccu: null,
          assignments: [],
        };
      }
      accessToken = renewedToken;
    }

    const run = async (tok: string): Promise<AccountProbe> => {
      const [ccu, assignments] = await Promise.all([
        fetchColabCcuInfo(this.fetchFn, tok),
        listColabAssignments(this.fetchFn, tok),
      ]);
      const compute = buildAccountCompute(ccu, assignments);
      this.onAccountCompute?.(src.id, compute);
      const hoursLeft = ccu.consumptionRateHourly > 0 ? Number((ccu.currentBalance / ccu.consumptionRateHourly).toFixed(2)) : null;
      return {
        src,
        accessToken: tok,
        ccu,
        assignments,
        view: {
          id: src.id,
          label: src.label,
          plan: src.plan,
          source: src.source,
          state: "ok",
          ccu_balance: compute.ccu_balance,
          burn_per_hour: compute.burn_per_hour,
          hours_left: hoursLeft,
          assignments_count: compute.active_vms,
          eligible_gpus: compute.eligible_gpus,
          eligible_tpus: compute.eligible_tpus,
          checked_at: now,
          error: null,
        },
      };
    };

    try {
      return await run(accessToken);
    } catch (err) {
      if (err instanceof GoogleClientError && err.code === "unauthorized" && src.cred.refresh_token) {
        try {
          const fresh = await resolveGoogleAccessToken(this.fetchFn, src.cred, { path: src.path, now, vaultHome: src.vaultHome, forceRefresh: true });
          return await run(fresh.accessToken);
        } catch (retryErr) {
          err = retryErr;
        }
      }
      const isRelogin = err instanceof GoogleClientError && (err.code === "unauthorized" || err.code === "invalid_grant");
      return {
        src,
        accessToken: null,
        view: baseView(isRelogin ? "relogin" : "unknown", err instanceof Error ? err.message.slice(0, 240) : "Colab probe failed"),
        ccu: null,
        assignments: [],
      };
    }
  }

  private async probeAll(now: number): Promise<AccountProbe[]> {
    const sources = await this.discoverAccountSources(now);
    return Promise.all(sources.map((s) => this.probeAccount(s, now)));
  }

  private buildVmView(
    assignment: ColabAssignment,
    account: AccountSource,
    colabSessions: ReadonlyMap<string, string>,
  ): GoogleComputeVmView {
    const m = this.managed.get(assignment.endpoint);
    const cliName = account.source === "local" ? (colabSessions.get(assignment.endpoint) ?? null) : null;
    return {
      id: m?.id ?? assignment.endpoint,
      name: m?.name ?? cliName ?? assignment.endpoint,
      account_id: account.id,
      account_label: account.label,
      endpoint: assignment.endpoint,
      accelerator: assignment.accelerator,
      variant: assignment.variant,
      machine_shape: assignment.machineShape,
      managed: !!m,
      state: "running",
      started_at: m?.started_at ?? null,
      last_activity_at: m?.last_activity_at ?? null,
      idle_minutes: m ? m.idle_minutes : null,
      keep_alive_ok: m ? m.keep_alive_ok : null,
      last_keep_alive_at: m ? m.last_keep_alive_at : null,
      last_error: m ? m.last_error : null,
      colab_cli_session: cliName,
    };
  }

  private matchesAccountRef(acct: { id: string; label: string }, ref: string): boolean {
    return acct.id === ref || (ref.length >= 6 && acct.id.startsWith(ref)) || acct.label === ref;
  }

  // ---- public operations --------------------------------------------------------------

  private invalidateStateCache(): void {
    this.cachedState = null;
  }

  async state(opts?: { refresh?: boolean }): Promise<GoogleComputeState> {
    const now = this.clock();
    if (!opts?.refresh && this.cachedState && this.stateCacheMs > 0 && now - this.cachedState.at < this.stateCacheMs) {
      return this.cachedState;
    }
    if (!opts?.refresh && this.inflightState) {
      return this.inflightState;
    }
    const run = (async (): Promise<GoogleComputeState> => {
      const ts = this.clock();
      const probes = await this.probeAll(ts);
      const colabSessions = readColabCliSessionNames(this.home);

      // Prune managed records whose account responded cleanly AND no longer lists that endpoint.
      let pruned = false;
      for (const p of probes) {
        if (p.view.state !== "ok") continue;
        const liveEndpoints = new Set(p.assignments.map((a) => a.endpoint));
        for (const [ep, rec] of this.managed) {
          if (rec.account_id === p.src.id && !liveEndpoints.has(ep)) {
            this.managed.delete(ep);
            pruned = true;
          }
        }
      }
      if (pruned) this.save();

      const vms: GoogleComputeVmView[] = [];
      for (const p of probes) {
        for (const a of p.assignments) {
          vms.push(this.buildVmView(a, p.src, colabSessions));
        }
      }

      const totalCcu = Number(probes.reduce((sum, p) => sum + (p.view.ccu_balance ?? 0), 0).toFixed(2));
      const totalBurn = Number(probes.reduce((sum, p) => sum + (p.view.burn_per_hour ?? 0), 0).toFixed(2));

      const next: GoogleComputeState = {
        at: ts,
        accounts: probes.map((p) => p.view),
        vms,
        total_ccu_balance: totalCcu,
        total_burn_per_hour: totalBurn,
        active_vms: vms.length,
        managed_vms: vms.filter((v) => v.managed).length,
      };
      this.cachedState = next;
      return next;
    })();
    if (!opts?.refresh) this.inflightState = run;
    try {
      return await run;
    } finally {
      if (this.inflightState === run) this.inflightState = null;
    }
  }

  /**
   * Starts a Colab VM, automatically selecting the highest-CCU eligible Google account (unless pinned via `account`)
   * and failing over to the next eligible Google account on 412 / 400 / 429 / 503.
   */
  async startVm(req: GoogleVmStartReq): Promise<GoogleVmStartRes> {
    if (req.gpu && req.tpu) {
      throw new HttpError(400, "invalid_request", "specify either gpu or tpu, not both");
    }
    const now = this.clock();
    const probes = await this.probeAll(now);
    if (!probes.length) {
      throw new HttpError(409, "no_google_accounts", "no Google accounts with Colab credentials found; add one with: walkie accounts add google --login");
    }

    const variant: GoogleVmVariant = req.tpu ? "TPU" : req.gpu ? "GPU" : "DEFAULT";
    const accelerator: GoogleAccelerator = req.tpu ?? req.gpu ?? "NONE";
    const idleMinutes = req.idle_minutes ?? GOOGLE_IDLE_MINUTES_DEFAULT;

    const isEligible = (p: AccountProbe): boolean => {
      if (p.view.state !== "ok" || !p.accessToken) return false;
      if (variant === "GPU") return p.view.eligible_gpus.includes(accelerator);
      if (variant === "TPU") return p.view.eligible_tpus.includes(accelerator);
      return true;
    };

    let candidates: AccountProbe[];
    if (req.account) {
      const matches = probes.filter((p) => this.matchesAccountRef(p.src, req.account as string));
      if (!matches.length) throw new HttpError(404, "account_not_found", `no Google account matches "${req.account}"`);
      if (matches.length > 1) throw new HttpError(409, "ambiguous_account", `"${req.account}" matches multiple Google accounts; use more of the id`);
      const target = matches[0]!;
      if (target.view.state === "relogin" || !target.accessToken) {
        throw new HttpError(409, "relogin_required", `Google account ${target.src.label} needs re-login`);
      }
      if (!isEligible(target)) {
        throw new HttpError(409, "accelerator_not_eligible", `Google account ${target.src.label} is not eligible for ${accelerator}`);
      }
      candidates = [target];
    } else {
      candidates = probes
        .filter(isEligible)
        .sort((a, b) => {
          const ccuDiff = (b.view.ccu_balance ?? 0) - (a.view.ccu_balance ?? 0);
          if (Math.abs(ccuDiff) > 0.01) return ccuDiff;
          const vmDiff = a.view.assignments_count - b.view.assignments_count;
          if (vmDiff !== 0) return vmDiff;
          return (a.view.burn_per_hour ?? 0) - (b.view.burn_per_hour ?? 0);
        });
      if (!candidates.length) {
        const anyHealthy = probes.some((p) => p.view.state === "ok");
        throw new HttpError(
          409,
          anyHealthy ? "no_eligible_account" : "no_healthy_account",
          anyHealthy
            ? `no Google account is eligible for ${accelerator} right now`
            : "no healthy Google account available (check `walkie compute google status`)",
        );
      }
    }

    const failovers: GoogleVmStartRes["failovers"] = [];
    for (const cand of candidates) {
      const accessToken = cand.accessToken!;
      let assigned: ColabAssignment;
      try {
        assigned = await assignColabVm(this.fetchFn, accessToken, { variant, accelerator });
      } catch (err) {
        if (err instanceof GoogleClientError && err.retryable && !req.account && candidates.length > 1) {
          failovers.push({ account_id: cand.src.id, account_label: cand.src.label, reason: err.code });
          this.log.warn("google_compute_start_failover", { account: cand.src.id, accelerator, code: err.code });
          continue;
        }
        const status = err instanceof GoogleClientError && err.status >= 400 && err.status < 500 ? err.status : 502;
        throw new HttpError(status, err instanceof GoogleClientError ? err.code : "assign_failed", err instanceof Error ? err.message : "Colab assign failed");
      }

      // Pre-flight keep-alive: if missing Colab scope (403), unassign immediately so we never leak a billable VM.
      let keepAliveOk = true;
      try {
        await keepAliveColabVm(this.fetchFn, accessToken, assigned.endpoint);
      } catch (err) {
        if (err instanceof GoogleClientError && err.code === "scope_denied") {
          await unassignColabVm(this.fetchFn, accessToken, assigned.endpoint).catch(() => undefined);
          throw new HttpError(403, "scope_denied", "Google token lacks Colab keep-alive scope; assignment rolled back so no CCUs burn");
        }
        keepAliveOk = false;
      }

      const name = req.name ?? `sq-${accelerator.toLowerCase()}-${randomBytes(3).toString("hex")}`;
      const record: ManagedVmRecord = {
        id: `gc_${randomBytes(6).toString("hex")}`,
        name,
        account_id: cand.src.id,
        endpoint: assigned.endpoint,
        accelerator: assigned.accelerator,
        variant: assigned.variant,
        machine_shape: assigned.machineShape,
        started_at: now,
        last_activity_at: now,
        idle_minutes: idleMinutes,
        keep_alive_ok: keepAliveOk,
        last_keep_alive_at: keepAliveOk ? now : null,
        last_error: null,
      };
      this.managed.set(assigned.endpoint, record);
      this.save();
      this.invalidateStateCache();

      if (req.sync_colab_cli && cand.src.source === "local") {
        try { syncColabCliSessionFile(this.home, name, assigned); } catch { /* non-fatal */ }
      }

      // Refresh account CCU/assignment view immediately so AccountsService stays up to date.
      const refreshed = await this.probeAccount(cand.src, this.clock());
      const colabSessions = readColabCliSessionNames(this.home);
      this.log.info("google_compute_started", {
        account: cand.src.id, endpoint: assigned.endpoint, accelerator: assigned.accelerator, idle_minutes: idleMinutes,
      });
      return {
        vm: this.buildVmView(assigned, cand.src, colabSessions),
        account: refreshed.view,
        failovers,
      };
    }

    throw new HttpError(
      503,
      "all_accounts_exhausted",
      `could not start ${accelerator} on any eligible Google account (${failovers.map((f) => `${f.account_label}: ${f.reason}`).join("; ")})`,
    );
  }

  async stopVm(req: GoogleVmStopReq): Promise<GoogleVmStopRes> {
    const now = this.clock();
    const probes = await this.probeAll(now);
    const colabSessions = readColabCliSessionNames(this.home);

    const matchingProbes = req.account
      ? probes.filter((p) => this.matchesAccountRef(p.src, req.account as string))
      : probes;
    if (req.account && !matchingProbes.length) {
      throw new HttpError(404, "account_not_found", `no Google account matches "${req.account}"`);
    }

    const toStop: Array<{ probe: AccountProbe; assignment: ColabAssignment }> = [];
    let skippedExternal = 0;

    for (const p of matchingProbes) {
      for (const a of p.assignments) {
        const vm = this.buildVmView(a, p.src, colabSessions);
        if (req.target === "all") {
          if (!vm.managed && !req.include_external) {
            skippedExternal++;
            continue;
          }
          toStop.push({ probe: p, assignment: a });
        } else if (
          vm.id === req.target
          || vm.name === req.target
          || vm.endpoint === req.target
          || vm.colab_cli_session === req.target
        ) {
          toStop.push({ probe: p, assignment: a });
        }
      }
    }

    if (req.target !== "all" && !toStop.length) {
      throw new HttpError(404, "vm_not_found", `no running Google Colab VM matches "${req.target}"`);
    }

    const stoppedEndpoints: string[] = [];
    const touchedAccounts = new Map<string, AccountSource>();
    for (const item of toStop) {
      if (!item.probe.accessToken) continue;
      await unassignColabVm(this.fetchFn, item.probe.accessToken, item.assignment.endpoint);
      this.managed.delete(item.assignment.endpoint);
      stoppedEndpoints.push(item.assignment.endpoint);
      touchedAccounts.set(item.probe.src.id, item.probe.src);
      this.log.info("google_compute_stopped", { account: item.probe.src.id, endpoint: item.assignment.endpoint });
    }
    this.save();
    this.invalidateStateCache();

    for (const src of touchedAccounts.values()) {
      await this.probeAccount(src, this.clock()).catch(() => undefined);
    }

    return { stopped: stoppedEndpoints.length, endpoints: stoppedEndpoints, skipped_external: skippedExternal };
  }

  /**
   * Adopts live server-side Colab VMs (including orphaned VMs after colab-cli hourly idle kernel cull)
   * into Sqwakie's managed keep-alive & idle auto-stop loop, and optionally repairs ~/.config/colab-cli/sessions.json.
   */
  async adoptVm(req: GoogleVmAdoptReq): Promise<GoogleVmAdoptRes> {
    const now = this.clock();
    const probes = await this.probeAll(now);
    const colabSessions = readColabCliSessionNames(this.home);
    const idleMinutes = req.idle_minutes ?? GOOGLE_IDLE_MINUTES_DEFAULT;

    const matchingProbes = req.account
      ? probes.filter((p) => this.matchesAccountRef(p.src, req.account as string))
      : probes;
    if (req.account && !matchingProbes.length) {
      throw new HttpError(404, "account_not_found", `no Google account matches "${req.account}"`);
    }

    const targets: Array<{ probe: AccountProbe; assignment: ColabAssignment }> = [];
    for (const p of matchingProbes) {
      if (p.view.state !== "ok" || !p.accessToken) continue;
      for (const a of p.assignments) {
        if (req.endpoint) {
          if (a.endpoint === req.endpoint) targets.push({ probe: p, assignment: a });
        } else if (!this.managed.has(a.endpoint)) {
          targets.push({ probe: p, assignment: a });
        }
      }
    }

    if (req.endpoint && !targets.length) {
      throw new HttpError(404, "vm_not_found", `no live Colab assignment with endpoint "${req.endpoint}"`);
    }

    const adopted: GoogleComputeVmView[] = [];
    let syncedCli = false;
    for (const item of targets) {
      const existing = this.managed.get(item.assignment.endpoint);
      const cliName = item.probe.src.source === "local" ? colabSessions.get(item.assignment.endpoint) : undefined;
      const name = (req.endpoint && req.name) ? req.name : existing?.name ?? cliName ?? `adopted-${item.assignment.accelerator.toLowerCase()}-${item.assignment.endpoint.slice(-6)}`;
      let kaOk = true;
      let kaErr: string | null = null;
      try {
        await keepAliveColabVm(this.fetchFn, item.probe.accessToken!, item.assignment.endpoint);
      } catch (err) {
        kaOk = false;
        kaErr = err instanceof Error ? err.message.slice(0, 240) : "keep-alive failed";
      }
      this.managed.set(item.assignment.endpoint, {
        id: existing?.id ?? `gc_${randomBytes(6).toString("hex")}`,
        name,
        account_id: item.probe.src.id,
        endpoint: item.assignment.endpoint,
        accelerator: item.assignment.accelerator,
        variant: item.assignment.variant,
        machine_shape: item.assignment.machineShape,
        started_at: existing?.started_at ?? now,
        last_activity_at: now,
        idle_minutes: idleMinutes,
        keep_alive_ok: kaOk,
        last_keep_alive_at: kaOk ? now : (existing?.last_keep_alive_at ?? null),
        last_error: kaErr,
      });
      if (req.sync_colab_cli && item.probe.src.source === "local") {
        if (syncColabCliSessionFile(this.home, name, item.assignment)) syncedCli = true;
      }
      adopted.push(this.buildVmView(item.assignment, item.probe.src, readColabCliSessionNames(this.home)));
      this.log.info("google_compute_adopted", { account: item.probe.src.id, endpoint: item.assignment.endpoint, name });
    }
    this.save();
    this.invalidateStateCache();
    return { adopted, synced_colab_cli: syncedCli };
  }

  async keepAliveVm(req: GoogleVmKeepAliveReq): Promise<GoogleVmKeepAliveRes> {
    const now = this.clock();
    const probes = await this.probeAll(now);
    const colabSessions = readColabCliSessionNames(this.home);
    const found = this.findLiveVm(probes, colabSessions, req.target, req.account);
    if (!found) throw new HttpError(404, "vm_not_found", `no running Google Colab VM matches "${req.target}"`);
    if (!found.probe.accessToken) throw new HttpError(409, "relogin_required", `Google account ${found.probe.src.label} needs re-login`);

    const res = await keepAliveColabVm(this.fetchFn, found.probe.accessToken, found.assignment.endpoint);
    if (res.gone) {
      this.managed.delete(found.assignment.endpoint);
      this.save();
      this.invalidateStateCache();
      throw new HttpError(404, "vm_gone", `Colab VM ${found.assignment.endpoint} is no longer running on Google's backend`);
    }
    const existing = this.managed.get(found.assignment.endpoint);
    if (existing) {
      this.managed.set(found.assignment.endpoint, {
        ...existing,
        last_activity_at: now,
        ...(req.idle_minutes !== undefined ? { idle_minutes: req.idle_minutes } : {}),
        keep_alive_ok: res.ok,
        last_keep_alive_at: now,
        last_error: null,
      });
      this.save();
      this.invalidateStateCache();
    }
    return { ok: res.ok, vm: this.buildVmView(found.assignment, found.probe.src, colabSessions) };
  }

  /**
   * Executes Python code on any managed/live Colab VM across ANY local or vaulted Google account using an
   * isolated temp sessions.json populated with fresh runtimeProxyInfo (zero mutation to ~/.config/colab-cli).
   */
  async execVm(req: GoogleVmExecReq): Promise<GoogleVmExecRes> {
    if (!this.colabBin) {
      throw new HttpError(503, "colab_cli_missing", "`colab` CLI (google-colab-cli) is not installed on PATH; install it to run code on Colab VMs");
    }
    const now = this.clock();
    const probes = await this.probeAll(now);
    const colabSessions = readColabCliSessionNames(this.home);
    const found = this.findLiveVm(probes, colabSessions, req.target, req.account);
    if (!found) throw new HttpError(404, "vm_not_found", `no running Google Colab VM matches "${req.target}"`);

    const sessionName = found.vm.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48) || "sqwakie";
    const tmpDir = mkdtempSync(join(tmpdir(), "walkie-colab-"));
    chmodSync(tmpDir, 0o700);
    const cfgPath = join(tmpDir, "sessions.json");
    const proxyToken = found.assignment.runtimeProxyInfo.token;
    try {
      const sessionsObj = {
        [sessionName]: {
          name: sessionName,
          token: proxyToken,
          url: found.assignment.runtimeProxyInfo.url,
          endpoint: found.assignment.endpoint,
          variant: found.assignment.variant,
          accelerator: found.assignment.accelerator,
          kernel_id: null,
          session_id: null,
          last_execution: null,
          running: null,
          keep_alive_pid: null,
        },
      };
      writeFileSync(cfgPath, JSON.stringify(sessionsObj, null, 2), { mode: 0o600 });
      const res = await this.execRunner({
        colabBin: this.colabBin,
        configPath: cfgPath,
        sessionName,
        code: req.code,
        timeoutS: req.timeout_s ?? 60,
      });

      // Reset idle activity timestamp on managed VMs when code runs!
      const existing = this.managed.get(found.assignment.endpoint);
      if (existing) {
        this.managed.set(found.assignment.endpoint, { ...existing, last_activity_at: this.clock() });
        this.save();
        this.invalidateStateCache();
      }

      const scrub = (s: string) => redactSecrets(scrubMessage(s, [proxyToken], EXEC_MAX_OUTPUT)).text;
      return {
        ok: res.exitCode === 0,
        exit_code: res.exitCode,
        stdout: scrub(res.stdout),
        stderr: scrub(res.stderr),
        endpoint: found.assignment.endpoint,
        account_id: found.probe.src.id,
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  private findLiveVm(
    probes: readonly AccountProbe[],
    colabSessions: ReadonlyMap<string, string>,
    target: string,
    accountRef?: string,
  ): { probe: AccountProbe; assignment: ColabAssignment; vm: GoogleComputeVmView } | null {
    for (const p of probes) {
      if (accountRef && !this.matchesAccountRef(p.src, accountRef)) continue;
      for (const a of p.assignments) {
        const vm = this.buildVmView(a, p.src, colabSessions);
        if (vm.id === target || vm.name === target || vm.endpoint === target || vm.colab_cli_session === target) {
          return { probe: p, assignment: a, vm };
        }
      }
    }
    return null;
  }

  // ---- background keep-alive & idle auto-stop loop ------------------------------------

  async tick(): Promise<void> {
    if (this.ticking || this.stopped || this.managed.size === 0) return;
    this.ticking = true;
    try {
      const now = this.clock();
      const sources = await this.discoverAccountSources(now);
      const byId = new Map(sources.map((s) => [s.id, s]));
      let dirty = false;

      for (const [endpoint, rec] of [...this.managed.entries()]) {
        if (this.stopped) break;
        const src = byId.get(rec.account_id);
        if (!src) continue;
        let accessToken: string;
        try {
          const tok = await resolveGoogleAccessToken(this.fetchFn, src.cred, { path: src.path, now, vaultHome: src.vaultHome });
          accessToken = tok.accessToken;
        } catch (err) {
          this.managed.set(endpoint, {
            ...rec,
            keep_alive_ok: false,
            last_error: err instanceof Error ? err.message.slice(0, 240) : "token error",
          });
          dirty = true;
          continue;
        }

        // Idle burn guard: automatically unassign managed VMs past their idle budget!
        if (rec.idle_minutes > 0 && now - rec.last_activity_at >= rec.idle_minutes * 60_000) {
          try {
            await unassignColabVm(this.fetchFn, accessToken, endpoint);
            this.managed.delete(endpoint);
            dirty = true;
            this.log.info("google_compute_idle_stopped", {
              account: rec.account_id, endpoint, accelerator: rec.accelerator, idle_minutes: rec.idle_minutes,
            });
            await this.probeAccount(src, this.clock()).catch(() => undefined);
          } catch (err) {
            if (err instanceof GoogleClientError && err.code === "not_found") {
              this.managed.delete(endpoint);
              dirty = true;
            } else {
              this.managed.set(endpoint, {
                ...rec,
                last_error: err instanceof Error ? err.message.slice(0, 240) : "idle stop failed",
              });
              dirty = true;
            }
          }
          continue;
        }

        // Send keep-alive ping so active managed VMs stay alive.
        try {
          const res = await keepAliveColabVm(this.fetchFn, accessToken, endpoint);
          if (res.gone) {
            this.managed.delete(endpoint);
            dirty = true;
            this.log.info("google_compute_vm_gone", { account: rec.account_id, endpoint });
            await this.probeAccount(src, this.clock()).catch(() => undefined);
          } else {
            this.managed.set(endpoint, {
              ...rec,
              keep_alive_ok: true,
              last_keep_alive_at: now,
              last_error: null,
            });
            dirty = true;
          }
        } catch (err) {
          this.managed.set(endpoint, {
            ...rec,
            keep_alive_ok: false,
            last_error: err instanceof Error ? err.message.slice(0, 240) : "keep-alive failed",
          });
          dirty = true;
        }
      }

      if (dirty) {
        this.save();
        this.invalidateStateCache();
      }
    } catch (err) {
      this.log.warn("google_compute_tick_failed", { err: err instanceof Error ? err.message : String(err) });
    } finally {
      this.ticking = false;
    }
  }
}
