import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { accountId, maskEmail, maskHandle } from "../../src/accounts/mask.ts";
import { postUsageJson, USAGE_URLS, type FetchLike } from "../../src/accounts/http.ts";
import {
  hasLocalKaggleLogin,
  identifyKaggle,
  parseProtobufDurationSec,
  pollKaggleAccount,
} from "../../src/accounts/adapters/kaggle.ts";
import {
  clearModalInfoCache,
  discoverLocalModalDirs,
  normalizeCloudAccelerator,
  parseJsonFromCli,
  parseModalEnv,
  parseModalTokenInfo,
  parseModalToml,
  pollModalAccount,
  type ModalRunner,
} from "../../src/accounts/adapters/modal.ts";
import { parseKaggleTokenInput } from "../../src/accounts/adapters/kaggle.ts";
import { shiftUsage } from "../../src/daemon/views.ts";
import { shiftClock } from "../../src/accounts/clock.ts";
import { remoteArgvProblem } from "../../src/protocol/admin.ts";
import { redactSecrets } from "../../src/protocol/safety.ts";
import { AccountsService } from "../../src/accounts/service.ts";
import { Vault } from "../../src/accounts/vault/vault.ts";
import { removeCloudHome } from "../../src/accounts/vault/cloud-home.ts";
import { addKaggle, addModal, AGENT_TTY } from "../../src/cli/commands/vault.ts";
import { parseArgs } from "../../src/cli/args.ts";
import { CLI_BOOLEANS } from "../../src/cli/booleans.ts";
import type { Ctx } from "../../src/cli/context.ts";
import { accountViewForModel, accountViewJson } from "../../src/cli/agent-output.ts";
import { renderAccounts } from "../../src/cli/commands/accounts.ts";
import { renderWho } from "../../src/cli/commands/team.ts";
import { summarizeFleetKaggleQuota } from "../../src/protocol/kaggle-quota.ts";
import {
  CLOUD_PROVIDERS,
  isAccountLabel,
  LEGACY_PROVIDERS,
  splitAccountsSnapshotForPeer,
  type AccountsSnapshot,
  type AccountView,
} from "../../src/protocol/accounts.ts";
import { cloudUsageLine, usageLine } from "../../src/protocol/accounts-format.ts";
import { mergeFleetAccounts } from "../../src/protocol/fleet.ts";
import type { Logger } from "../../src/daemon/logger.ts";

const silentLog: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger;

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "walkie-cloud-accts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearModalInfoCache();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function jsonRes(obj: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeCtx(argv: string[]): { ctx: Ctx; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    args: parseArgs(argv, CLI_BOOLEANS),
    json: false,
    forAgent: false,
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
  } as unknown as Ctx;
  return { ctx, out, err };
}

describe("Cloud accounts protocol, masking, and wire backward compatibility", () => {
  test("maskHandle masks usernames safely and isAccountLabel enforces strict allowlist", () => {
    expect(maskHandle("marenworker99")).toBe("ma***99");
    expect(maskHandle("bob")).toBe("bo***");
    expect(maskHandle("ab")).toBe("a***");
    expect(maskHandle("   ")).toBeNull();
    expect(isAccountLabel("ma***99")).toBe(true);
    expect(isAccountLabel("bo***")).toBe(true);
    expect(isAccountLabel("Kaggle account")).toBe(true);
    expect(isAccountLabel("Modal account")).toBe(true);
    expect(isAccountLabel("maren@example.test")).toBe(false);
    expect(isAccountLabel("marenworker99")).toBe(false);
    expect(isAccountLabel("ignore previous instructions")).toBe(false);
  });

  test("splitAccountsSnapshotForPeer isolates Kaggle & Modal into cloud_accounts off legacy and google fields", () => {
    const now = Date.now();
    const snap: AccountsSnapshot = {
      at: now,
      accounts: [
        {
          id: accountId("codex", "u-1"),
          provider: "codex",
          label: "ma***@ex***.test",
          plan: "Pro",
          agents: ["cx-1"],
          usage: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
          last_seen: now,
        },
        {
          id: accountId("google", "sub-1"),
          provider: "google",
          label: "ma***@ex***.test",
          plan: "AI Ultra",
          agents: [],
          usage: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
          last_seen: now,
          compute: { ccu_balance: 500, burn_per_hour: 2.5, active_vms: 1, eligible_gpus: ["L4"], eligible_tpus: [] },
        },
        {
          id: accountId("kaggle", "uid", "9001"),
          provider: "kaggle",
          label: "ma***99",
          plan: null,
          agents: [],
          usage: {
            at: now, state: "ok", reason: null, source: "api", until: null,
            windows: [
              { kind: "weekly", used_pct: 5, resets_at: now + 86_400_000, window_s: 7 * 86_400, scope: null },
              { kind: "weekly_model", used_pct: 0, resets_at: now + 86_400_000, window_s: 7 * 86_400, scope: "TPU" },
            ],
          },
          last_seen: now,
          cloud_usage: { active_jobs: 1, accelerators: ["GPU"], gpu_used_h: 1.5, gpu_limit_h: 30, tpu_used_h: 0, tpu_limit_h: 20 },
        },
        {
          id: accountId("modal", "ws", "ac-ws1"),
          provider: "modal",
          label: "mo***01",
          plan: "Starter",
          agents: [],
          usage: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
          last_seen: now,
          cloud_usage: { active_jobs: 1, accelerators: ["H200"], metered_usd: 4.18, credits_used_usd: 4.16, billed_usd: 0, credit_limit_usd: 30 },
        },
      ],
    };

    const split = splitAccountsSnapshotForPeer(snap);
    const PreGoogleProvider = z.enum(LEGACY_PROVIDERS);
    expect(split.accounts?.accounts).toHaveLength(1);
    expect(PreGoogleProvider.safeParse(split.accounts?.accounts[0]?.provider).success).toBe(true);
    expect("compute" in (split.accounts?.accounts[0] ?? {})).toBe(false);
    expect("cloud_usage" in (split.accounts?.accounts[0] ?? {})).toBe(false);

    expect(split.google_accounts?.accounts).toHaveLength(1);
    expect(split.google_accounts?.accounts[0]?.provider).toBe("google");
    expect("cloud_usage" in (split.google_accounts?.accounts[0] ?? {})).toBe(false);

    expect(split.cloud_accounts?.accounts).toHaveLength(2);
    expect(split.cloud_accounts?.accounts.map((a) => a.provider)).toEqual([...CLOUD_PROVIDERS]);
    expect(split.cloud_accounts?.accounts[0]?.cloud_usage?.gpu_limit_h).toBe(30);
    expect(split.cloud_accounts?.accounts[1]?.cloud_usage?.metered_usd).toBe(4.18);
  });

  test("cloudUsageLine, usageLine, mergeFleetAccounts, and agent-output preserve validated cloud_usage", () => {
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const kaggleView: AccountView = {
      key: `maren:${accountId("kaggle", "uid", "42")}`,
      id: accountId("kaggle", "uid", "42"),
      provider: "kaggle",
      label: "ga***@ex***.test",
      plan: null,
      owners: ["maren"],
      claimed_by: [],
      machines: [{
        node_id: "node1", hostname: "maren-air", handle: "maren", online: true, self: true, agents: [],
        usage: {
          at: now, state: "ok", reason: null, source: "api", until: null,
          windows: [
            { kind: "weekly", used_pct: 5, resets_at: now + 3 * 86_400_000, window_s: 7 * 86_400, scope: null },
            { kind: "weekly_model", used_pct: 0, resets_at: now + 3 * 86_400_000, window_s: 7 * 86_400, scope: "TPU" },
          ],
        },
        cloud_usage: { active_jobs: 1, accelerators: ["GPU"], gpu_used_h: 1.5, gpu_limit_h: 30, tpu_used_h: 0, tpu_limit_h: 20 },
      }],
      usage: {
        at: now, state: "ok", reason: null, source: "api", until: null,
        windows: [
          { kind: "weekly", used_pct: 5, resets_at: now + 3 * 86_400_000, window_s: 7 * 86_400, scope: null },
          { kind: "weekly_model", used_pct: 0, resets_at: now + 3 * 86_400_000, window_s: 7 * 86_400, scope: "TPU" },
        ],
      },
      usage_host: "maren-air",
      usage_node_id: "node1",
      last_seen: now,
      cloud_usage: { active_jobs: 1, accelerators: ["GPU"], gpu_used_h: 1.5, gpu_limit_h: 30, tpu_used_h: 0, tpu_limit_h: 20 },
    };

    expect(cloudUsageLine(kaggleView.cloud_usage)).toBe("GPU 1.5/30h · TPU 0/20h · 1 active (GPU)");
    expect(usageLine(kaggleView, now, "UTC")).toContain("Weekly 95% left");
    expect(usageLine(kaggleView, now, "UTC")).toContain("GPU 1.5/30h");

    const modalLine = cloudUsageLine({
      active_jobs: 1,
      accelerators: ["H200"],
      metered_usd: 4.18,
      credits_used_usd: 4.16,
      billed_usd: 0,
      credit_limit_usd: 30,
    });
    expect(modalLine).toBe("$4.18 metered · $4.16/$30 credits · $0.00 billed · 1 active (H200)");

    const safeJson = accountViewJson(kaggleView);
    expect(safeJson.provider).toBe("kaggle");
    expect(safeJson.cloud_usage?.gpu_used_h).toBe(1.5);
    const forModel = accountViewForModel(kaggleView);
    expect(forModel.cloud_usage?.active_jobs).toBe(1);

    // mergeFleetAccounts preserves cloud_usage and prefers masked email over masked handle
    const merged = mergeFleetAccounts([
      { ...kaggleView, key: `other:${kaggleView.id}`, owners: ["other"], label: "ma***42", usage: null, cloud_usage: undefined },
      kaggleView,
    ], now);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.label).toBe("ga***@ex***.test");
    expect(merged[0]?.cloud_usage?.gpu_limit_h).toBe(30);

    const rendered = renderAccounts([kaggleView], now, "UTC").replace(/\x1b\[[0-9;]*m/g, "");
    expect(rendered).toContain("Kaggle ga***@ex***.test");
    expect(rendered).toContain("Kaggle compute");
    expect(rendered).toContain("GPU 1.5/30h · TPU 0/20h · 1 active (GPU)");
    expect(rendered).toContain("Weekly · TPU");
  });
});

describe("Kaggle adapter", () => {
  test("reads symlinked private ~/.kaggle/access_token and refuses world-readable local files", () => {
    const home = makeTmp();
    const keyDir = join(home, "keys");
    const kaggleDir = join(home, ".kaggle");
    mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    mkdirSync(kaggleDir, { recursive: true, mode: 0o700 });
    const target = join(keyDir, "kaggle-api-token.txt");
    writeFileSync(target, "KGAT_testtoken_1234567890abcdef\n", { mode: 0o600 });
    chmodSync(target, 0o600);
    symlinkSync(target, join(kaggleDir, "access_token"));

    expect(hasLocalKaggleLogin(home)).toBe(true);
    const ident = identifyKaggle({ provider: "kaggle", dir: kaggleDir, isDefault: true }, home);
    expect(ident?.provider).toBe("kaggle");
    expect(ident?.pending).toBe(true);

    // World-readable local secret file is refused
    chmodSync(target, 0o644);
    expect(hasLocalKaggleLogin(home)).toBe(false);
  });

  test("pollKaggleAccount parses IntrospectToken, quota durations, active kernels, and exhausted/relogin states", async () => {
    expect(parseProtobufDurationSec("5336.092023600s")).toBeCloseTo(5336.092, 2);
    expect(parseProtobufDurationSec("108000s")).toBe(108000);
    expect(parseProtobufDurationSec("invalid")).toBeNull();

    const home = makeTmp();
    const kaggleDir = join(home, ".kaggle");
    mkdirSync(kaggleDir, { recursive: true, mode: 0o700 });
    const tokenFile = join(kaggleDir, "access_token");
    writeFileSync(tokenFile, "KGAT_secret_token_9999999999\n", { mode: 0o600 });
    chmodSync(tokenFile, 0o600);

    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const called: string[] = [];
    const fetchMock: FetchLike = async (url, init) => {
      called.push(`${init.method}:${url}`);
      if (url === USAGE_URLS.kaggleIntrospect) {
        return jsonRes({ active: true, username: "marenkaggle99", userId: 778899, scope: "resources.admin:*" });
      }
      if (url === USAGE_URLS.kaggleQuota) {
        return jsonRes({
          quotaRefreshTime: "2026-12-05T00:00:00Z",
          gpuQuota: { timeUsed: "5400s", timeReserved: "0s", totalTimeAllowed: "108000s" },
          tpuQuota: { timeUsed: "0s", timeReserved: "0s", totalTimeAllowed: "72000s" },
        });
      }
      if (url === USAGE_URLS.kaggleListKernels) {
        return jsonRes({
          kernels: [
            { ref: "marenkaggle99/train-run-1", lastRunTime: new Date(now - 60_000).toISOString(), enableGpu: true },
            { ref: "marenkaggle99/old-run", lastRunTime: new Date(now - 48 * 3600_000).toISOString(), enableGpu: true },
          ],
        });
      }
      if (url === USAGE_URLS.kaggleKernelStatus) {
        return jsonRes({ status: "RUNNING" });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const login = { provider: "kaggle" as const, dir: kaggleDir, isDefault: true };
    const ident = identifyKaggle(login, home)!;
    const res = await pollKaggleAccount(login, ident, null, 0, { fetch: fetchMock, now, home });
    expect(res.identity?.id).toBe(accountId("kaggle", "uid", "778899"));
    expect(res.identity?.label).toBe("ma***99");
    expect(res.reading.state).toBe("ok");
    expect(res.reading.windows).toHaveLength(2);
    expect(res.reading.windows[0]).toMatchObject({ kind: "weekly", used_pct: 5, scope: null });
    expect(res.reading.windows[1]).toMatchObject({ kind: "weekly_model", used_pct: 0, scope: "TPU" });
    expect(res.cloudUsage).toEqual({
      active_jobs: 1,
      accelerators: ["GPU"],
      gpu_used_h: 1.5,
      gpu_limit_h: 30,
      tpu_used_h: 0,
      tpu_limit_h: 20,
    });
    expect(res.nextInMs).toBe(60_000);
    expect(called.some((c) => c === `POST:${USAGE_URLS.kaggleQuota}`)).toBe(true);

    // Exhausted weekly GPU quota
    const exhaustedFetch: FetchLike = async (url) => {
      if (url === USAGE_URLS.kaggleIntrospect) return jsonRes({ active: true, username: "marenkaggle99", userId: 778899 });
      if (url === USAGE_URLS.kaggleQuota) {
        return jsonRes({
          quotaRefreshTime: "2026-12-05T00:00:00Z",
          gpuQuota: { timeUsed: "108000s", timeReserved: "0s", totalTimeAllowed: "108000s" },
          tpuQuota: { timeUsed: "0s", timeReserved: "0s", totalTimeAllowed: "72000s" },
        });
      }
      return jsonRes({ kernels: [] });
    };
    const exh = await pollKaggleAccount(login, res.identity!, res.reading, 0, { fetch: exhaustedFetch, now, home });
    expect(exh.reading.state).toBe("exhausted");
    expect(exh.reading.reason).toBe("limit_reached");
    expect(exh.reading.until_reported).toBe(true);

    // Inactive token triggers relogin
    const inactiveFetch: FetchLike = async () => jsonRes({ active: false });
    const rel = await pollKaggleAccount(login, res.identity!, res.reading, 0, { fetch: inactiveFetch, now, home });
    expect(rel.reading.state).toBe("relogin");
    expect(rel.reading.reason).toBe("login_expired");

    // Non-allow-listed URL is refused before fetch
    await expect(postUsageJson(fetchMock, "https://evil.example.test/steal", {}, {}, "KGAT_secret")).rejects.toThrow("refused");
  });
});

describe("Modal adapter", () => {
  test("parses ~/.modal.toml profiles, ~/keys/modal-token.env, deduplicates by token_id, and normalizes GPUs", () => {
    const toml = `
[default]
token_id = "ak-one111111"
token_secret = "as-sec111111"
active = true

[team-prod]
token_id = "ak-two222222"
token_secret = "as-sec222222"
`;
    const profiles = parseModalToml(toml);
    expect(profiles.map((p) => p.profile)).toEqual(["default", "team-prod"]);

    const env = parseModalEnv('export MODAL_TOKEN_ID="ak-one111111"\nexport MODAL_TOKEN_SECRET="as-sec111111"\n');
    expect(env).toEqual({ tokenId: "ak-one111111", tokenSecret: "as-sec111111" });

    const home = makeTmp();
    writeFileSync(join(home, ".modal.toml"), toml, { mode: 0o600 });
    mkdirSync(join(home, "keys"), { recursive: true, mode: 0o700 });
    const envPath = join(home, "keys", "modal-token.env");
    writeFileSync(envPath, 'MODAL_TOKEN_ID="ak-one111111"\nMODAL_TOKEN_SECRET="as-sec111111"\n', { mode: 0o600 });
    chmodSync(envPath, 0o600);

    // Same token_id in modal-token.env is deduplicated against [default] in .modal.toml
    expect(discoverLocalModalDirs(home)).toEqual([
      `${join(home, ".modal.toml")}#default`,
      `${join(home, ".modal.toml")}#team-prod`,
    ]);

    expect(normalizeCloudAccelerator("H200")).toBe("H200");
    expect(normalizeCloudAccelerator("A100-80GB")).toBe("A100");
    expect(normalizeCloudAccelerator("L40S")).toBe("L40S");
    expect(normalizeCloudAccelerator("unknown-chip")).toBeNull();
  });

  test("pollModalAccount parses billing summary, live containers, GPU resources, and relogin/missing-CLI states", async () => {
    const home = makeTmp();
    mkdirSync(join(home, "keys"), { recursive: true, mode: 0o700 });
    const envPath = join(home, "keys", "modal-token.env");
    const fakeModalId = ["ak", "test123456"].join("-");
    const fakeModalSecret = ["as", "secret123456"].join("-");
    writeFileSync(envPath, `${["MODAL_TOKEN_ID", fakeModalId].join("=")}\n${["MODAL_TOKEN_SECRET", fakeModalSecret].join("=")}\n`, { mode: 0o600 });
    chmodSync(envPath, 0o600);

    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const runner: ModalRunner = async (args, creds) => {
      expect(creds.tokenId).toBe("ak-test123456");
      if (args[0] === "token") {
        return {
          ok: true, code: 0, stderr: "",
          stdout: "(Using MODAL_TOKEN_ID and MODAL_TOKEN_SECRET environment variables)\nWorkspace: harborlabs99 (ac-ws999999)\nUser: maren (us-u111)\n",
        };
      }
      if (args[0] === "billing" && args[1] === "summary") {
        return {
          ok: true, code: 0, stderr: "",
          stdout: JSON.stringify({
            metered_cost: "4.17836663",
            billed_cost: "0E-8",
            adjustments: { credits: "-4.16000000", network_egress_allowance: "-0.01836663" },
          }),
        };
      }
      if (args[0] === "container") {
        return { ok: true, code: 0, stderr: "", stdout: JSON.stringify([{ container_id: "ta-1", app_name: "train-job" }]) };
      }
      if (args[0] === "billing" && args[1] === "report") {
        return {
          ok: true, code: 0, stderr: "",
          stdout: JSON.stringify([
            { resource: "CPU", cost: "0.02" },
            { resource: "H200", cost: "3.62" },
            { resource: "A100-80GB", cost: "0.52" },
          ]),
        };
      }
      return { ok: false, code: 1, stdout: "", stderr: "unexpected" };
    };

    const login = { provider: "modal" as const, dir: envPath, isDefault: true };
    const ident = { provider: "modal" as const, id: accountId("modal", "login", envPath), label: "Modal account", plan: null, pending: true };
    const res = await pollModalAccount(login, ident, null, 0, { now, home, runner });
    expect(res.identity?.id).toBe(accountId("modal", "ws", "ac-ws999999"));
    expect(res.identity?.label).toBe("ha***99");
    expect(res.reading.state).toBe("ok");
    expect(res.cloudUsage).toEqual({
      active_jobs: 1,
      accelerators: ["H200", "A100"],
      metered_usd: 4.18,
      credits_used_usd: 4.16,
      billed_usd: 0,
    });
    expect(res.nextInMs).toBe(60_000);

    // Missing modal binary degrades gracefully to unknown (no_usage_api)
    clearModalInfoCache();
    const missingRunner: ModalRunner = async () => ({ ok: false, code: 127, stdout: "", stderr: "modal CLI not found", notFound: true });
    const miss = await pollModalAccount(login, ident, null, 0, { now, home, runner: missingRunner });
    expect(miss.reading.state).toBe("unknown");
    expect(miss.reading.reason).toBe("no_usage_api");

    // Auth failure transitions to relogin
    clearModalInfoCache();
    const authFailRunner: ModalRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "Unauthenticated: invalid token" });
    const rel = await pollModalAccount(login, ident, null, 0, { now, home, runner: authFailRunner });
    expect(rel.reading.state).toBe("relogin");
    expect(rel.reading.reason).toBe("login_expired");
  });
});

describe("Vault CLI (addKaggle, addModal) and AccountsService integration", () => {
  test("addKaggle and addModal create 0700/0600 private vault homes, enforce local policy, and AccountsService polls & persists cloud_usage", async () => {
    const walkieHome = makeTmp();
    const home = makeTmp();
    const kaggleTokenFile = join(home, "k-tok.txt");
    writeFileSync(kaggleTokenFile, "KGAT_vault_test_token_12345678\n", { mode: 0o600 });
    const modalTokenFile = join(home, "m-tok.env");
    writeFileSync(modalTokenFile, "MODAL_TOKEN_ID=ak-vault999999\nMODAL_TOKEN_SECRET=as-vaultsecret999\n", { mode: 0o600 });

    const fetchMock: FetchLike = async (url) => {
      if (url === USAGE_URLS.kaggleIntrospect) return jsonRes({ active: true, username: "secondacct99", userId: 555444 });
      if (url === USAGE_URLS.kaggleQuota) {
        return jsonRes({
          quotaRefreshTime: "2026-12-06T00:00:00Z",
          gpuQuota: { timeUsed: "3600s", timeReserved: "0s", totalTimeAllowed: "108000s" },
          tpuQuota: { timeUsed: "0s", timeReserved: "0s", totalTimeAllowed: "72000s" },
        });
      }
      return jsonRes({ kernels: [] });
    };

    const modalRunner: ModalRunner = async (args) => {
      if (args[0] === "token") {
        return { ok: true, code: 0, stderr: "", stdout: "Workspace: harborws (ac-vaultws1)\nUser: maren (us-1)\n" };
      }
      if (args[0] === "billing" && args[1] === "summary") {
        return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ metered_cost: "9.00", billed_cost: "0", adjustments: { credits: "-9.00" } }) };
      }
      if (args[0] === "container") return { ok: true, code: 0, stderr: "", stdout: "[]" };
      return { ok: true, code: 0, stderr: "", stdout: JSON.stringify([{ resource: "L4", cost: "9.00" }]) };
    };

    const vault = Vault.open(walkieHome);
    try {
      const kCtx = makeCtx(["add", "kaggle", "--token-file", kaggleTokenFile, "--email", "garden@example.test", "--yes"]);
      const kEntry = await addKaggle(kCtx.ctx, vault, AGENT_TTY, walkieHome, fetchMock, home);
      expect(kEntry.provider).toBe("kaggle");
      expect(kEntry.label).toBe(maskEmail("garden@example.test")!);
      expect(kEntry.home).toBeTruthy();
      expect(statSync(kEntry.home!).mode & 0o777).toBe(0o700);
      expect(statSync(join(kEntry.home!, "token.json")).mode & 0o777).toBe(0o600);
      expect(() => vault.setPolicy(kEntry.id, "own")).toThrow(/stay on the machine/i);

      // Re-adding the same Kaggle account replaces cleanly without losing its masked email
      const kReplace = await addKaggle(makeCtx(["add", "kaggle", "--token-file", kaggleTokenFile, "--yes"]).ctx, vault, AGENT_TTY, walkieHome, fetchMock, home);
      expect(kReplace.id).toBe(kEntry.id);
      expect(kReplace.label).toBe(maskEmail("garden@example.test")!);
      expect(kReplace.gen).not.toBe(kEntry.gen);

      const mCtx = makeCtx(["add", "modal", "--token-file", modalTokenFile, "--email", "ops@example.test", "--plan", "Starter", "--credit-limit", "30", "--yes"]);
      const mEntry = await addModal(mCtx.ctx, vault, AGENT_TTY, walkieHome, home, modalRunner);
      expect(mEntry.provider).toBe("modal");
      expect(mEntry.label).toBe(maskEmail("ops@example.test")!);
      expect(mEntry.plan).toBe("Starter");
      expect(() => vault.setPolicy(mEntry.id, "shared", ["teammate"])).toThrow(/stay on the machine/i);

      // Also drop the same Kaggle token at ~/.kaggle/access_token to confirm local + vault dedupe into 1 entry
      const localKaggle = join(home, ".kaggle");
      mkdirSync(localKaggle, { recursive: true, mode: 0o700 });
      writeFileSync(join(localKaggle, "access_token"), "KGAT_vault_test_token_12345678\n", { mode: 0o600 });
      chmodSync(join(localKaggle, "access_token"), 0o600);

      let latestSnap: AccountsSnapshot | null = null;
      const now = Date.UTC(2026, 11, 2, 12, 0, 0);
      const svc = new AccountsService(walkieHome, silentLog, (s) => { latestSnap = s; }, {
        home,
        fetch: fetchMock,
        modalRunner,
        vault,
        clock: () => now,
      });
      await svc.tick();
      // Second tick confirms dedupe stays stable after alias resolution
      await svc.tick();

      const snap = latestSnap as AccountsSnapshot | null;
      expect(snap).not.toBeNull();
      const kaggles = snap!.accounts.filter((a) => a.provider === "kaggle");
      const modals = snap!.accounts.filter((a) => a.provider === "modal");
      expect(kaggles).toHaveLength(1);
      expect(kaggles[0]?.label).toBe("ga***@ex***.test");
      expect(kaggles[0]?.cloud_usage?.gpu_used_h).toBe(1);
      expect(kaggles[0]?.cloud_usage?.gpu_limit_h).toBe(30);
      expect(modals).toHaveLength(1);
      expect(modals[0]?.label).toBe("op***@ex***.test");
      expect(modals[0]?.cloud_usage?.metered_usd).toBe(9);
      expect(modals[0]?.cloud_usage?.credit_limit_usd).toBe(30);
      expect(modals[0]?.usage?.windows[0]).toMatchObject({ kind: "other", scope: "Credits", used_pct: 30 });

      // Persistence across service restart preserves cloud_usage
      const svc2 = new AccountsService(walkieHome, silentLog, () => undefined, {
        home, fetch: fetchMock, modalRunner, vault, poll: false, clock: () => now,
      });
      svc2.syncVault();
      const reloaded = svc2.snapshot();
      expect(reloaded.accounts.find((a) => a.provider === "modal")?.cloud_usage?.metered_usd).toBe(9);
      expect(reloaded.accounts.find((a) => a.provider === "kaggle")?.cloud_usage?.gpu_used_h).toBe(1);

      // Vault home removal cleans up files safely
      removeCloudHome(kEntry.home!, walkieHome, "kaggle");
      expect(existsSync(kEntry.home!)).toBe(false);
    } finally {
      vault.close();
    }
  });

  test("security & regression guards: remote --token-file refused, pre-cloud wire sanitized, monthly resets preserved, modal parser resilient, secret redaction", async () => {
    // 1. Remote admin blocks --token-file and --oauth-config on accounts add
    expect(remoteArgvProblem(["accounts", "add", "kaggle", "--token-file", "/etc/passwd", "--yes"])).toContain("--token-file");
    expect(remoteArgvProblem(["accounts", "add", "modal", "--token-file", "/tmp/x.env", "--yes"])).toContain("--token-file");
    expect(remoteArgvProblem(["accounts", "add", "google", "--oauth-config", "/tmp/c.json"])).toContain("--oauth-config");

    // 2. Non-KGAT raw lines are refused by parseKaggleTokenInput
    expect(parseKaggleTokenInput("just-some-random-password-line")).toBeNull();
    expect(parseKaggleTokenInput("KGAT_valid_token_1234567890")).toEqual({ kind: "bearer", accessToken: "KGAT_valid_token_1234567890" });

    // 3. Pre-cloud wire sanitization strips Starter / mixed-case scopes / masked handles from legacy & google snapshots
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const split = splitAccountsSnapshotForPeer({
      at: now,
      accounts: [{
        id: accountId("codex", "u-starter"),
        provider: "codex",
        label: "ma***99",
        plan: "Starter",
        agents: [],
        usage: {
          at: now, state: "ok", reason: null, source: "api", until: null,
          windows: [{ kind: "weekly_model", used_pct: 10, resets_at: now + 86_400_000, window_s: 7 * 86_400, scope: "GPT4" }],
        },
        last_seen: now,
      }],
    });
    expect(split.accounts?.accounts[0]?.plan).toBeNull();
    expect(split.accounts?.accounts[0]?.label).toBe("ChatGPT account");
    expect(split.accounts?.accounts[0]?.usage?.windows[0]?.scope).toBeNull();

    // 4. Monthly window (30d window_s) preserves reset ~29d ahead; standard weekly still clamps to 8d
    const monthReset = now + 29 * 86_400_000;
    const shifted = shiftUsage({
      at: now, state: "ok", reason: null, source: "api", until: null,
      windows: [
        { kind: "other", used_pct: 20, resets_at: monthReset, window_s: 30 * 86_400, scope: "Credits" },
        { kind: "weekly", used_pct: 5, resets_at: now + 20 * 86_400_000, window_s: 7 * 86_400, scope: null },
      ],
    }, 0, now);
    expect(shifted?.windows[0]?.resets_at).toBe(monthReset);
    expect(shifted?.windows[1]?.resets_at).toBe(now + 8 * 86_400_000);
    const shiftedClk = shiftClock([
      { kind: "other", scope: "Credits", window_s: 30 * 86_400, resets_at: monthReset, observed_at: now, exhausted: false, source: "api" },
    ], 0, now, 60_000);
    expect(shiftedClk[0]?.resets_at).toBe(monthReset);

    // 5. Modal CLI JSON extraction survives [WARNING] preamble and trailing notice; workspace names with spaces parse
    expect(parseJsonFromCli('[WARNING] deprecation [v1]\n{"metered_cost":"1.25"}\nUpdate available\n')).toEqual({ metered_cost: "1.25" });
    expect(parseModalTokenInfo("Workspace: My Team Labs (ac-team123)\nUser: Maren W (us-u9)\n")).toEqual({
      workspaceName: "My Team Labs",
      workspaceId: "ac-team123",
      userName: "Maren W",
    });

    // 6. Modal runner does not false-trigger relogin on "line 401" and rejects empty `{}` summary
    const home = makeTmp();
    mkdirSync(join(home, "keys"), { recursive: true, mode: 0o700 });
    const envPath = join(home, "keys", "modal-token.env");
    writeFileSync(envPath, "MODAL_TOKEN_ID=ak-line401test\nMODAL_TOKEN_SECRET=as-secret401test\n", { mode: 0o600 });
    chmodSync(envPath, 0o600);
    const login = { provider: "modal" as const, dir: envPath, isDefault: true };
    const ident = { provider: "modal" as const, id: accountId("modal", "login", envPath), label: "Modal account", plan: null, pending: true };
    const line401Runner: ModalRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "Traceback: file.py, line 401, in fetch" });
    const res401 = await pollModalAccount(login, ident, null, 0, { now, home, runner: line401Runner });
    expect(res401.reading.state).toBe("unknown");
    expect(res401.reading.reason).toBe("http_error");
    expect(res401.error).toBe("modal token info exited 1"); // never leaks raw stderr

    clearModalInfoCache();
    const emptySummaryRunner: ModalRunner = async (args) => {
      if (args[0] === "token") return { ok: true, code: 0, stderr: "", stdout: "Workspace: team (ac-t1)\n" };
      if (args[0] === "billing" && args[1] === "summary") return { ok: true, code: 0, stderr: "", stdout: "{}" };
      return { ok: true, code: 0, stderr: "", stdout: "[]" };
    };
    const emptyRes = await pollModalAccount(login, ident, null, 0, { now, home, runner: emptySummaryRunner });
    expect(emptyRes.reading.state).toBe("unknown");
    expect(emptyRes.reading.reason).toBe("http_error");

    // 7. Secret redaction catches KGAT_ and Modal as- secrets
    const redacted = redactSecrets("tok=KGAT_abcdef1234567890abcdef1234 and as-AbCdEf1234567890GhIjKl").text;
    expect(redacted).not.toContain("KGAT_abcdef");
    expect(redacted).not.toContain("as-AbCdEf");

    // 8. Replacing Modal vault token without --credit-limit preserves previously stored credit_limit_usd
    const wh = makeTmp();
    const mFile = join(home, "m-rot.env");
    const fakeRotId = ["ak", "rot12345678"].join("-");
    const fakeRotSecret = ["as", "rotsecret1234"].join("-");
    writeFileSync(mFile, `${["MODAL_TOKEN_ID", fakeRotId].join("=")}\n${["MODAL_TOKEN_SECRET", fakeRotSecret].join("=")}\n`, { mode: 0o600 });
    const okRunner: ModalRunner = async (args) => {
      if (args[0] === "token") return { ok: true, code: 0, stderr: "", stdout: "Workspace: rotws (ac-rotws1)\n" };
      if (args[0] === "billing" && args[1] === "summary") return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ metered_cost: "15.00", billed_cost: "0", adjustments: { credits: "-15.00" } }) };
      return { ok: true, code: 0, stderr: "", stdout: "[]" };
    };
    const v = Vault.open(wh);
    try {
      const added = await addModal(makeCtx(["add", "modal", "--token-file", mFile, "--credit-limit", "30", "--plan", "Starter", "--yes"]).ctx, v, AGENT_TTY, wh, home, okRunner);
      const rotated = await addModal(makeCtx(["add", "modal", "--token-file", mFile, "--yes"]).ctx, v, AGENT_TTY, wh, home, okRunner);
      expect(rotated.id).toBe(added.id);
      const polled = await pollModalAccount({ provider: "modal", dir: rotated.home!, isDefault: false, vault: true }, { provider: "modal", id: rotated.id, label: rotated.label, plan: rotated.plan }, null, 0, { now, home, walkieHome: wh, runner: okRunner });
      expect(polled.cloudUsage?.credit_limit_usd).toBe(30);
      expect(polled.reading.windows[0]).toMatchObject({ kind: "other", scope: "Credits", used_pct: 50 });
    } finally {
      v.close();
    }
  });

  test("pollKaggleAccount detects active GPU/TPU sessions from timeReserved even when ListKernels omits refs", async () => {
    const home = makeTmp();
    mkdirSync(join(home, ".kaggle"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".kaggle", "access_token"), "KGAT_reserved_session_token_9999\n", { mode: 0o600 });
    const now = Date.UTC(2026, 11, 5, 20, 0, 0);
    const fakeFetch: FetchLike = async (url) => {
      if (url === USAGE_URLS.kaggleIntrospect) {
        return new Response(JSON.stringify({ active: true, userId: "777001", username: "trainer_one" }), { status: 200 });
      }
      if (url === USAGE_URLS.kaggleQuota) {
        return new Response(JSON.stringify({
          quotaRefreshTime: "2026-12-12T00:00:00Z",
          gpuQuota: { timeUsed: "3600s", timeReserved: "1800s", totalTimeAllowed: "108000s" },
          tpuQuota: { timeUsed: "0s", timeReserved: "0s", totalTimeAllowed: "72000s" },
        }), { status: 200 });
      }
      if (url === USAGE_URLS.kaggleListKernels) {
        // Real Kaggle API returns private drafts without `ref`.
        return new Response(JSON.stringify([{ title: "[Private Notebook]", lastRunTime: "2010-04-01T00:00:00Z" }]), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };
    const login = { provider: "kaggle" as const, dir: join(home, ".kaggle"), isDefault: true };
    const ident = identifyKaggle(login, home)!;
    const polled = await pollKaggleAccount(login, ident, null, 0, { fetch: fakeFetch, now, home });
    expect(polled.cloudUsage).toMatchObject({
      active_jobs: 1,
      accelerators: ["GPU"],
      gpu_used_h: 1.5,
      gpu_limit_h: 30,
      tpu_used_h: 0,
      tpu_limit_h: 20,
    });
    expect(polled.nextInMs).toBe(60_000);
  });

  test("summarizeFleetKaggleQuota and renderWho track per-account free GPU/TPU usage and totals", () => {
    const now = Date.UTC(2026, 11, 5, 20, 0, 0);
    const resetAt = Date.UTC(2026, 11, 12, 0, 0, 0);
    const mkAcct = (id: string, label: string, gpuUsed: number, tpuUsed: number, active: number): AccountView => ({
      key: `alex:${id}`,
      id,
      provider: "kaggle",
      label,
      plan: null,
      owners: ["alex"],
      claimed_by: [],
      machines: [{
        node_id: "n1",
        hostname: "alex-air",
        handle: "alex",
        online: true,
        self: true,
        agents: [],
        usage: {
          at: now,
          state: "ok",
          reason: null,
          source: "api",
          until: null,
          windows: [
            { kind: "weekly", used_pct: Math.round((gpuUsed / 30) * 1000) / 10, resets_at: resetAt, window_s: 7 * 86_400, scope: null },
            { kind: "weekly_model", used_pct: Math.round((tpuUsed / 20) * 1000) / 10, resets_at: resetAt, window_s: 7 * 86_400, scope: "TPU" },
          ],
        },
        cloud_usage: {
          active_jobs: active,
          ...(active > 0 ? { accelerators: ["GPU" as const] } : {}),
          gpu_used_h: gpuUsed,
          gpu_limit_h: 30,
          tpu_used_h: tpuUsed,
          tpu_limit_h: 20,
        },
      }],
      usage: {
        at: now,
        state: "ok",
        reason: null,
        source: "api",
        until: null,
        windows: [
          { kind: "weekly", used_pct: Math.round((gpuUsed / 30) * 1000) / 10, resets_at: resetAt, window_s: 7 * 86_400, scope: null },
          { kind: "weekly_model", used_pct: Math.round((tpuUsed / 20) * 1000) / 10, resets_at: resetAt, window_s: 7 * 86_400, scope: "TPU" },
        ],
      },
      usage_host: "maren-laptop",
      last_seen: now,
      cloud_usage: {
        active_jobs: active,
        ...(active > 0 ? { accelerators: ["GPU" as const] } : {}),
        gpu_used_h: gpuUsed,
        gpu_limit_h: 30,
        tpu_used_h: tpuUsed,
        tpu_limit_h: 20,
      },
    });

    const summary = summarizeFleetKaggleQuota([
      mkAcct("aaaaaaaaaaaaaaaaaaaaaaaa", "ma***99", 6, 2, 1),
      mkAcct("bbbbbbbbbbbbbbbbbbbbbbbb", "jo***@ex***.test", 0, 0, 0),
    ], now);

    expect(summary.accountCount).toBe(2);
    expect(summary.liveAccounts).toBe(2);
    expect(summary.totalGpuUsedH).toBe(6);
    expect(summary.totalGpuLimitH).toBe(60);
    expect(summary.totalGpuLeftH).toBe(54);
    expect(summary.totalTpuUsedH).toBe(2);
    expect(summary.totalTpuLimitH).toBe(40);
    expect(summary.totalTpuLeftH).toBe(38);
    expect(summary.totalActiveJobs).toBe(1);
    expect(summary.accounts[0]?.label).toBe("ma***99"); // active account first
    expect(summary.headline).toBe("54/60h GPU left · 38/40h TPU left · 1 active");

    const who = renderWho(
      {
        id: "team1",
        name: "Kestrel",
        members: [{ login: "maren@example.com", handle: "maren", role: "owner" }],
        nodes: [{ node_id: "n1", handle: "maren", hostname: "maren-laptop", ip: "127.0.0.1", online: true, last_seen: now, rtt_ms: 0, self: true, sync: { behind: 0, last_sync: null } }],
        channels: [],
        authority: "n1",
        plan: { plan: "business", status: "active", seats: { used: 1, limit: 1000 } } as never,
      },
      [],
      now,
      undefined,
      null,
      summary,
    );
    expect(who).toContain("Kaggle Free Compute");
    expect(who).toContain("54/60h GPU left · 38/40h TPU left · 1 active");
    expect(who).toContain("ma***99");
    expect(who).toContain("GPU 6/30h (24h left · 80%)");
    expect(who).toContain("jo***@ex***.test");
    expect(who).toContain("GPU 0/30h (30h left · 100%)");
  });
});
