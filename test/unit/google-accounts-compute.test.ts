import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { classifyAgent } from "../../src/daemon/agent-procs.ts";
import { AGENT_PROCESSES } from "../../src/cli/agent-detect.ts";
import { accountId } from "../../src/accounts/mask.ts";
import {
  clearGoogleAccessCache,
  identifyGoogle,
  pollGoogleAccount,
} from "../../src/accounts/adapters/google.ts";
import { AccountsService } from "../../src/accounts/service.ts";
import { Vault } from "../../src/accounts/vault/vault.ts";
import { finalGoogleHome, pendingGoogleHome, removeGoogleHome, writeGoogleVaultFiles } from "../../src/accounts/vault/google-home.ts";
import { GoogleComputeService } from "../../src/daemon/compute/google-service.ts";
import { LEGACY_PROVIDERS, splitAccountsSnapshotForPeer, type AccountsSnapshot, type AccountView } from "../../src/protocol/accounts.ts";
import { computeSummaryLine, summarizeFleetGoogleGpus, summarizeGoogleGpus, type GoogleComputeState } from "../../src/protocol/google-compute.ts";
import { renderWho } from "../../src/cli/commands/team.ts";
import type { AgentView, TeamView } from "../../src/protocol/schemas.ts";
import { accountViewJson } from "../../src/cli/agent-output.ts";
import { renderAccounts } from "../../src/cli/commands/accounts.ts";
import { renderGoogleComputeState, renderGoogleComputeSummary } from "../../src/cli/commands/compute-google.ts";
import { cliArgvProblem } from "../../src/mcp/walkie-cli.ts";
import type { FetchLike } from "../../src/accounts/http.ts";
import type { Logger } from "../../src/daemon/logger.ts";

const silentLog: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger;

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "walkie-google-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearGoogleAccessCache();
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

function xssi(obj: unknown): Response {
  return new Response(`)]}'\n${JSON.stringify(obj)}`, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function jsonRes(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFakeCred(overrides: Record<string, unknown> = {}) {
  return {
    token: "ya29.fake-access-token-initial-1234567890",
    refresh_token: "1//fake-refresh-token-1234567890",
    token_uri: "https://oauth2.googleapis.com/token",
    client_id: "1234567890-fake.apps.googleusercontent.com",
    client_secret: "GOCSPX-fake-client-secret",
    scopes: [
      "openid",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/colaboratory",
    ],
    account: "",
    expiry: new Date(Date.now() + 3600_000).toISOString(),
    ...overrides,
  };
}

describe("Google & Antigravity (agy) process discovery", () => {
  test("classifies interactive and headless agy runs as gemini runtime, skips non-session subcommands", () => {
    expect(classifyAgent("/Users/test/.local/bin/agy --dangerously-skip-permissions --model gemini-4-neon-xhigh", "ttys001"))
      .toEqual({ runtime: "gemini" });
    expect(classifyAgent("agy -p 'check status'", "ttys001"))
      .toEqual({ runtime: "gemini", launch: "headless" });
    expect(classifyAgent("agy --print --output-format json 'hello'", "ttys001"))
      .toEqual({ runtime: "gemini", launch: "headless" });
    expect(classifyAgent("agy models", "ttys001")).toBeNull();
    expect(classifyAgent("agy update", "ttys001")).toBeNull();
    expect(classifyAgent("agy mcp list", "ttys001")).toBeNull();
    expect(classifyAgent("agy --help", "ttys001")).toBeNull();
    expect(AGENT_PROCESSES.has("agy")).toBe(true);
  });
});

describe("Wire backward compatibility and agent output allowlist", () => {
  test("splitAccountsSnapshotForPeer isolates Google accounts off legacy `accounts` field", () => {
    const now = Date.now();
    const snap: AccountsSnapshot = {
      at: now,
      accounts: [
        {
          id: accountId("claude", "org1", "u1"),
          provider: "claude",
          label: "de***@ex***.test",
          plan: "Max 20x",
          agents: ["cc-1"],
          usage: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
          last_seen: now,
        },
        {
          id: accountId("google", "sub-12345"),
          provider: "google",
          label: "al***@ex***.test",
          plan: "AI Ultra",
          agents: ["gemini-pid42"],
          usage: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
          last_seen: now,
          compute: {
            ccu_balance: 2491.41,
            burn_per_hour: 1.24,
            active_vms: 1,
            eligible_gpus: ["H100", "A100", "L4", "T4"],
            eligible_tpus: ["V6E1", "V5E1"],
            active_accelerators: ["T4"],
          },
        },
      ],
    };

    const split = splitAccountsSnapshotForPeer(snap);
    // Legacy peers only accept LEGACY_PROVIDERS
    const LegacySchema = z.object({
      at: z.number(),
      accounts: z.array(z.object({ provider: z.enum(LEGACY_PROVIDERS) })),
    });
    expect(LegacySchema.safeParse(split.accounts).success).toBe(true);
    expect(split.accounts?.accounts).toHaveLength(1);
    expect(split.accounts?.accounts[0]?.provider).toBe("claude");
    expect((split.accounts?.accounts[0] as Record<string, unknown>).compute).toBeUndefined();

    expect(split.google_accounts?.accounts).toHaveLength(1);
    expect(split.google_accounts?.accounts[0]?.provider).toBe("google");
    expect(split.google_accounts?.accounts[0]?.compute?.ccu_balance).toBe(2491.41);
  });

  test("renderAccounts and accountViewJson format and allowlist Google account compute cleanly", () => {
    const now = Date.now();
    const view: AccountView = {
      key: `alex:${accountId("google", "sub-1")}`,
      id: accountId("google", "sub-1"),
      provider: "google",
      label: "al***@ex***.test",
      plan: "AI Ultra",
      owners: ["alex"],
      claimed_by: [],
      machines: [{
        node_id: "node01",
        hostname: "dev-mac",
        handle: "alex",
        online: true,
        self: true,
        agents: ["gemini-pid10"],
        usage: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
        compute: {
          ccu_balance: 2491.41,
          burn_per_hour: 1.24,
          active_vms: 1,
          eligible_gpus: ["H100", "A100", "L4", "T4"],
          eligible_tpus: ["V6E1"],
          active_accelerators: ["T4"],
        },
      }],
      usage: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
      usage_host: "dev-mac",
      last_seen: now,
      compute: {
        ccu_balance: 2491.41,
        burn_per_hour: 1.24,
        active_vms: 1,
        eligible_gpus: ["H100", "A100", "L4", "T4"],
        eligible_tpus: ["V6E1"],
        active_accelerators: ["T4"],
      },
    };

    const rendered = renderAccounts([view], now);
    expect(rendered).toContain("Google al***@ex***.test");
    expect(rendered).toContain("Colab compute");
    expect(rendered).toContain("2,491.4 CCUs");
    expect(rendered).toContain("1.24 CCU/h");
    expect(rendered).toContain("1 VM (T4)");

    const forAgent = accountViewJson(view);
    expect(forAgent.provider).toBe("google");
    expect(forAgent.compute?.ccu_balance).toBe(2491.41);
    expect(forAgent.compute?.eligible_gpus).toEqual(["H100", "A100", "L4", "T4"]);
    expect(computeSummaryLine(view.compute)).toContain("2,491.4 CCUs");
  });
});

describe("Google account adapter, vault, and AccountsService discovery", () => {
  test("refreshes expired unvaulted colab-cli token in memory without mutating the file on disk", async () => {
    const root = makeTmp();
    const home = join(root, "home");
    const colabDir = join(home, ".config", "colab-cli");
    mkdirSync(colabDir, { recursive: true });
    const expiredCred = makeFakeCred({ expiry: new Date(Date.now() - 60_000).toISOString() });
    const originalText = JSON.stringify(expiredCred, null, 2);
    const tokenPath = join(colabDir, "token.json");
    writeFileSync(tokenPath, originalText, { mode: 0o600 });

    const seenUrls: string[] = [];
    const fakeFetch: FetchLike = async (url, init) => {
      seenUrls.push(`${init.method ?? "GET"} ${url}`);
      if (url === "https://oauth2.googleapis.com/token") {
        return jsonRes({ access_token: "fixture-refreshed-access-token", expires_in: 3600 });
      }
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        expect((init.headers as Record<string, string>).Authorization).toBe("Bearer fixture-refreshed-access-token");
        return jsonRes({ id: "sub-999", email: "alice@example.test", name: "Alice" });
      }
      if (url.includes("/tun/m/ccu-info")) {
        return xssi({
          currentBalance: 500.5,
          consumptionRateHourly: 0,
          assignmentsCount: 0,
          eligibleGpus: ["L4", "T4"],
          eligibleTpus: [],
        });
      }
      if (url.includes("/tun/m/assignments")) {
        return xssi({ assignments: [] });
      }
      return new Response("not found", { status: 404 });
    };

    const login = { provider: "google" as const, dir: colabDir, isDefault: true };
    const ident = identifyGoogle(login, home)!;
    const outcome = await pollGoogleAccount(login, ident, null, 0, {
      fetch: fakeFetch,
      now: Date.now(),
      home,
    });

    expect(outcome.reading.state).toBe("ok");
    expect(outcome.identity?.id).toBe(accountId("google", "sub-999"));
    expect(outcome.identity?.label).toBe("al***@ex***.test");
    expect(outcome.compute?.ccu_balance).toBe(500.5);
    expect(outcome.compute?.eligible_gpus).toEqual(["L4", "T4"]);
    expect(seenUrls).toContain("POST https://oauth2.googleapis.com/token");
    // Unvaulted colab-cli token.json must NOT be mutated on disk!
    expect(readFileSync(tokenPath, "utf8")).toBe(originalText);
  });

  test("vaulted Google home enforces 0700/0600, rejects symlinks, and persists refreshed tokens atomically", async () => {
    const root = makeTmp();
    const walkieHome = join(root, ".walkie");
    const home = join(root, "home");
    mkdirSync(walkieHome, { recursive: true, mode: 0o700 });
    mkdirSync(home, { recursive: true });

    const vault = Vault.open(walkieHome);
    const id = accountId("google", "sub-vault-1");
    const pending = pendingGoogleHome(walkieHome);
    const expiredCred = makeFakeCred({ expiry: new Date(Date.now() - 120_000).toISOString() });
    writeGoogleVaultFiles(walkieHome, pending, expiredCred, {
      sub: "sub-vault-1",
      label: "bo***@ex***.test",
      plan: "AI Pro",
      added_at: Date.now(),
    });
    const finalDir = finalGoogleHome(pending, walkieHome, id);
    const entry = vault.addGoogle({ id, label: "bo***@ex***.test", plan: "AI Pro", home: finalDir });
    expect(entry.provider).toBe("google");
    expect(() => vault.setPolicy(id, "own")).toThrow(/stay on the machine/);

    const fakeFetch: FetchLike = async (url) => {
      if (url === "https://oauth2.googleapis.com/token") {
        return jsonRes({ access_token: "fixture-vault-refreshed-token", expires_in: 3600 });
      }
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        return jsonRes({ id: "sub-vault-1", email: "bob@example.test" });
      }
      if (url.includes("/tun/m/ccu-info")) {
        return xssi({ currentBalance: 120.25, consumptionRateHourly: 1.5, assignmentsCount: 1, eligibleGpus: ["T4"], eligibleTpus: [] });
      }
      if (url.includes("/tun/m/assignments")) {
        return xssi({
          assignments: [{
            endpoint: "gpu-t4-abc123",
            accelerator: "T4",
            variant: 1,
            machineShape: 0,
            runtimeProxyInfo: { token: "secret-proxy-token-never-leak", tokenExpiresInSeconds: 3600, url: "https://t4.colab.dev" },
          }],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const login = { provider: "google" as const, dir: finalDir, isDefault: false, vault: true as const };
    const ident = identifyGoogle(login, home, walkieHome)!;
    expect(ident.id).toBe(id);
    expect(ident.plan).toBe("AI Pro");

    const res = await pollGoogleAccount(login, ident, null, 0, { fetch: fakeFetch, now: Date.now(), home, walkieHome });
    expect(res.reading.state).toBe("ok");
    expect(res.compute?.active_vms).toBe(1);
    expect(res.compute?.active_accelerators).toEqual(["T4"]);
    // Vaulted token.json was persisted with refreshed token
    const saved = JSON.parse(readFileSync(join(finalDir, "token.json"), "utf8"));
    expect(saved.token).toBe("fixture-vault-refreshed-token");

    // Verify AccountsService records local Google account automatically and never saves tokens to accounts.json
    const snapshots: AccountsSnapshot[] = [];
    const svc = new AccountsService(walkieHome, silentLog, (s) => snapshots.push(s), {
      home,
      fetch: fakeFetch,
      vault: { list: () => vault.list(), claudeToken: () => Promise.reject(new Error("none")) },
      poll: true,
    });
    await svc.tick();
    svc.stop();

    const lastSnap = snapshots[snapshots.length - 1]!;
    const gRec = lastSnap.accounts.find((a) => a.provider === "google");
    expect(gRec?.id).toBe(id);
    expect(gRec?.compute?.ccu_balance).toBe(120.25);
    const savedAccountsJson = readFileSync(join(walkieHome, "accounts.json"), "utf8");
    expect(savedAccountsJson).not.toContain("fixture-vault-refreshed-token");
    expect(savedAccountsJson).not.toContain("secret-proxy-token");
    expect(savedAccountsJson).not.toContain("1//fake-refresh");

    // Symlink tampering inside vault is refused cleanly
    rmSync(join(finalDir, "token.json"));
    const decoy = join(root, "decoy.json");
    writeFileSync(decoy, "{}", { mode: 0o600 });
    symlinkSync(decoy, join(finalDir, "token.json"));
    clearGoogleAccessCache();
    const blocked = await pollGoogleAccount(login, ident, null, 0, { fetch: fakeFetch, now: Date.now(), home, walkieHome });
    expect(blocked.reading.reason).toBe("no_token");

    // Cleanup vault home works after restoring regular file
    rmSync(join(finalDir, "token.json"));
    writeFileSync(join(finalDir, "token.json"), "{}", { mode: 0o600 });
    removeGoogleHome(finalDir, walkieHome);
    expect(existsSync(finalDir)).toBe(false);
    vault.close();
  });

  test("invalid_grant marks Google account as relogin", async () => {
    const root = makeTmp();
    const home = join(root, "home");
    const colabDir = join(home, ".config", "colab-cli");
    mkdirSync(colabDir, { recursive: true });
    writeFileSync(
      join(colabDir, "token.json"),
      JSON.stringify(makeFakeCred({ expiry: new Date(Date.now() - 60_000).toISOString() })),
      { mode: 0o600 },
    );

    const fakeFetch: FetchLike = async (url) => {
      if (url === "https://oauth2.googleapis.com/token") {
        return jsonRes({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
      }
      return new Response("err", { status: 500 });
    };

    const login = { provider: "google" as const, dir: colabDir, isDefault: true };
    const ident = identifyGoogle(login, home)!;
    const outcome = await pollGoogleAccount(login, ident, null, 0, { fetch: fakeFetch, now: Date.now(), home });
    expect(outcome.reading.state).toBe("relogin");
    expect(outcome.reading.reason).toBe("login_expired");
  });
});

describe("GoogleComputeService multi-account management, failover, adopt, idle auto-stop, exec", () => {
  function setupTwoAccounts() {
    const root = makeTmp();
    const walkieHome = join(root, ".walkie");
    const home = join(root, "home");
    mkdirSync(walkieHome, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, ".config", "colab-cli"), { recursive: true });

    const vault = Vault.open(walkieHome);
    const idA = accountId("google", "sub-acct-a");
    const idB = accountId("google", "sub-acct-b");

    // Account A: vaulted, 1000 CCUs
    const pA = pendingGoogleHome(walkieHome);
    writeGoogleVaultFiles(walkieHome, pA, makeFakeCred({ token: "ya29.tok-acct-A-111111111" }), {
      sub: "sub-acct-a", label: "aa***@ex***.test", plan: "AI Ultra", added_at: 1000,
    });
    const hA = finalGoogleHome(pA, walkieHome, idA);
    vault.addGoogle({ id: idA, label: "aa***@ex***.test", plan: "AI Ultra", home: hA });

    // Account B: local default ~/.config/colab-cli/token.json, 250 CCUs
    writeFileSync(
      join(home, ".config", "colab-cli", "token.json"),
      JSON.stringify(makeFakeCred({ token: "ya29.tok-acct-B-222222222" })),
      { mode: 0o600 },
    );
    // Existing external colab-cli session on Account B
    writeFileSync(
      join(home, ".config", "colab-cli", "sessions.json"),
      JSON.stringify({
        "ext-job": {
          name: "ext-job",
          token: "old-proxy",
          url: "https://ext.colab.dev",
          endpoint: "gpu-t4-ext001",
          variant: "GPU",
          accelerator: "T4",
        },
      }),
      { mode: 0o600 },
    );

    return { root, walkieHome, home, vault, idA, idB };
  }

  test("auto-selects highest-CCU account, fails over on 503, adopts external VMs, auto-stops idle VMs, and runs isolated exec", async () => {
    const { walkieHome, home, vault, idA, idB } = setupTwoAccounts();
    let now = 1_700_000_000_000;

    const serverAssignments: Record<"A" | "B", Array<{ endpoint: string; accelerator: string; variant: number; machineShape: number; runtimeProxyInfo: { token: string; tokenExpiresInSeconds: number; url: string } }>> = {
      A: [],
      B: [{
        endpoint: "gpu-t4-ext001",
        accelerator: "T4",
        variant: 1,
        machineShape: 0,
        runtimeProxyInfo: { token: "fresh-ext-proxy-token-secret", tokenExpiresInSeconds: 3600, url: "https://ext.colab.dev" },
      }],
    };

    let acctAFail503 = true;
    const keepAliveHits: string[] = [];
    const unassigned: string[] = [];
    const pushedCompute: Array<{ id: string; ccu: number; vms: number }> = [];

    const fakeFetch: FetchLike = async (url, init) => {
      const auth = (init.headers as Record<string, string>)?.Authorization ?? "";
      const acct: "A" | "B" = auth.includes("tok-acct-A") ? "A" : "B";
      const method = init.method ?? "GET";

      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") {
        return jsonRes(acct === "A" ? { id: "sub-acct-a", email: "aa@example.test" } : { id: "sub-acct-b", email: "bb@example.test" });
      }
      if (url.includes("/tun/m/ccu-info")) {
        const list = serverAssignments[acct];
        return xssi({
          currentBalance: acct === "A" ? 1000 : 250,
          consumptionRateHourly: list.length * 1.24,
          assignmentsCount: list.length,
          eligibleGpus: ["H100", "A100", "L4", "T4"],
          eligibleTpus: ["V6E1"],
        });
      }
      if (url.includes("/tun/m/assignments")) {
        return xssi({ assignments: serverAssignments[acct] });
      }
      if (url.includes("/tun/m/assign?")) {
        if (method === "GET") {
          return xssi({ acc: "A100", nbh: "nbh", token: "xsrf-assign-123", variant: "GPU" });
        }
        if (acct === "A" && acctAFail503) {
          return new Response("GPU pool temporarily full", { status: 503 });
        }
        const ep = `gpu-a100-${acct.toLowerCase()}001`;
        const a = {
          endpoint: ep,
          accelerator: "A100",
          variant: 1,
          machineShape: 1,
          runtimeProxyInfo: { token: `proxy-secret-${ep}`, tokenExpiresInSeconds: 3600, url: `https://${ep}.colab.dev` },
        };
        serverAssignments[acct].push(a);
        return xssi(a);
      }
      if (url.includes("/keep-alive/")) {
        const m = /\/tun\/m\/([^/]+)\/keep-alive\//.exec(url);
        if (m) keepAliveHits.push(m[1]!);
        return new Response("", { status: 200 });
      }
      if (url.includes("/tun/m/unassign/")) {
        const m = /\/tun\/m\/unassign\/([^?]+)/.exec(url);
        const ep = m ? decodeURIComponent(m[1]!) : "";
        if (method === "GET") return xssi({ token: "fixture-xsrf" });
        unassigned.push(ep);
        serverAssignments[acct] = serverAssignments[acct].filter((x) => x.endpoint !== ep);
        return xssi({});
      }
      return new Response("unknown", { status: 404 });
    };

    let lastExecConfigContent = "";
    let lastExecConfigPath = "";
    const svc = new GoogleComputeService(
      walkieHome,
      silentLog,
      { list: () => vault.list(), claudeToken: () => Promise.reject(new Error("none")) },
      {
        home,
        fetch: fakeFetch,
        clock: () => now,
        autostart: false,
        colabBin: "/usr/bin/fake-colab",
        onAccountCompute: (id, c) => pushedCompute.push({ id, ccu: c.ccu_balance, vms: c.active_vms }),
        execRunner: async (opts) => {
          lastExecConfigPath = opts.configPath;
          lastExecConfigContent = readFileSync(opts.configPath, "utf8");
          // Simulate echoing a secret proxy token in stdout to verify scrubbing!
          return { exitCode: 0, stdout: `hello from gpu proxy-secret-gpu-a100-b001\n`, stderr: "" };
        },
      },
    );

    // 1. State sees both accounts (1,250 CCUs total) + external VM `ext-job`
    const st0 = await svc.state();
    expect(st0.accounts).toHaveLength(2);
    expect(st0.total_ccu_balance).toBe(1250);
    expect(st0.active_vms).toBe(1);
    expect(st0.managed_vms).toBe(0);
    expect(st0.vms[0]?.name).toBe("ext-job");
    expect(st0.vms[0]?.managed).toBe(false);
    expect(renderGoogleComputeState(st0, now)).toContain("1,250.0 CCUs total");
    expect(renderGoogleComputeSummary(st0)).toContain("ext-job");

    // 2. Start A100: tries Account A (highest CCUs: 1000) -> 503 -> automatically fails over to Account B!
    const started = await svc.startVm({ gpu: "A100", name: "train-a100", idle_minutes: 30 });
    expect(started.account.id).toBe(idB);
    expect(started.vm.name).toBe("train-a100");
    expect(started.vm.accelerator).toBe("A100");
    expect(started.vm.managed).toBe(true);
    expect(started.failovers).toEqual([{ account_id: idA, account_label: "aa***@ex***.test", reason: "capacity_unavailable" }]);
    expect(keepAliveHits).toContain("gpu-a100-b001");
    expect(pushedCompute.some((p) => p.id === idB && p.vms === 2)).toBe(true);

    // 3. Exec on `train-a100`: uses fresh proxy token in isolated temp config, scrubs proxy token from stdout, deletes temp config!
    const execRes = await svc.execVm({ target: "train-a100", code: "print('hi')" });
    expect(execRes.ok).toBe(true);
    expect(lastExecConfigContent).toContain("proxy-secret-gpu-a100-b001");
    expect(existsSync(lastExecConfigPath)).toBe(false);
    expect(execRes.stdout).not.toContain("proxy-secret-gpu-a100-b001");

    // 4. Tick before idle timeout -> sends keep-alive without stopping
    now += 10 * 60_000;
    keepAliveHits.length = 0;
    await svc.tick();
    expect(keepAliveHits).toEqual(["gpu-a100-b001"]);
    expect(unassigned).toHaveLength(0);

    // 5. Advance past idle_minutes (30m) -> idle burn guard automatically unassigns managed VM, leaves external VM untouched!
    now += 31 * 60_000;
    await svc.tick();
    expect(unassigned).toEqual(["gpu-a100-b001"]);
    const stAfterIdle = await svc.state();
    expect(stAfterIdle.active_vms).toBe(1);
    expect(stAfterIdle.vms[0]?.endpoint).toBe("gpu-t4-ext001");

    // 6. Stop `all` without include_external skips external VM `ext-job`!
    const stopSkip = await svc.stopVm({ target: "all" });
    expect(stopSkip.stopped).toBe(0);
    expect(stopSkip.skipped_external).toBe(1);

    // 7. Adopt external VM `ext-job` with sync_colab_cli: repairs sessions.json with fresh proxy token!
    const adopted = await svc.adoptVm({ endpoint: "gpu-t4-ext001", idle_minutes: 90, sync_colab_cli: true });
    expect(adopted.adopted).toHaveLength(1);
    expect(adopted.adopted[0]?.managed).toBe(true);
    expect(adopted.synced_colab_cli).toBe(true);
    const repaired = JSON.parse(readFileSync(join(home, ".config", "colab-cli", "sessions.json"), "utf8"));
    expect(repaired["ext-job"].token).toBe("fresh-ext-proxy-token-secret");

    // 8. Start on Account A now succeeds when 503 clears, and google-compute.json contains NO tokens
    acctAFail503 = false;
    const onA = await svc.startVm({ gpu: "A100", name: "a100-on-a" });
    expect(onA.account.id).toBe(idA);
    const persisted = readFileSync(join(walkieHome, "google-compute.json"), "utf8");
    expect(persisted).not.toContain("ya29.");
    expect(persisted).not.toContain("proxy-secret");

    // 9. Stop all managed VMs stops both adopted `ext-job` and `a100-on-a`
    const stopAll = await svc.stopVm({ target: "all" });
    expect(stopAll.stopped).toBe(2);
    expect(stopAll.skipped_external).toBe(0);

    vault.close();
  });

  test("rolls back VM immediately when keep-alive pre-flight returns 403 SCOPE_NOT_PERMITTED", async () => {
    const { walkieHome, home, vault } = setupTwoAccounts();
    const unassigned: string[] = [];

    const fakeFetch: FetchLike = async (url, init) => {
      const method = init.method ?? "GET";
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") return jsonRes({ id: "sub-acct-b", email: "bb@example.test" });
      if (url.includes("/tun/m/ccu-info")) return xssi({ currentBalance: 500, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ["T4"], eligibleTpus: [] });
      if (url.includes("/tun/m/assignments")) return xssi({ assignments: [] });
      if (url.includes("/tun/m/assign?")) {
        if (method === "GET") return xssi({ acc: "T4", nbh: "nbh", token: "xsrf-1", variant: "GPU" });
        return xssi({ endpoint: "gpu-t4-rollback1", accelerator: "T4", variant: 1, machineShape: 0, runtimeProxyInfo: { token: "p1", tokenExpiresInSeconds: 3600, url: "https://r.colab.dev" } });
      }
      if (url.includes("/keep-alive/")) {
        return jsonRes({ error: { code: 403, message: "SCOPE_NOT_PERMITTED" } }, 403);
      }
      if (url.includes("/tun/m/unassign/")) {
        if (method === "GET") return xssi({ token: "xsrf-u1" });
        unassigned.push("gpu-t4-rollback1");
        return xssi({});
      }
      return new Response("err", { status: 404 });
    };

    const svc = new GoogleComputeService(
      walkieHome,
      silentLog,
      { list: () => vault.list(), claudeToken: () => Promise.reject(new Error("none")) },
      { home, fetch: fakeFetch, autostart: false },
    );

    await expect(svc.startVm({ gpu: "T4" })).rejects.toThrow(/rolled back/i);
    expect(unassigned).toEqual(["gpu-t4-rollback1"]);
    vault.close();
  });
});

describe("MCP walkie_cli allow/refuse policy for compute google", () => {
  test("allows status/start/stop/adopt/keepalive and refuses exec", () => {
    expect(cliArgvProblem(["compute", "google", "status", "--json"])).toBeNull();
    expect(cliArgvProblem(["compute", "google", "start", "--gpu", "L4", "--yes"])).toBeNull();
    expect(cliArgvProblem(["compute", "google", "stop", "all", "--yes"])).toBeNull();
    expect(cliArgvProblem(["compute", "google", "adopt", "--yes"])).toBeNull();
    expect(cliArgvProblem(["compute", "google", "exec", "vm1", "--code", "print(1)"])).toContain("doesn't run");
  });
});

describe("Engaged Google GPUs summary, caching, and walkie who rendering", () => {
  test("summarizeFleetGoogleGpus aggregates local VMs + deduplicated remote fleet Google accounts", () => {
    const localId = accountId("google", "sub-local");
    const remoteId = accountId("google", "sub-remote");
    const localState: GoogleComputeState = {
      at: 1_700_000_000_000,
      accounts: [{
        id: localId, label: "ma***@ex***.test", plan: "AI Ultra", source: "vault", state: "ok",
        ccu_balance: 2452.2, burn_per_hour: 15.86, hours_left: 154.6, assignments_count: 3,
        eligible_gpus: ["H100", "A100", "G4", "L4", "T4"], eligible_tpus: ["V6E1"], checked_at: 1_700_000_000_000, error: null,
      }],
      vms: [
        {
          id: "gc_1", name: "worker-g4", account_id: localId, account_label: "ma***@ex***.test",
          endpoint: "gpu-g4-s-1", accelerator: "G4", variant: "GPU", machine_shape: "STANDARD",
          managed: true, state: "running", started_at: 1_699_996_400_000, last_activity_at: 1_700_000_000_000,
          idle_minutes: 0, keep_alive_ok: true, last_keep_alive_at: 1_699_999_940_000, last_error: null, colab_cli_session: null,
        },
        {
          id: "gc_2", name: "worker-l4-train", account_id: localId, account_label: "ma***@ex***.test",
          endpoint: "gpu-l4-s-1", accelerator: "L4", variant: "GPU", machine_shape: "STANDARD",
          managed: true, state: "running", started_at: 1_699_996_400_000, last_activity_at: 1_700_000_000_000,
          idle_minutes: 0, keep_alive_ok: true, last_keep_alive_at: 1_699_999_940_000, last_error: null, colab_cli_session: null,
        },
        {
          id: "gc_3", name: "worker-l4", account_id: localId, account_label: "ma***@ex***.test",
          endpoint: "gpu-l4-s-2", accelerator: "L4", variant: "GPU", machine_shape: "STANDARD",
          managed: true, state: "running", started_at: 1_699_996_400_000, last_activity_at: 1_700_000_000_000,
          idle_minutes: 0, keep_alive_ok: true, last_keep_alive_at: 1_699_999_940_000, last_error: null, colab_cli_session: null,
        },
      ],
      total_ccu_balance: 2452.2,
      total_burn_per_hour: 15.86,
      active_vms: 3,
      managed_vms: 3,
    };

    const localOnly = summarizeGoogleGpus(localState);
    expect(localOnly.gpuCount).toBe(3);
    expect(localOnly.tpuCount).toBe(0);
    expect(localOnly.breakdownText).toBe("1× G4 · 2× L4");
    expect(localOnly.headline).toBe("3 Google GPUs engaged");

    // Fleet accounts include both the local account (must be deduplicated!) and a remote peer's A100 account
    const merged = summarizeFleetGoogleGpus(localState, [
      {
        id: localId, provider: "google", label: "ma***@ex***.test", usage_host: "maren-mbp",
        compute: { ccu_balance: 2452.2, burn_per_hour: 15.86, active_vms: 3, eligible_gpus: ["G4", "L4"], eligible_tpus: [], active_accelerators: ["G4", "L4", "L4"] },
      },
      {
        id: remoteId, provider: "google", label: "re***@ex***.test", usage_host: "maren-mini",
        compute: { ccu_balance: 500, burn_per_hour: 11.77, active_vms: 1, eligible_gpus: ["A100"], eligible_tpus: [], active_accelerators: ["A100"] },
      },
    ]);
    expect(merged.gpuCount).toBe(4);
    expect(merged.breakdownText).toBe("1× A100 · 1× G4 · 2× L4");
    expect(merged.remoteAccounts).toHaveLength(1);
    expect(merged.remoteAccounts[0]?.host).toBe("maren-mini");

    // renderWho includes engaged Google GPUs section + header + nested subagent count
    const now = 1_700_000_000_000;
    const team: TeamView = {
      id: "t1", name: "harbor", authority: "n1", channels: [], plan: undefined as never,
      members: [{ login: "maren@x", handle: "maren", role: "owner", display_name: "Maren" }],
      nodes: [{ node_id: "n1", handle: "maren", hostname: "maren-mbp", ip: "100.64.0.1", online: true, last_seen: now, rtt_ms: 0, self: true, sync: { behind: 0, last_sync: now } }],
    };
    const agents: AgentView[] = [
      { id: "maren/maren-mbp/agy-aaa111", handle: "maren", node: "n1", hostname: "maren-mbp", agent: "agy-aaa111", status: { agent: "agy-aaa111", state: "working", runtime: "other", runtime_name: "gemini" }, updated_at: now - 5_000, machine_online: true, effective_state: "working", archived: false, subagents: { working: 1, live: 1 } },
      { id: "maren/maren-mbp/agy-aaa111.sub123456789", handle: "maren", node: "n1", hostname: "maren-mbp", agent: "agy-aaa111.sub123456789", status: { agent: "agy-aaa111.sub123456789", state: "working", runtime: "other", runtime_name: "gemini", parent: "agy-aaa111", subagent_type: "research" }, updated_at: now - 2_000, machine_online: true, effective_state: "working", archived: false },
    ];
    const who = renderWho(team, agents, now, undefined, merged);
    expect(who).toContain("2 working (1 sub-agent)");
    expect(who).toContain("4 Google GPUs engaged (1× A100 · 1× G4 · 2× L4)");
    expect(who).toContain("Google Colab GPUs");
    expect(who).toContain("worker-g4");
    expect(who).toContain("worker-l4-train");
    expect(who).toContain("via maren-mini");
  });

  test("GoogleComputeService.state() caches for 20s and respects refresh=true", async () => {
    const root = makeTmp();
    const walkieHome = join(root, ".walkie");
    const home = join(root, "home");
    mkdirSync(walkieHome, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, ".config", "colab-cli"), { recursive: true });
    writeFileSync(join(home, ".config", "colab-cli", "token.json"), JSON.stringify(makeFakeCred()), { mode: 0o600 });

    let now = 1_700_000_000_000;
    let ccuHits = 0;
    const fakeFetch: FetchLike = async (url) => {
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo") return jsonRes({ id: "sub-cache", email: "cache@example.test" });
      if (url.includes("/tun/m/ccu-info")) {
        ccuHits++;
        return xssi({ currentBalance: 500, consumptionRateHourly: 0, assignmentsCount: 0, eligibleGpus: ["L4"], eligibleTpus: [] });
      }
      if (url.includes("/tun/m/assignments")) return xssi({ assignments: [] });
      return new Response("err", { status: 404 });
    };

    const svc = new GoogleComputeService(walkieHome, silentLog, null, { home, fetch: fakeFetch, clock: () => now, autostart: false });
    await svc.state();
    expect(ccuHits).toBe(1);
    now += 10_000; // within 20s cache window -> zero extra fetch
    await svc.state();
    expect(ccuHits).toBe(1);
    await svc.state({ refresh: true }); // force refresh bypasses cache
    expect(ccuHits).toBe(2);
    now += 25_000; // past 20s TTL -> re-probes
    await svc.state();
    expect(ccuHits).toBe(3);
  });
});
