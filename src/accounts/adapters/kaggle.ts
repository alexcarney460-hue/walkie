// Kaggle accounts & weekly GPU/TPU quota adapter.
//   identify: vaulted ~/.walkie/vault/kaggle/<id>/meta.json, else local ~/.kaggle/access_token or ~/.kaggle/kaggle.json.
//   poll:     pure HTTPS POST against allow-listed api.kaggle.com/v1 RPCs:
//               - security.OAuthService/IntrospectToken (verifies KGAT_ bearer token & userId/username)
//               - kernels.KernelsApiService/GetAcceleratorQuotaStatistics (weekly GPU/TPU hours + reset timestamp)
//               - kernels.KernelsApiService/ListKernels + GetKernelSessionStatus (best-effort running kernel count)
// Never prints or leaks any token; vaulted credentials strictly enforce O_NOFOLLOW + 0700/0600 via vault-path.ts.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PLAN_RE, type CloudAccelerator, type CloudUsage } from "../../protocol/accounts.ts";
import { errorName, postUsageJson, USAGE_URLS, UsageHttpError, type FetchLike } from "../http.ts";
import { accountId, maskHandle } from "../mask.ts";
import { unknownReading, type Identity, type Login, type Reading } from "../types.ts";
import { inferredVaultHome, readVaultCredential } from "../vault/vault-path.ts";
import { toMs } from "../windows.ts";

const MAX_CRED_BYTES = 16 * 1024;
const POLL_IDLE_MS = 5 * 60_000;
const POLL_ACTIVE_MS = 60_000;
const FAST_POLL_USED_PCT = 80;
const MAX_BACKOFF_MS = 30 * 60_000;
const RELOGIN_RETRY_MS = 15 * 60_000;
const ACTIVE_KERNEL_LOOKBACK_MS = 14 * 60 * 60_000;
const WEEK_S = 7 * 86_400;
const KGAT_RE = /^KGAT_[A-Za-z0-9._-]{8,512}$/;

export type KaggleCredential =
  | { kind: "bearer"; accessToken: string }
  | { kind: "basic"; username: string; key: string };

export const localKaggleDir = (home: string): string => join(home, ".kaggle");
export const localKaggleAccessTokenPath = (home: string): string => join(home, ".kaggle", "access_token");
export const localKaggleJsonPath = (home: string): string => join(home, ".kaggle", "kaggle.json");

/**
 * Reads a user-owned, private (0600/0400) local Kaggle token file via a single open fd (eliminating TOCTOU).
 * Follows symlinks intentionally for local user keys (e.g. ~/.kaggle/access_token -> ~/keys/kaggle-api-token.txt)
 * while enforcing regular-file, size, uid, and owner-only permissions on the opened descriptor.
 * Vault reads never call this: they use readVaultCredential (strict O_NOFOLLOW).
 */
function readLocalSecretFile(path: string, maxBytes = MAX_CRED_BYTES): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    if (process.getuid && st.uid !== process.getuid()) return null;
    if ((st.mode & 0o077) !== 0) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function parseKaggleTokenInput(raw: string): KaggleCredential | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CRED_BYTES) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const tok = typeof parsed.access_token === "string"
        ? parsed.access_token.trim()
        : typeof parsed.token === "string"
          ? parsed.token.trim()
          : "";
      if (KGAT_RE.test(tok)) return { kind: "bearer", accessToken: tok };
      const username = typeof parsed.username === "string" ? parsed.username.trim() : "";
      const key = typeof parsed.key === "string" ? parsed.key.trim() : "";
      if (username && key.length >= 8 && key.length <= 256 && !/\s/.test(key)) return { kind: "basic", username, key };
      return null;
    } catch {
      return null;
    }
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (KGAT_RE.test(firstLine)) {
    return { kind: "bearer", accessToken: firstLine };
  }
  return null;
}

export function hasLocalKaggleLogin(home: string): boolean {
  const accessText = readLocalSecretFile(localKaggleAccessTokenPath(home));
  if (accessText && parseKaggleTokenInput(accessText)) return true;
  const jsonText = readLocalSecretFile(localKaggleJsonPath(home));
  return !!(jsonText && parseKaggleTokenInput(jsonText));
}

const MetaSchema = z.object({
  sub: z.string().min(1).max(128),
  sub_kind: z.enum(["uid", "user"]).optional(),
  label: z.string().min(1).max(48),
  plan: z.string().max(24).nullable().optional(),
});

export function readKaggleCredential(
  login: Login,
  home: string,
  walkieHome?: string,
  refusal: (reason: string) => void = () => undefined,
): KaggleCredential | null {
  const vault = inferredVaultHome("kaggle", login.dir);
  if (login.vault || vault) {
    const wh = walkieHome ?? vault?.walkieHome ?? join(login.dir, "..", "..", "..");
    const vh = vault?.home ?? login.dir;
    const text = readVaultCredential(wh, "kaggle", vh, "token.json", MAX_CRED_BYTES, refusal);
    return text ? parseKaggleTokenInput(text) : null;
  }
  const dir = login.dir || localKaggleDir(home);
  const accessText = readLocalSecretFile(join(dir, "access_token"));
  if (accessText) {
    const parsed = parseKaggleTokenInput(accessText);
    if (parsed) return parsed;
  }
  const jsonText = readLocalSecretFile(join(dir, "kaggle.json"));
  if (jsonText) {
    const parsed = parseKaggleTokenInput(jsonText);
    if (parsed) return parsed;
  }
  return null;
}

function credDigest(cred: KaggleCredential): string {
  const seed = cred.kind === "bearer" ? cred.accessToken : `${cred.username}:${cred.key}`;
  return createHash("sha256").update(seed).digest("hex").slice(0, 12);
}

export function identifyKaggle(login: Login, home: string, walkieHome?: string): Identity | null {
  const vault = inferredVaultHome("kaggle", login.dir);
  if (login.vault || vault) {
    const wh = walkieHome ?? vault?.walkieHome ?? join(login.dir, "..", "..", "..");
    const vh = vault?.home ?? login.dir;
    const metaText = readVaultCredential(wh, "kaggle", vh, "meta.json", MAX_CRED_BYTES);
    if (metaText) {
      try {
        const m = MetaSchema.safeParse(JSON.parse(metaText));
        if (m.success) {
          const kind = m.data.sub_kind ?? (/^[0-9]+$/.test(m.data.sub) ? "uid" : "user");
          return {
            provider: "kaggle",
            id: accountId("kaggle", kind, m.data.sub),
            label: m.data.label,
            plan: m.data.plan && PLAN_RE.test(m.data.plan) ? m.data.plan : null,
          };
        }
      } catch { /* fall through */ }
    }
    const cred = readKaggleCredential(login, home, walkieHome);
    if (!cred) return null;
    if (cred.kind === "basic") {
      return {
        provider: "kaggle",
        id: accountId("kaggle", "user", cred.username.toLowerCase()),
        label: maskHandle(cred.username) ?? "Kaggle account",
        plan: null,
      };
    }
    return {
      provider: "kaggle",
      id: accountId("kaggle", "login", vh, credDigest(cred)),
      label: "Kaggle account",
      plan: null,
      pending: true,
    };
  }
  const cred = readKaggleCredential(login, home, walkieHome);
  if (!cred) return null;
  if (cred.kind === "basic") {
    return {
      provider: "kaggle",
      id: accountId("kaggle", "user", cred.username.toLowerCase()),
      label: maskHandle(cred.username) ?? "Kaggle account",
      plan: null,
    };
  }
  // Bind provisional ID to current token digest so rotating ~/.kaggle/access_token to another account
  // immediately breaks out of any stale alias mapping and re-identifies cleanly.
  return {
    provider: "kaggle",
    id: accountId("kaggle", "login", login.dir || localKaggleDir(home), credDigest(cred)),
    label: "Kaggle account",
    plan: null,
    pending: true,
  };
}

function authFor(cred: KaggleCredential): { headers: Record<string, string>; secret: string } {
  if (cred.kind === "bearer") {
    return { headers: { Authorization: `Bearer ${cred.accessToken}` }, secret: cred.accessToken };
  }
  const encoded = Buffer.from(`${cred.username}:${cred.key}`).toString("base64");
  return { headers: { Authorization: `Basic ${encoded}` }, secret: cred.key };
}

export interface KaggleIntrospection {
  active: boolean;
  userId: string | null;
  username: string | null;
}

/** Verifies a Kaggle KGAT_ bearer token via IntrospectToken (fail-closed: requires active === true). */
export async function introspectKaggleToken(
  fetchFn: FetchLike,
  cred: KaggleCredential,
): Promise<KaggleIntrospection> {
  if (cred.kind === "basic") {
    return { active: true, userId: null, username: cred.username };
  }
  const { headers, secret } = authFor(cred);
  const raw = await postUsageJson(
    fetchFn,
    USAGE_URLS.kaggleIntrospect,
    headers,
    { token: cred.accessToken },
    secret,
  );
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (obj.active !== true) return { active: false, userId: null, username: null };
  const rawId = obj.userId ?? obj.user_id;
  const userId = typeof rawId === "number" && Number.isFinite(rawId)
    ? String(rawId)
    : typeof rawId === "string" && rawId.trim()
      ? rawId.trim()
      : null;
  const username = typeof obj.username === "string" && obj.username.trim() ? obj.username.trim() : null;
  return { active: true, userId, username };
}

/** Parses protobuf JSON duration strings like "5336.092023600s" or numeric seconds. */
export function parseProtobufDurationSec(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  if (typeof v !== "string") return null;
  const m = /^([0-9]+(?:\.[0-9]+)?)s$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function round1(n: number): number { return Math.round(n * 10) / 10; }
function round2(n: number): number { return Math.round(n * 100) / 100; }
function clampPct(n: number): number { return Math.max(0, Math.min(100, n)); }

interface QuotaBucket {
  timeUsed?: unknown;
  timeReserved?: unknown;
  totalTimeAllowed?: unknown;
}

interface QuotaResponse {
  quotaRefreshTime?: unknown;
  gpuQuota?: QuotaBucket;
  tpuQuota?: QuotaBucket;
}

interface KernelListItem {
  ref?: unknown;
  lastRunTime?: unknown;
  enableGpu?: unknown;
  enableTpu?: unknown;
}

async function fetchActiveKaggleJobs(
  fetchFn: FetchLike,
  headers: Record<string, string>,
  secret: string,
  now: number,
): Promise<{ activeJobs: number; accelerators: CloudAccelerator[] }> {
  try {
    const raw = await postUsageJson(
      fetchFn,
      USAGE_URLS.kaggleListKernels,
      headers,
      { group: "PROFILE", pageSize: 10, sortBy: "DATE_RUN" },
      secret,
    );
    const items: KernelListItem[] = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { kernels?: unknown }).kernels)
        ? ((raw as { kernels: KernelListItem[] }).kernels)
        : [];
    const candidates = items
      .filter((k) => {
        if (typeof k?.ref !== "string" || !k.ref.includes("/")) return false;
        const ranAt = k.lastRunTime ? toMs(k.lastRunTime) : null;
        return ranAt === null || now - ranAt <= ACTIVE_KERNEL_LOOKBACK_MS;
      })
      .slice(0, 5);
    if (!candidates.length) return { activeJobs: 0, accelerators: [] };
    const statuses = await Promise.all(candidates.map(async (k) => {
      const ref = String(k.ref);
      const slash = ref.indexOf("/");
      const userName = ref.slice(0, slash);
      const kernelSlug = ref.slice(slash + 1);
      if (!userName || !kernelSlug) return null;
      try {
        const res = await postUsageJson(
          fetchFn,
          USAGE_URLS.kaggleKernelStatus,
          headers,
          { userName, kernelSlug },
          secret,
        );
        const st = res && typeof res === "object" ? String((res as { status?: unknown }).status ?? "") : "";
        const running = /(?:^|_)(?:RUNNING|QUEUED)$/i.test(st);
        return running ? k : null;
      } catch {
        return null;
      }
    }));
    const active = statuses.filter((k): k is KernelListItem => k !== null);
    const accs = new Set<CloudAccelerator>();
    for (const k of active) {
      if (k.enableGpu === true) accs.add("GPU");
      if (k.enableTpu === true) accs.add("TPU");
    }
    return { activeJobs: active.length, accelerators: [...accs] };
  } catch {
    return { activeJobs: 0, accelerators: [] };
  }
}

export interface KagglePollOutcome {
  reading: Reading;
  cloudUsage?: CloudUsage;
  identity?: Identity;
  measured?: true;
  nextInMs: number;
  backoffMs: number;
  error?: string;
}

export async function pollKaggleAccount(
  login: Login,
  identity: Identity,
  prev: Reading | null,
  backoffMs: number,
  deps: { fetch: FetchLike; now: number; home: string; walkieHome?: string },
): Promise<KagglePollOutcome> {
  let refusal: string | undefined;
  const cred = readKaggleCredential(login, deps.home, deps.walkieHome, (r) => { refusal = r; });
  if (!cred) {
    return {
      reading: unknownReading(deps.now, "no_token"),
      nextInMs: POLL_IDLE_MS,
      backoffMs: 0,
      ...(refusal ? { error: refusal } : {}),
    };
  }
  const { headers, secret } = authFor(cred);

  try {
    const info = await introspectKaggleToken(deps.fetch, cred);
    if (!info.active) {
      return {
        reading: { ...unknownReading(deps.now, "login_expired"), state: "relogin" },
        nextInMs: RELOGIN_RETRY_MS,
        backoffMs: 0,
        error: "Kaggle token is inactive",
      };
    }

    const stableId = info.userId
      ? accountId("kaggle", "uid", info.userId)
      : info.username
        ? accountId("kaggle", "user", info.username.toLowerCase())
        : identity.id;
    // Preserve an explicitly vaulted masked email (e.g. ma***@ex***.test) over the masked Kaggle handle.
    const label = identity.label.includes("@")
      ? identity.label
      : maskHandle(info.username) ?? identity.label;
    const verifiedIdentity: Identity = {
      provider: "kaggle",
      id: stableId,
      label,
      plan: identity.plan,
    };

    const [quotaRaw, jobs] = await Promise.all([
      postUsageJson(deps.fetch, USAGE_URLS.kaggleQuota, headers, {}, secret),
      fetchActiveKaggleJobs(deps.fetch, headers, secret, deps.now),
    ]);

    const quota = quotaRaw && typeof quotaRaw === "object" ? (quotaRaw as QuotaResponse) : {};
    const resetsAt = quota.quotaRefreshTime ? toMs(quota.quotaRefreshTime) : null;

    const gpuReservedSec = parseProtobufDurationSec(quota.gpuQuota?.timeReserved) ?? 0;
    const gpuUsedSec = (parseProtobufDurationSec(quota.gpuQuota?.timeUsed) ?? 0) + gpuReservedSec;
    const gpuLimitSec = parseProtobufDurationSec(quota.gpuQuota?.totalTimeAllowed) ?? 0;
    const tpuReservedSec = parseProtobufDurationSec(quota.tpuQuota?.timeReserved) ?? 0;
    const tpuUsedSec = (parseProtobufDurationSec(quota.tpuQuota?.timeUsed) ?? 0) + tpuReservedSec;
    const tpuLimitSec = parseProtobufDurationSec(quota.tpuQuota?.totalTimeAllowed) ?? 0;

    // Interactive notebooks & private drafts don't expose a slug in ListKernels, but their running session reserves
    // quota in GetAcceleratorQuotaStatistics (timeReserved > 0). Merge those into activeJobs + accelerators.
    const activeAccs = new Set<CloudAccelerator>(jobs.accelerators);
    let reservedSlots = 0;
    if (gpuReservedSec > 0) { activeAccs.add("GPU"); reservedSlots++; }
    if (tpuReservedSec > 0) { activeAccs.add("TPU"); reservedSlots++; }
    const activeJobs = Math.max(jobs.activeJobs, reservedSlots);
    const accelerators = [...activeAccs];

    const windows: Reading["windows"] = [];
    let gpuPct = 0;
    if (gpuLimitSec > 0) {
      gpuPct = round1(clampPct((gpuUsedSec / gpuLimitSec) * 100));
      windows.push({
        kind: "weekly",
        used_pct: gpuPct,
        resets_at: resetsAt,
        window_s: WEEK_S,
        scope: null,
      });
    }
    if (tpuLimitSec > 0) {
      const tpuPct = round1(clampPct((tpuUsedSec / tpuLimitSec) * 100));
      windows.push({
        kind: "weekly_model",
        used_pct: tpuPct,
        resets_at: resetsAt,
        window_s: WEEK_S,
        scope: "TPU",
      });
    }

    const gpuExhausted = gpuLimitSec > 0 && gpuPct >= 100;
    const reading: Reading = {
      at: deps.now,
      state: gpuExhausted ? "exhausted" : "ok",
      reason: gpuExhausted ? "limit_reached" : null,
      source: "api",
      windows,
      until: gpuExhausted ? resetsAt : null,
      ...(gpuExhausted && resetsAt !== null ? { until_reported: true as const } : {}),
    };

    const cloudUsage: CloudUsage = {
      active_jobs: activeJobs,
      ...(accelerators.length ? { accelerators } : {}),
      ...(gpuLimitSec > 0 ? { gpu_used_h: round2(gpuUsedSec / 3600), gpu_limit_h: round2(gpuLimitSec / 3600) } : {}),
      ...(tpuLimitSec > 0 ? { tpu_used_h: round2(tpuUsedSec / 3600), tpu_limit_h: round2(tpuLimitSec / 3600) } : {}),
    };

    const fast = activeJobs > 0 || windows.some((w) => w.used_pct >= FAST_POLL_USED_PCT);
    return {
      reading,
      cloudUsage,
      identity: verifiedIdentity,
      measured: true,
      nextInMs: fast ? POLL_ACTIVE_MS : POLL_IDLE_MS,
      backoffMs: 0,
    };
  } catch (err) {
    const http = err instanceof UsageHttpError ? err : null;
    const status = http?.status ?? 0;
    const error = http ? `${http.message}${http.diagnostic ? `; ${http.diagnostic}` : ""}` : `Kaggle poll failed (${errorName(err)})`;
    if (status === 401) {
      return {
        reading: { ...unknownReading(deps.now, "login_expired"), state: "relogin" },
        nextInMs: RELOGIN_RETRY_MS,
        backoffMs: 0,
        error,
      };
    }
    const nextBackoff = Math.min(MAX_BACKOFF_MS, Math.max(POLL_IDLE_MS, backoffMs * 2 || POLL_IDLE_MS));
    const nextInMs = Math.max(nextBackoff, http?.retryAfterMs ?? 0);
    const reason = status === 429 ? "rate_limited" : "http_error";
    const errorPage = http?.message === "usage response is not JSON";
    return {
      reading: prev
        ? { ...prev, check_reason: reason, ...(errorPage ? { error_page: true as const } : {}) }
        : { ...unknownReading(deps.now, reason), ...(errorPage ? { error_page: true as const } : {}) },
      nextInMs,
      backoffMs: nextBackoff,
      error,
    };
  }
}
